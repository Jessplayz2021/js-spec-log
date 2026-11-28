// Summary building, privacy (anonymisation), Markdown escaping and quiet days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSummary, renderMarkdown, commitMessage, oneLineSummary } from '../lib/summary.mjs';
import { createPrivacy } from '../lib/privacy.mjs';
import { escapeMd, mdLink, isSafeGitHubUrl } from '../lib/markdown.mjs';
import { LOGIN, LOG_REPO, NOW, TODAY, TZ, PUBLIC_OWN, PUBLIC_OTHER, PRIVATE, SECRETS, mixedWorld, quietWorld, addToolPush, pr, push, commit, event, hoursAgo, repo } from './helpers.mjs';

const FROM = NOW - 86_400_000;

function build(w, { extraPublicRepos = [], branches = null, local = [], repoChecks = [] } = {}) {
  const privacy = createPrivacy({ login: LOGIN, extraPublicRepos });
  const pushCommits = new Map();
  for (const e of w.events.filter((x) => x.type === 'PushEvent')) {
    pushCommits.set(e.id, w.compare[`${e.repo.name} ${e.payload.before}...${e.payload.head}`] ?? null);
  }
  const defaultBranches = Object.entries(w.ahead).map(([k, ahead]) => {
    const [r, branch] = k.split(':');
    return { repo: r, branch, base: 'main', ahead };
  });
  const data = { contributions: w.summary.contributions, mergedPrs: w.summary.merged, openedPrs: w.summary.opened, openPrs: w.summary.open, ownedRepos: w.summary.repositories };
  return buildSummary({ privacy, login: LOGIN, logRepo: LOG_REPO, from: FROM, to: NOW, data, events: w.events, pushCommits, branches: branches ?? defaultBranches, local, repoChecks });
}
const render = (model) => renderMarkdown(model, { date: TODAY, timeZone: TZ, generatedAt: NOW, sinceLastLog: false });

function assertNoSecrets(text, label) {
  for (const s of SECRETS) assert.equal(text.toLowerCase().includes(s.toLowerCase()), false, `${label} leaked "${s}"`);
}

test('summary: counts what was done and what is in progress', () => {
  const m = build(mixedWorld());
  assert.equal(m.done.merged.total, 2);
  assert.equal(m.done.opened.total, 1);
  assert.equal(m.done.commits.total, 4 + 6 + 3); // dashboard: max(calendar 2, pushed 3)
  assert.equal(m.done.reviews.total, 1);
  assert.equal(m.inProgress.openPrs.total, 5);
  assert.equal(m.inProgress.branches.total, 3);
  assert.equal(m.isEmpty, false);
  assert.equal(oneLineSummary(m), '2 PRs merged, 1 PR opened, 13 commits, 1 review, 5 PRs in progress, 3 branches in progress');
});

