// Raw GitHub data -> a summary model -> Markdown. Pure functions, no network.
//
// Privacy happens on the way IN: every item is passed through privacy.classify() as it's added.
// Items from repos that may be named keep their repo label, title and link. Everything else is
// reduced to a count and an opaque project number in that moment, so the model handed to the
// renderer holds no private name, title, branch or URL to leak.

import { BUCKET_WORDS } from './privacy.mjs';
import { escapeMd, mdLink, plural } from './markdown.mjs';
import { isToolCommitMessage } from './activity.mjs';
import { formatDateLong, formatLocal } from './time.mjs';

const lower = (s) => String(s ?? '').toLowerCase();
const inWindow = (iso, from, to) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= from && t <= to;
};

// One section of the log: named items plus anonymous counts per bucket.
function group() {
  return { named: [], anon: { private: { count: 0, projects: new Set() }, other: { count: 0, projects: new Set() } }, total: 0, seen: new Set() };
}

function addItem(g, privacy, repoFull, item, { dedupeKey = null, count = 1 } = {}) {
  if (dedupeKey) {
    if (g.seen.has(dedupeKey)) return;
    g.seen.add(dedupeKey);
  }
  const who = privacy.classify(repoFull);
  g.total += count;
  if (who.nameable) {
    g.named.push({ ...item(who), count });
  } else {
    g.anon[who.bucket].count += count; // nothing from `item` is kept: no title, branch or URL
    g.anon[who.bucket].projects.add(who.key);
  }
}

const prKey = (repo, n) => `${lower(repo)}#${n}`;
const prStatus = (pr) => (pr.isDraft ? 'draft' : pr.reviewDecision === 'CHANGES_REQUESTED' ? 'changes requested' : pr.reviewDecision === 'APPROVED' ? 'approved' : 'in review');

const prItem = (pr, extra = {}) => (who) => ({
  label: who.label,
  number: pr.number,
  title: pr.title ?? '',
  url: pr.url && /\/pull\/\d+$/.test(pr.url) ? pr.url : `${who.url}/pull/${pr.number}`,
  ...extra,
});

// Commits in one looked-up push that were Jess's, in the window, and not the tool's own.
function pushedCommits(event, commits, { login, from, to, logRepo }) {
  const isLogRepo = lower(event.repo?.name) === lower(logRepo) && !!logRepo;
  return (commits ?? []).filter((c) => {
    const author = c?.author?.login;
    if (author && lower(author) !== lower(login)) return false; // someone else's commit (e.g. merged in)
    if (isLogRepo && isToolCommitMessage(c?.commit?.message)) return false;
    const when = c?.commit?.committer?.date ?? c?.commit?.author?.date;
    return !when || inWindow(when, from, to);
  });
}

/**
 * input = {
 *   login, logRepo, from, to,                  (from/to are ms)
 *   data: { contributions, mergedPrs, openedPrs, openPrs, ownedRepos },
 *   events, pushCommits (Map eventId -> commits|null), branches: [{ repo, branch, ahead }],
 *   local: [{ source, lines: [string] }],
 *   repoChecks: [{ nameWithOwner, isPrivate }]  (live lookups of repos only the events feed mentions)
 * }
 */
