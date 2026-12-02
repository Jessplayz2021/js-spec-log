// Shared test fixtures: a made-up GitHub account, a fake fetch that answers like GitHub, and
// temporary git repos. Nothing here touches the network.
//
// The private repos deliberately use the kinds of names that must never appear in a public log
// (one in an organisation, one owned by someone else and two of your own), with titles and branch
// names that are easy to search for.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const pexec = promisify(execFile);
export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const LOGIN = 'sam-dev';
export const TOKEN = `gho_${'Q7x'.repeat(12)}`; // looks like a real token, isn't one
export const TZ = 'Europe/London';
// 21:00 on Saturday 28 November 2026 in London (GMT, so also 21:00 UTC).
export const NOW = Date.parse('2026-11-28T21:00:00Z');
export const TODAY = '2026-11-28';
export const LOG_REPO = `${LOGIN}/js-spec-log`;

export const repo = (nameWithOwner, isPrivate) => ({ nameWithOwner, isPrivate, owner: { login: nameWithOwner.split('/')[0] } });

export const PUBLIC_OWN = repo(`${LOGIN}/js-spec-garage`, false);
export const PUBLIC_OTHER = repo('octo-org/hello-world', false);
export const PRIVATE = [
  repo('example-studio/hidden-server', true),
  repo('other-owner/closed-tuning', true),
  repo(`${LOGIN}/secret-tracker`, true),
  repo(`${LOGIN}/secret-dashboard`, true),
];
// Strings that must never reach the output.
export const SECRETS = [
  'example-studio', 'hidden-server', 'other-owner', 'closed-tuning', 'secret-tracker', 'secret-dashboard',
  'SECRET TITLE', 'Hidden roadmap', 'secret-branch', 'stealth-feature', '/pull/77', '/pull/88', '/pull/99',
];

const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
export const hoursAgo = (h, from = NOW) => iso(from - h * 3_600_000);

let eventId = 1000;
export function event(type, { repoName, at, actor = LOGIN, isPublic = true, payload = {} }) {
  eventId += 1;
  return { id: String(eventId), type, actor: { login: actor }, repo: { name: repoName }, public: isPublic, created_at: at, payload };
}

const sha = (n) => String(n).padStart(40, '0').replace(/^0/, 'a');
export const commit = (n, { message = 'Real work', author = LOGIN, at = hoursAgo(1) } = {}) => ({
  sha: sha(n),
  author: author ? { login: author } : null,
  commit: { message, author: { date: at }, committer: { date: at } },
});
export const push = (repoName, { at, before = sha(9000), head = sha(9001), isPublic = true } = {}) =>
  event('PushEvent', { repoName, at, isPublic, payload: { repository_id: 1, push_id: 2, ref: 'refs/heads/main', head, before } });

export const emptyContributions = () => ({
  totalPullRequestContributions: 0,
  totalPullRequestReviewContributions: 0,
  totalIssueContributions: 0,
  restrictedContributionsCount: 0,
  commitContributionsByRepository: [],
});

export const pr = (r, number, title, extra = {}) => ({
  number, title, url: `https://github.com/${r.nameWithOwner}/pull/${number}`, isDraft: false, state: 'OPEN', reviewDecision: null,
  createdAt: hoursAgo(5), mergedAt: null, repository: r, ...extra,
});

// A quiet account: nothing today, nothing recently, nothing open.
export function quietWorld() {
  return {
    login: LOGIN,
    activity: emptyContributions(),
    events: [],
    summary: { contributions: { commitContributionsByRepository: [], pullRequestReviewContributions: { nodes: [] } }, repositories: [], merged: [], opened: [], open: [] },
    compare: {},  // "owner/repo before...head" -> commits
    commits: {},  // "owner/repo sha" -> commit
    repos: {},    // "owner/repo" -> what GET /repos/owner/repo answers (full_name, private)
    ahead: {},    // "owner/repo:branch" -> aheadCount
  };
}

