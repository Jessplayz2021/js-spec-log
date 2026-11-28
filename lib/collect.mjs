// What we ask GitHub for. Every request here is a read: REST GETs and GraphQL queries.
// The shaping and privacy decisions happen later, in activity.mjs and summary.mjs.

import { isoSeconds } from './time.mjs';
import { isRepoName } from './config.mjs';

const REPO_FIELDS = 'nameWithOwner isPrivate owner { login }';

export const ACTIVITY_QUERY = `query DailyLogActivity($from: DateTime!, $to: DateTime!) {
  viewer {
    login
    contributionsCollection(from: $from, to: $to) {
      totalPullRequestContributions
      totalPullRequestReviewContributions
      totalIssueContributions
      restrictedContributionsCount
      commitContributionsByRepository(maxRepositories: 100) {
        repository { ${REPO_FIELDS} }
        contributions { totalCount }
      }
    }
  }
}`;

export const SUMMARY_QUERY = `query DailyLogSummary($from: DateTime!, $to: DateTime!, $merged: String!, $opened: String!, $open: String!) {
  viewer {
    login
    contributionsCollection(from: $from, to: $to) {
      commitContributionsByRepository(maxRepositories: 100) {
        repository { ${REPO_FIELDS} }
        contributions { totalCount }
      }
      pullRequestReviewContributions(first: 100) {
        nodes { occurredAt pullRequest { number title url repository { ${REPO_FIELDS} } } }
      }
    }
    repositories(first: 20, ownerAffiliations: OWNER, orderBy: { field: PUSHED_AT, direction: DESC }) {
      nodes {
        ${REPO_FIELDS}
        isArchived
        isFork
        pushedAt
        defaultBranchRef { name }
        refs(refPrefix: "refs/heads/", first: 20, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
          nodes {
            name
            target { ... on Commit { committedDate } }
            associatedPullRequests(states: [OPEN, MERGED], first: 1) { totalCount }
          }
        }
      }
    }
  }
  merged: search(query: $merged, type: ISSUE, first: 50) { nodes { ...PR } }
  opened: search(query: $opened, type: ISSUE, first: 50) { nodes { ...PR } }
  open: search(query: $open, type: ISSUE, first: 50) { issueCount nodes { ...PR } }
}
fragment PR on PullRequest { number title url isDraft state reviewDecision createdAt mergedAt repository { ${REPO_FIELDS} } }`;

// One aliased lookup per candidate branch: does it have commits the default branch doesn't?
// The query text is built from loop indexes only; names travel as variables.
export function branchQuery(count) {
  const vars = [];
  const fields = [];
  for (let i = 0; i < count; i++) {
    vars.push(`$o${i}: String!, $n${i}: String!, $b${i}: String!, $h${i}: String!`);
    fields.push(`b${i}: repository(owner: $o${i}, name: $n${i}) { ref(qualifiedName: $b${i}) { compare(headRef: $h${i}) { aheadCount } } }`);
  }
  return `query DailyLogBranches(${vars.join(', ')}) {\n  ${fields.join('\n  ')}\n}`;
}

// GitHub search accepts "+00:00" offsets reliably.
const searchTime = (ms) => isoSeconds(ms).replace('Z', '+00:00');

export async function fetchActivity(gh, { from, to }) {
  const data = await gh.graphql(ACTIVITY_QUERY, { from: isoSeconds(from), to: isoSeconds(to) });
  return { login: data?.viewer?.login ?? null, contributions: data?.viewer?.contributionsCollection ?? {} };
}

// Events newer than `since` (ms), newest first. Your own events include private ones.
export async function fetchEvents(gh, login, since) {
  if (!/^[A-Za-z0-9-]{1,39}$/.test(String(login ?? ''))) throw new Error('Unexpected GitHub login.');
  const old = (e) => Date.parse(e?.created_at) < since;
  const events = await gh.restAll(`/users/${login}/events?per_page=100`, { maxPages: 3, stop: (items) => items.some(old) });
  return events.filter((e) => !old(e));
}

const SHA_RE = /^[0-9a-f]{40}$/;
const ZERO_SHA = /^0{40}$/;

// The commits one PushEvent added: compare before...head, or just the head commit when the push
// created a branch or rewrote history. -> array of REST commit objects, or null if both lookups fail.
export async function fetchPushCommits(gh, event) {
  const repo = event?.repo?.name;
  const { before, head } = event?.payload ?? {};
  if (!isRepoName(repo) || !SHA_RE.test(String(head ?? ''))) return null;
  const [owner, name] = repo.split('/').map(encodeURIComponent);
  if (SHA_RE.test(String(before ?? '')) && !ZERO_SHA.test(before)) {
    const { data } = await gh.rest(`/repos/${owner}/${name}/compare/${before}...${head}`, { allowMissing: true });
    if (data && Array.isArray(data.commits)) return data.commits;
  }
  const { data } = await gh.rest(`/repos/${owner}/${name}/commits/${head}`, { allowMissing: true });
  return data ? [data] : null;
}

// Look up every push in `events` (capped), keyed by event id.
export async function fetchAllPushCommits(gh, events, { max = 40 } = {}) {
  const out = new Map();
  for (const e of events.filter((x) => x?.type === 'PushEvent').slice(0, max)) {
    if (out.has(String(e.id))) continue;
    try {
      out.set(String(e.id), await fetchPushCommits(gh, e));
    } catch {
      out.set(String(e.id), null);
    }
  }
  return out;
}