export function buildSummary({ privacy, login, logRepo = '', from, to, data = {}, events = [], pushCommits = new Map(), branches = [], local = [], repoChecks = [] }) {
  const cc = data.contributions ?? {};
  const mine = (e) => lower(e?.actor?.login) === lower(login) && inWindow(e?.created_at, from, to);

  // 1. Record what the API told us about each repo's visibility, before classifying anything.
  for (const r of cc.commitContributionsByRepository ?? []) privacy.observeRepo(r?.repository);
  for (const n of cc.pullRequestReviewContributions?.nodes ?? []) privacy.observeRepo(n?.pullRequest?.repository);
  for (const pr of [...(data.mergedPrs ?? []), ...(data.openedPrs ?? []), ...(data.openPrs ?? [])]) privacy.observeRepo(pr?.repository);
  for (const r of data.ownedRepos ?? []) privacy.observeRepo(r);
  for (const r of repoChecks) privacy.observeRepo(r);
  // An event's `public` flag is the visibility when it happened, not now, so it may only hide a
  // repo ("private" then), never reveal one. Public has to come from GraphQL or a live lookup.
  for (const e of events) if (e?.repo?.name) privacy.observe(e.repo.name, e.public === false ? true : null);

  const merged = group();
  const opened = group();
  const reviews = group();
  const issuesClosed = group();
  const commits = group();
  const openPrs = group();
  const branchGroup = group();

  // 2. Done: PRs merged (yours, merged by anyone; plus any you merged).
  for (const pr of data.mergedPrs ?? []) {
    if (!pr?.repository || !inWindow(pr.mergedAt, from, to)) continue;
    addItem(merged, privacy, pr.repository.nameWithOwner, prItem(pr), { dedupeKey: prKey(pr.repository.nameWithOwner, pr.number) });
  }
  for (const e of events) {
    if (!mine(e) || e.type !== 'PullRequestEvent' || e.payload?.action !== 'merged') continue;
    const n = e.payload?.number ?? e.payload?.pull_request?.number;
    if (!Number.isInteger(n)) continue;
    addItem(merged, privacy, e.repo.name, prItem({ number: n }), { dedupeKey: prKey(e.repo.name, n) });
  }

  // PRs opened
  for (const pr of data.openedPrs ?? []) {
    if (!pr?.repository || !inWindow(pr.createdAt, from, to)) continue;
    addItem(opened, privacy, pr.repository.nameWithOwner, prItem(pr), { dedupeKey: prKey(pr.repository.nameWithOwner, pr.number) });
  }
  for (const e of events) {
    if (!mine(e) || e.type !== 'PullRequestEvent' || e.payload?.action !== 'opened') continue;
    const n = e.payload?.number ?? e.payload?.pull_request?.number;
    if (!Number.isInteger(n)) continue;
    addItem(opened, privacy, e.repo.name, prItem({ number: n }), { dedupeKey: prKey(e.repo.name, n) });
  }

  // Reviews given (one per PR reviewed)
  for (const node of cc.pullRequestReviewContributions?.nodes ?? []) {
    const pr = node?.pullRequest;
    if (!pr?.repository || !inWindow(node.occurredAt, from, to)) continue;
    addItem(reviews, privacy, pr.repository.nameWithOwner, prItem(pr), { dedupeKey: prKey(pr.repository.nameWithOwner, pr.number) });
  }
  for (const e of events) {
    if (!mine(e) || e.type !== 'PullRequestReviewEvent') continue;
    const n = e.payload?.pull_request?.number;
    if (!Number.isInteger(n)) continue;
    addItem(reviews, privacy, e.repo.name, prItem({ number: n, title: e.payload.pull_request.title }), { dedupeKey: prKey(e.repo.name, n) });
  }

  // Issues closed (only the events feed knows who closed an issue)
  for (const e of events) {
    if (!mine(e) || e.type !== 'IssuesEvent' || e.payload?.action !== 'closed') continue;
    const n = e.payload?.issue?.number;
    if (!Number.isInteger(n)) continue;
    addItem(issuesClosed, privacy, e.repo.name, (who) => ({ label: who.label, number: n, title: e.payload.issue.title ?? '', url: `${who.url}/issues/${n}` }), { dedupeKey: `${lower(e.repo.name)}#i${n}` });
  }

  // Commits pushed, per repo: the higher of the contribution calendar's count (default branches)
  // and the commits we found in your pushes (any branch). The log repo only uses pushes, where the
  // tool's own commits can be recognised and left out.
  const perRepo = new Map(); // lower(full) -> { full, calendar, pushed: Set<sha>, unresolved }
  const slot = (full) => {
    const k = lower(full);
    if (!perRepo.has(k)) perRepo.set(k, { full, calendar: 0, pushed: new Set(), unresolved: 0 });
    return perRepo.get(k);
  };
  for (const r of cc.commitContributionsByRepository ?? []) {
    const full = r?.repository?.nameWithOwner;
    if (!full || lower(full) === lower(logRepo)) continue;
    slot(full).calendar += r?.contributions?.totalCount ?? 0;
  }
  for (const e of events) {
    if (!mine(e) || e.type !== 'PushEvent' || !e.repo?.name) continue;
    const found = pushCommits.get(String(e.id));
    const s = slot(e.repo.name);
    if (found == null) {
      // Couldn't look this push up. A push to a normal repo has at least one commit; in the log
      // repo we can't tell yours from the tool's, so it isn't counted.
      if (lower(e.repo.name) !== lower(logRepo)) s.unresolved += 1;
      continue;
    }
    for (const c of pushedCommits(e, found, { login, from, to, logRepo })) if (c?.sha) s.pushed.add(c.sha);
  }
  for (const s of perRepo.values()) {
    const n = Math.max(s.calendar, s.pushed.size + s.unresolved);
    if (n > 0) addItem(commits, privacy, s.full, (who) => ({ label: who.label, url: who.url }), { count: n });
  }

  // 3. In progress: your open PRs, and branches with unmerged commits on repos you own.
  for (const pr of data.openPrs ?? []) {
    if (!pr?.repository || pr.state && pr.state !== 'OPEN') continue;
    const status = prStatus(pr);
    const key = prKey(pr.repository.nameWithOwner, pr.number);
    if (openPrs.seen.has(key)) continue;
    const who = privacy.classify(pr.repository.nameWithOwner);
    addItem(openPrs, privacy, pr.repository.nameWithOwner, prItem(pr, { status }), { dedupeKey: key });
    if (!who.nameable) {
      const b = openPrs.anon[who.bucket];
      b.statuses ??= new Map();
      b.statuses.set(status, (b.statuses.get(status) ?? 0) + 1);
    }
  }
  for (const b of branches) {
    addItem(branchGroup, privacy, b.repo, (who) => ({ label: who.label, url: who.url, branch: b.branch, ahead: b.ahead }), { dedupeKey: `${lower(b.repo)}:${b.branch}` });
  }

  // The dedupe keys contained repo names; they were only needed while building.
  for (const g of [merged, opened, reviews, issuesClosed, commits, openPrs, branchGroup]) delete g.seen;

  const localItems = (local ?? []).filter((x) => x && x.lines?.length);
  const done = { merged, opened, commits, reviews, issuesClosed };
  const inProgress = { openPrs, branches: branchGroup };
  const doneTotal = Object.values(done).reduce((n, g) => n + g.total, 0);
  const progressTotal = openPrs.total + branchGroup.total;
  return { from, to, done, inProgress, local: localItems, doneTotal, progressTotal, isEmpty: doneTotal === 0 && progressTotal === 0 && localItems.length === 0 };
}