// A busy-yesterday world with public and private work mixed together (nothing today).
export function mixedWorld() {
  const w = quietWorld();
  const [studio, closed, tracker, dashboard] = PRIVATE;
  w.summary.merged = [
    pr(PUBLIC_OWN, 12, 'Add the daily draft streak', { state: 'MERGED', mergedAt: hoursAgo(20) }),
    pr(studio, 77, 'SECRET TITLE: billing rework', { state: 'MERGED', mergedAt: hoursAgo(21) }),
  ];
  w.summary.opened = [pr(tracker, 88, 'Hidden roadmap item', { createdAt: hoursAgo(22) })];
  w.summary.open = [
    pr(PUBLIC_OWN, 14, 'Garage: compare two builds', { reviewDecision: 'REVIEW_REQUIRED' }),
    pr(PUBLIC_OWN, 15, 'WIP: new parts table', { isDraft: true }),
    pr(tracker, 88, 'Hidden roadmap item', { isDraft: true }),
    pr(closed, 99, 'SECRET TITLE two', {}),
    pr(PUBLIC_OTHER, 3, 'Fix typo in docs for octo', {}),
  ];
  w.summary.contributions.commitContributionsByRepository = [
    { repository: PUBLIC_OWN, contributions: { totalCount: 4 } },
    { repository: studio, contributions: { totalCount: 6 } },
    { repository: dashboard, contributions: { totalCount: 2 } },
  ];
  w.summary.contributions.pullRequestReviewContributions = {
    nodes: [{ occurredAt: hoursAgo(19), pullRequest: { number: 5, title: 'SECRET TITLE review', url: 'https://github.com/example-studio/hidden-server/pull/5', repository: studio } }],
  };
  w.summary.repositories = [
    { ...PUBLIC_OWN, isArchived: false, isFork: false, pushedAt: hoursAgo(20), defaultBranchRef: { name: 'main' }, refs: { nodes: [
      { name: 'main', target: { committedDate: hoursAgo(20) }, associatedPullRequests: { totalCount: 0 } },
      { name: 'try-new-colours', target: { committedDate: hoursAgo(30) }, associatedPullRequests: { totalCount: 0 } },
      { name: 'compare-builds', target: { committedDate: hoursAgo(25) }, associatedPullRequests: { totalCount: 1 } },
    ] } },
    { ...tracker, isArchived: false, isFork: false, pushedAt: hoursAgo(22), defaultBranchRef: { name: 'main' }, refs: { nodes: [
      { name: 'secret-branch', target: { committedDate: hoursAgo(22) }, associatedPullRequests: { totalCount: 0 } },
      { name: 'stealth-feature', target: { committedDate: hoursAgo(40) }, associatedPullRequests: { totalCount: 0 } },
    ] } },
  ];
  w.ahead = { [`${PUBLIC_OWN.nameWithOwner}:try-new-colours`]: 3, [`${tracker.nameWithOwner}:secret-branch`]: 2, [`${tracker.nameWithOwner}:stealth-feature`]: 1 };
  // A push yesterday evening to a private repo, found through the events feed.
  const p = push(dashboard.nameWithOwner, { at: hoursAgo(22), isPublic: false, before: sha(1), head: sha(2) });
  w.events.push(p);
  w.compare[`${dashboard.nameWithOwner} ${sha(1)}...${sha(2)}`] = [commit(1, { at: hoursAgo(22) }), commit(2, { at: hoursAgo(22) }), commit(3, { at: hoursAgo(22) })];
  return w;
}

// The tool's own log commit from yesterday, pushed to the log repo.
export function addToolPush(w, { at, extraCommits = [] }) {
  const n = Object.keys(w.compare).length + 500;
  const p = push(LOG_REPO, { at, before: sha(n), head: sha(n + 1) });
  w.events.unshift(p);
  w.compare[`${LOG_REPO} ${sha(n)}...${sha(n + 1)}`] = [commit(n, { message: 'Daily log 2026-11-27: quiet day, no changes since the last log', at }), ...extraCommits];
  return p;
}

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