export async function fetchSummaryData(gh, { login, from, to }) {
  const since = searchTime(from);
  const data = await gh.graphql(SUMMARY_QUERY, {
    from: isoSeconds(from),
    to: isoSeconds(to),
    merged: `author:${login} is:pr is:merged merged:>=${since}`,
    opened: `author:${login} is:pr created:>=${since}`,
    open: `author:${login} is:pr is:open archived:false`,
  });
  return {
    contributions: data?.viewer?.contributionsCollection ?? {},
    ownedRepos: data?.viewer?.repositories?.nodes ?? [],
    mergedPrs: (data?.merged?.nodes ?? []).filter(Boolean),
    openedPrs: (data?.opened?.nodes ?? []).filter(Boolean),
    openPrs: (data?.open?.nodes ?? []).filter(Boolean),
  };
}

// Repos that only the events feed mentions (yours, in the window), i.e. none of the GraphQL data
// above says anything about them. An event's `public` flag is the repo's visibility when the event
// happened, and its repo name is the name back then, so these need a live lookup before they can
// be named: a repo made private, renamed or transferred since must not be named from old data.
export function eventOnlyRepos(events, data, { login, from, to }) {
  const known = new Set();
  const note = (r) => { if (r?.nameWithOwner) known.add(r.nameWithOwner.toLowerCase()); };
  for (const r of data.contributions?.commitContributionsByRepository ?? []) note(r?.repository);
  for (const n of data.contributions?.pullRequestReviewContributions?.nodes ?? []) note(n?.pullRequest?.repository);
  for (const pr of [...(data.mergedPrs ?? []), ...(data.openedPrs ?? []), ...(data.openPrs ?? [])]) note(pr?.repository);
  for (const r of data.ownedRepos ?? []) note(r);
  const out = new Map();
  for (const e of events) {
    const name = e?.repo?.name;
    const t = Date.parse(e?.created_at);
    if (!isRepoName(name) || String(e?.actor?.login).toLowerCase() !== String(login).toLowerCase() || !(t >= from && t <= to)) continue;
    if (!known.has(name.toLowerCase())) out.set(name.toLowerCase(), name);
  }
  return [...out.values()];
}

// GET /repos/{owner}/{name} for each, now. -> [{ nameWithOwner, isPrivate }] in the GraphQL shape,
// where isPrivate is true/false only when GitHub answered under that same name. A rename or
// transfer (GitHub redirects to the repo's new name), a 404 or an error gives null: unknown, so
// the repo stays anonymous. Capped, so a huge events feed can't turn into hundreds of requests.
export async function fetchRepoVisibility(gh, names, { max = 30 } = {}) {
  const out = [];
  for (const name of names.slice(0, max)) {
    if (!isRepoName(name)) continue;
    const [owner, repo] = name.split('/').map(encodeURIComponent);
    let isPrivate = null;
    try {
      const { data } = await gh.rest(`/repos/${owner}/${repo}`, { allowMissing: true });
      const sameName = String(data?.full_name ?? '').toLowerCase() === name.toLowerCase();
      if (sameName && typeof data.private === 'boolean') isPrivate = data.private;
    } catch { /* unknown */ }
    out.push({ nameWithOwner: name, isPrivate });
  }
  return out;
}

// Non-default branches on repos you own (not forks or archived), with a commit in the last
// `days`, and no open or merged PR (open ones are listed as PRs; merged ones may have been
// squash-merged, which a commit comparison would wrongly call "unmerged"). -> [{ repo, branch, base }]
export function branchCandidates(ownedRepos, { login, now, days, max = 20 }) {
  const since = now - days * 86_400_000;
  const out = [];
  for (const r of ownedRepos) {
    if (!r || r.isArchived || r.isFork || !r.defaultBranchRef?.name) continue;
    if (String(r.owner?.login ?? '').toLowerCase() !== String(login).toLowerCase()) continue;
    if (Date.parse(r.pushedAt) < since) continue;
    for (const ref of r.refs?.nodes ?? []) {
      if (!ref?.name || ref.name === r.defaultBranchRef.name) continue;
      if ((ref.associatedPullRequests?.totalCount ?? 0) > 0) continue;
      if (!(Date.parse(ref.target?.committedDate) >= since)) continue;
      out.push({ repo: r.nameWithOwner, branch: ref.name, base: r.defaultBranchRef.name });
      if (out.length >= max) return out;
    }
  }
  return out;
}

// -> the candidates that really have unmerged commits, each with { ahead }.
export async function fetchBranchComparisons(gh, candidates) {
  if (!candidates.length) return [];
  const vars = {};
  candidates.forEach((c, i) => {
    const [owner, name] = c.repo.split('/');
    Object.assign(vars, { [`o${i}`]: owner, [`n${i}`]: name, [`b${i}`]: `refs/heads/${c.base}`, [`h${i}`]: `refs/heads/${c.branch}` });
  });
  const data = await gh.graphql(branchQuery(candidates.length), vars);
  return candidates
    .map((c, i) => ({ ...c, ahead: data?.[`b${i}`]?.ref?.compare?.aheadCount ?? 0 }))
    .filter((c) => c.ahead > 0);
}