// ---------- Markdown ----------

const DONE_SECTIONS = [
  ['merged', 'PRs merged', ['PR merged', 'PRs merged']],
  ['opened', 'PRs opened', ['PR opened', 'PRs opened']],
  ['commits', 'Commits pushed', ['commit', 'commits']],
  ['reviews', 'Reviews given', ['PR reviewed', 'PRs reviewed']],
  ['issuesClosed', 'Issues closed', ['issue closed', 'issues closed']],
];

// "3 commits in a private project" / "5 commits across 2 private projects"
export function anonLine(noun, bucketName, bucket) {
  const projects = bucket.projects.size;
  const [one, many] = BUCKET_WORDS[bucketName];
  const where = projects <= 1 ? `in a ${one}` : `across ${projects} ${many}`;
  return `${plural(bucket.count, noun[0], noun[1])} ${where}`;
}

function anonLines(g, noun, withStatuses = false) {
  const out = [];
  for (const name of ['private', 'other']) {
    const b = g.anon[name];
    if (!b.count) continue;
    let line = anonLine(noun, name, b);
    if (withStatuses && b.statuses?.size) line += ` (${[...b.statuses].map(([s, n]) => `${n} ${s}`).join(', ')})`;
    out.push(`  - ${line}`);
  }
  return out;
}

const itemTitle = (it) => (it.title ? ` ${escapeMd(it.title)}` : '');

function namedLine(key, it) {
  if (key === 'commits') return `  - ${mdLink(it.label, it.url)}: ${plural(it.count, 'commit')}`;
  return `  - ${mdLink(`${it.label}#${it.number}`, it.url)}${itemTitle(it)}`;
}