// A fetch that answers like api.github.com for the given world. Records every call in `calls`.
export function fakeGitHub(w, { onRequest } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers, body: init.body });
    if (onRequest) {
      const r = await onRequest(String(url), init);
      if (r) return r;
    }
    const u = new URL(url);
    if (u.origin !== 'https://api.github.com') throw new Error(`unexpected host ${u.origin}`);
    if (u.pathname === '/graphql') {
      const { query, variables } = JSON.parse(init.body);
      const op = /query (\w+)/.exec(query)?.[1];
      if (op === 'DailyLogActivity') return json({ data: { viewer: { login: w.login, contributionsCollection: w.activity } } });
      if (op === 'DailyLogSummary') {
        return json({ data: {
          viewer: { login: w.login, contributionsCollection: w.summary.contributions, repositories: { nodes: w.summary.repositories } },
          merged: { nodes: w.summary.merged }, opened: { nodes: w.summary.opened }, open: { issueCount: w.summary.open.length, nodes: w.summary.open },
        } });
      }
      if (op === 'DailyLogBranches') {
        const data = {};
        for (let i = 0; `o${i}` in variables; i++) {
          const key = `${variables[`o${i}`]}/${variables[`n${i}`]}:${variables[`h${i}`].replace('refs/heads/', '')}`;
          data[`b${i}`] = { ref: { compare: { aheadCount: w.ahead[key] ?? 0 } } };
        }
        return json({ data });
      }
      return json({ errors: [{ message: `unknown operation ${op}` }] });
    }
    let m = /^\/users\/([^/]+)\/events$/.exec(u.pathname);
    if (m) {
      const page = Number(u.searchParams.get('page') ?? 1);
      return json(page === 1 ? w.events : []);
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(u.pathname);
    if (m) {
      const commits = w.compare[`${m[1]}/${m[2]} ${m[3]}...${m[4]}`];
      return commits ? json({ total_commits: commits.length, commits }) : json({ message: 'Not Found' }, 404);
    }
    m = /^\/repos\/([^/]+)\/([^/]+)$/.exec(u.pathname);
    if (m) {
      const r = w.repos[`${m[1]}/${m[2]}`];
      return r ? json(r) : json({ message: 'Not Found' }, 404);
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/commits\/([0-9a-f]+)$/.exec(u.pathname);
    if (m) {
      const c = w.commits[`${m[1]}/${m[2]} ${m[3]}`];
      return c ? json(c) : json({ message: 'Not Found' }, 404);
    }
    return json({ message: 'Not Found' }, 404);
  };
  return { fetchImpl, calls };
}

// Collects everything printed.
export function capture() {
  const lines = [];
  const out = { log: (s) => lines.push(String(s)), warn: (s) => lines.push(String(s)), error: (s) => lines.push(String(s)) };
  return { out, lines, text: () => lines.join('\n') };
}

export const git = async (cwd, ...args) => (await pexec('git', args, { cwd, windowsHide: true })).stdout.trim();

// A throwaway copy of this app's repo layout: README.md (with the Recent days markers), its own
// git repo on `main` with a test identity and one commit.
export async function tempRepo(t, { config } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'js-spec-log-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.copyFile(path.join(APP_DIR, 'README.md'), path.join(dir, 'README.md'));
  await fs.writeFile(path.join(dir, '.gitignore'), 'data/\nconfig.json\n');
  // The app is pinned to config "ghUser" (js-spec-idm#75); the fake world signs in as LOGIN.
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ ghUser: LOGIN, ...config }));
  await git(dir, 'init', '-q', '-b', 'main');
  await git(dir, 'config', 'user.name', 'Test Person');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'commit.gpgsign', 'false');
  await git(dir, 'add', 'README.md', '.gitignore');
  await git(dir, 'commit', '-q', '-m', 'Initial commit');
  return dir;
}

// Every file under dir (except .git) with its contents, for "nothing changed" checks.
export async function snapshot(dir) {
  const out = {};
  async function walk(d) {
    for (const ent of await fs.readdir(d, { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) await walk(p);
      else out[path.relative(dir, p)] = await fs.readFile(p, 'utf8');
    }
  }
  await walk(dir);
  return out;
}