test('summary: your public repos are named with links and statuses, never titles or branch names', () => {
  const md = render(build(mixedWorld()));
  assert.match(md, /\[js\\-spec\\-garage\\#12\]\(https:\/\/github\.com\/sam-dev\/js-spec-garage\/pull\/12\)\n/);
  assert.match(md, /\[js\\-spec\\-garage\\#14\]\(https:\/\/github\.com\/sam-dev\/js-spec-garage\/pull\/14\) \(in review\)/);
  assert.match(md, /\\#15\]\([^)]+\) \(draft\)/);
  assert.match(md, /\[js\\-spec\\-garage\]\(https:\/\/github\.com\/sam-dev\/js-spec-garage\): 4 commits/);
  assert.match(md, /\[js\\-spec\\-garage\]\(https:\/\/github\.com\/sam-dev\/js-spec-garage\): a branch with 3 commits not merged yet/);
  // Counts and links only: free text from a public repo is never copied into the public log.
  for (const text of ['daily draft streak', 'compare two builds', 'new parts table', 'try\\-new\\-colours', 'try-new-colours']) {
    assert.ok(!md.includes(text), `free text leaked: ${text}`);
  }
  assert.match(md, /^## Done$/m);
  assert.match(md, /^## In progress$/m);
});

test('PRIVACY: private repo names, titles, branches and URLs never reach the log, README line or commit message', () => {
  const m = build(mixedWorld());
  const md = render(m);
  const msg = commitMessage(TODAY, m);
  assertNoSecrets(md, 'log');
  assertNoSecrets(msg, 'commit message');
  assertNoSecrets(JSON.stringify(m, (k, v) => (v instanceof Set ? [...v] : v instanceof Map ? [...v] : v)), 'model');
  // ...but the work is still counted honestly.
  assert.match(md, /1 PR merged in a private project/);
  assert.match(md, /1 PR opened in a private project/);
  assert.match(md, /9 commits across 2 private projects/);
  assert.match(md, /1 PR reviewed in a private project/);
  assert.match(md, /2 open PRs across 2 private projects \(1 draft, 1 in review\)/);
  assert.match(md, /2 branches in a private project/);
});

test('PRIVACY: public repos owned by someone else are counted, not named', () => {
  const md = render(build(mixedWorld()));
  assert.doesNotMatch(md, /octo-org|hello-world|Fix typo in docs/);
  assert.match(md, /1 open PR in a project owned by someone else/);
});

test('PRIVACY: extraPublicRepos names a public repo you don\'t own, but can never unmask a private one', () => {
  const w = mixedWorld();
  const md = render(build(w, { extraPublicRepos: [PUBLIC_OTHER.nameWithOwner, PRIVATE[0].nameWithOwner, PRIVATE[2].nameWithOwner] }));
  assert.match(md, /\[octo\\-org\/hello\\-world\\#3\]\(https:\/\/github\.com\/octo-org\/hello-world\/pull\/3\) \(in review\)/);
  assert.ok(!md.includes('Fix typo in docs'), 'titles are never published');
  assertNoSecrets(md, 'log with extraPublicRepos');
});

test('PRIVACY: unknown visibility is treated as private', () => {
  const w = quietWorld();
  const mystery = { nameWithOwner: `${LOGIN}/mystery-project`, owner: { login: LOGIN } }; // no isPrivate at all
  w.summary.open = [pr(mystery, 7, 'Mystery title')];
  const md = render(build(w));
  assert.doesNotMatch(md, /mystery/i);
  assert.match(md, /1 open PR in a private project/);
});

test('PRIVACY: if any source says private, private wins', () => {
  const w = quietWorld();
  const flipped = repo(`${LOGIN}/flip-flop`, false); // GraphQL says public...
  w.summary.open = [pr(flipped, 1, 'Flip title')];
  w.events.push(event('IssueCommentEvent', { repoName: flipped.nameWithOwner, at: hoursAgo(3), isPublic: false })); // ...an event says private
  const md = render(build(w));
  assert.doesNotMatch(md, /flip/i);
});

test('PRIVACY: a private repo\'s push found only through events is anonymous too', () => {
  const w = quietWorld();
  const p = push(PRIVATE[1].nameWithOwner, { at: hoursAgo(3), isPublic: false, before: 'b'.repeat(40), head: 'c'.repeat(40) });
  w.events.push(p);
  w.compare[`${PRIVATE[1].nameWithOwner} ${'b'.repeat(40)}...${'c'.repeat(40)}`] = [commit(10, { message: 'SECRET TITLE in a commit' })];
  const md = render(build(w));
  assertNoSecrets(md, 'log');
  assert.match(md, /1 commit in a private project/);
});

test('commits: the tool\'s own log commits and other people\'s commits are left out', () => {
  const w = quietWorld();
  addToolPush(w, { at: hoursAgo(23), extraCommits: [commit(77, { message: 'Tidy README by hand', at: hoursAgo(23) })] });
  const p = push(PUBLIC_OWN.nameWithOwner, { at: hoursAgo(2), before: 'd'.repeat(40), head: 'e'.repeat(40) });
  w.events.push(p);
  w.compare[`${PUBLIC_OWN.nameWithOwner} ${'d'.repeat(40)}...${'e'.repeat(40)}`] = [
    commit(20), commit(21, { author: 'teammate' }), commit(22, { at: hoursAgo(30) }), // only #20 is yours, in the window
  ];
  w.summary.contributions.commitContributionsByRepository = [{ repository: repo(LOG_REPO, false), contributions: { totalCount: 5 } }]; // ignored
  const m = build(w);
  assert.equal(m.done.commits.total, 2); // 1 hand-written commit in the log repo + 1 in garage
  assert.doesNotMatch(render(m), /Daily log 2026-11-27/);
});

test('quiet day: empty model, "quiet day" note and commit message', () => {
  const m = build(quietWorld());
  assert.equal(m.isEmpty, true);
  const md = render(m);
  assert.match(md, /Quiet day — no changes since the last log, and nothing in progress\./);
  assert.match(md, /\*\*Summary:\*\* Quiet day, no changes since the last log/);
  assert.equal(commitMessage(TODAY, m), 'Daily log 2026-11-28: quiet day, no changes since the last log');
});

test('nothing done but things in progress is not a quiet day', () => {
  const w = quietWorld();
  w.summary.open = [pr(PUBLIC_OWN, 2, 'Still going')];
  const m = build(w);
  assert.equal(m.isEmpty, false);
  assert.equal(oneLineSummary(m), 'no new changes, 1 PR in progress');
  assert.match(render(m), /Nothing new since the last log\./);
});

test('the commit message is one line, counts only, and starts with the tool mark', () => {
  const msg = commitMessage(TODAY, build(mixedWorld()));
  assert.match(msg, /^Daily log 2026-11-28: [^\n]+$/);
  assert.doesNotMatch(msg, /garage|Co-Authored-By|Claude|Generated/i);
});

test('PRIVACY: hostile titles and branch names never reach the log at all', () => {
  const w = quietWorld();
  const evil = '<img src=x onerror=alert(1)> [click](https://evil.example) **bold** | a | b | $x^2$ @everyone `code` # head\nnew line';
  w.summary.open = [pr(PUBLIC_OWN, 9, evil)];
  const md = render(build(w));
  const line = md.split('\n').find((l) => l.includes('#9'));
  assert.ok(line, 'PR line present');
  assert.equal(line, '  - [js\\-spec\\-garage\\#9](https://github.com/sam-dev/js-spec-garage/pull/9) (in review)');
  // mixedWorld knows js-spec-garage is public, so its branch is named by repo, never by branch name.
  const md2 = render(build(mixedWorld(), { branches: [{ repo: PUBLIC_OWN.nameWithOwner, branch: 'feature/<img onerror=x>-@everyone', ahead: 2 }] }));
  assert.match(md2, /\[js\\-spec\\-garage\]\(https:\/\/github\.com\/sam-dev\/js-spec-garage\): a branch with 2 commits not merged yet/);
  for (const out of [md, md2]) {
    for (const bit of ['img', 'evil.example', 'everyone', 'bold', 'new line', 'feature/']) assert.ok(!out.includes(bit), `leaked: ${bit}`);
  }
});

test('MARKDOWN: escapeMd basics', () => {
  assert.equal(escapeMd('a_b*c'), 'a\\_b\\*c');
  assert.equal(escapeMd('  many   spaces\tand\nlines '), 'many spaces and lines');
  assert.equal(escapeMd('x'.repeat(300)).length, 140);
  assert.equal(escapeMd('zero\u200bwidth\u202eflip'), 'zerowidthflip');
  assert.equal(escapeMd(null), '');
});

test('MARKDOWN: only plain github.com links are used', () => {
  assert.equal(isSafeGitHubUrl('https://github.com/sam-dev/js-spec-garage/pull/3'), true);
  for (const bad of ['javascript:alert(1)', 'https://github.com.evil.example/a/b', 'http://github.com/a/b', 'https://github.com/a/b/pull/3?x=1', 'https://github.com/a/b)/x']) {
    assert.equal(isSafeGitHubUrl(bad), false, bad);
  }
  assert.equal(mdLink('t', 'javascript:alert(1)'), 't');
});

test('local app notes are escaped in the log', () => {
  const md = render(build(quietWorld(), { local: [{ source: 'MATSUMI', lines: ['1 new run:', 'Skyline [R34](x) (S1) 1:23.456'] }] }));
  assert.match(md, /## Local apps/);
  assert.match(md, /Skyline \\\[R34\\\]\\\(x\\\) \\\(S1\\\) 1\\:23\\\.456/);
});

test('the log header says it was automatic and which window it covers', () => {
  const md = render(build(mixedWorld()));
  assert.match(md, /^# Daily log: Saturday 28 November 2026$/m);
  assert.match(md, /Written automatically by \[JS SPEC \/\/ DAILY LOG\]\(\.\.\/\.\.\/\.\.\/README\.md\)/);
  assert.match(md, /covers the last 24 hours: Fri, 27 Nov 2026, 21:00 to Sat, 28 Nov 2026, 21:00/);
});

test('PRIVACY: an event saying "public" is not enough to name a repo (it is the visibility back then)', () => {
  const w = quietWorld();
  const name = `${LOGIN}/went-private`;
  const p = push(name, { at: hoursAgo(3), isPublic: true, before: 'f'.repeat(40), head: '1'.repeat(40) });
  w.events.push(p);
  w.compare[`${name} ${'f'.repeat(40)}...${'1'.repeat(40)}`] = [commit(30, { at: hoursAgo(3) })];
  const md = render(build(w));
  assert.doesNotMatch(md, /went-private/);
  assert.match(md, /1 commit in a private project/);
  // A live lookup that says it's public (under the same name) is what makes it nameable.
  const confirmed = render(build(w, { repoChecks: [{ nameWithOwner: name, isPrivate: false }] }));
  assert.match(confirmed, /\[went\\-private\]\(https:\/\/github\.com\/sam-dev\/went-private\): 1 commit/);
});