// The one line used in the commit message and the README. Counts only, never names.
export function oneLineSummary(model) {
  if (model.isEmpty) return 'quiet day, no changes since the last log';
  const d = model.done;
  const parts = [];
  if (d.merged.total) parts.push(plural(d.merged.total, 'PR merged', 'PRs merged'));
  if (d.opened.total) parts.push(plural(d.opened.total, 'PR opened', 'PRs opened'));
  if (d.commits.total) parts.push(plural(d.commits.total, 'commit'));
  if (d.reviews.total) parts.push(plural(d.reviews.total, 'review'));
  if (d.issuesClosed.total) parts.push(plural(d.issuesClosed.total, 'issue closed', 'issues closed'));
  if (!parts.length) parts.push('no new changes');
  const p = model.inProgress;
  if (p.openPrs.total) parts.push(`${plural(p.openPrs.total, 'PR')} in progress`);
  if (p.branches.total) parts.push(`${plural(p.branches.total, 'branch', 'branches')} in progress`);
  if (model.local.length) parts.push(`notes from ${model.local.map((l) => l.source).join(' and ')}`);
  return parts.join(', ');
}

export const commitMessage = (date, model) => `Daily log ${date}: ${oneLineSummary(model)}`;

// `activeToday` is true only for a --force run on a day that already had activity: the header
// must then say so, rather than claim it was a day with nothing else going on. Otherwise it only
// claims what was checked: no other activity *so far* that day (more could follow before midnight).
// `forced` says it was run by hand with --force rather than written automatically.
export function renderMarkdown(model, { date, timeZone, generatedAt, sinceLastLog, activeToday = false, forced = activeToday }) {
  const lines = [];
  const summary = oneLineSummary(model);
  const when = `at ${formatLocal(generatedAt, timeZone)} (${escapeMd(timeZone)})`;
  const tool = '[JS SPEC // DAILY LOG](../../../README.md)';
  const why = activeToday
    ? `Written by ${tool} ${when}, run by hand with --force on a day that already had other GitHub activity.`
    : forced
      ? `Written by ${tool} ${when}, run by hand with --force, when there had been no other GitHub activity yet that day.`
      : `Written automatically by ${tool} ${when}, when there had been no other GitHub activity yet that day.`;
  lines.push(`# Daily log: ${formatDateLong(date)}`, '');
  lines.push(`**Summary:** ${escapeMd(summary.charAt(0).toUpperCase() + summary.slice(1), { max: 300 })}`, '');
  lines.push(`_${why} It covers ${sinceLastLog ? 'the time since the last log' : 'the last 24 hours'}: ${formatLocal(model.from, timeZone)} to ${formatLocal(model.to, timeZone)}. Work in private projects is counted but never named._`, '');

  if (model.isEmpty) {
    lines.push('Quiet day — no changes since the last log, and nothing in progress.', '');
    return `${lines.join('\n').trimEnd()}\n`;
  }

  lines.push('## Done', '');
  if (!model.doneTotal) lines.push('Nothing new since the last log.', '');
  else {
    for (const [key, title, noun] of DONE_SECTIONS) {
      const g = model.done[key];
      if (!g.total) continue;
      lines.push(`- **${title}:** ${g.total}`);
      for (const it of g.named) lines.push(namedLine(key, it));
      lines.push(...anonLines(g, noun));
    }
    lines.push('');
  }

  lines.push('## In progress', '');
  const { openPrs, branches } = model.inProgress;
  if (!model.progressTotal) lines.push('Nothing open right now.', '');
  else {
    if (openPrs.total) {
      lines.push(`- **Open PRs:** ${openPrs.total}`);
      for (const it of openPrs.named) lines.push(`  - ${mdLink(`${it.label}#${it.number}`, it.url)}${itemTitle(it)} (${it.status})`);
      lines.push(...anonLines(openPrs, ['open PR', 'open PRs'], true));
    }
    if (branches.total) {
      lines.push(`- **Branches with unmerged commits:** ${branches.total}`);
      for (const it of branches.named) lines.push(`  - ${mdLink(it.label, it.url)}, branch ${escapeMd(it.branch, { max: 80 })}: ${plural(it.ahead, 'commit')} not merged yet`);
      lines.push(...anonLines(branches, ['branch', 'branches']));
    }
    lines.push('');
  }

  if (model.local.length) {
    lines.push('## Local apps', '');
    for (const item of model.local) {
      lines.push(`- **${escapeMd(item.source)}**`);
      for (const l of item.lines) lines.push(`  - ${escapeMd(l)}`);
    }
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
