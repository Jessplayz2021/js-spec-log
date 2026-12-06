// Whole runs against a fake GitHub and a real (temporary) git repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runDaily, assertToday, ALREADY_ACTIVE, EXIT } from '../lib/run.mjs';
import { parseArgs } from '../daily.mjs';
import { readRuns } from '../lib/runlog.mjs';
import { APP_DIR, NOW, TODAY, TOKEN, TZ, SECRETS, LOGIN, PUBLIC_OWN, quietWorld, mixedWorld, addToolPush, push, commit, hoursAgo, fakeGitHub, capture, tempRepo, git, snapshot } from './helpers.mjs';

const LOG_FILE = 'logs/2026/11/2026-11-28.md';
const NO_TASK = async () => ({ supported: true, installed: false });

async function run(dir, w, { mode = 'run', force = false, date = null, now = () => NOW, env = process.env, readToken, fetchImpl } = {}) {
  const gh = fakeGitHub(w);
  const cap = capture();
  const result = await runDaily({
    mode, force, date, appDir: dir, now, env,
    fetchImpl: fetchImpl ?? gh.fetchImpl,
    readToken: readToken ?? (async () => ({ token: TOKEN })),
    queryTaskImpl: NO_TASK,
    out: cap.out,
  });
  return { result, text: cap.text(), calls: gh.calls };
}

const exists = (p) => fs.access(p).then(() => true, () => false);
const commitCount = async (dir) => Number(await git(dir, 'rev-list', '--count', 'HEAD'));

function assertNoSecrets(text, label) {
  for (const s of SECRETS) assert.equal(text.toLowerCase().includes(s.toLowerCase()), false, `${label} leaked "${s}"`);
}

test('quiet day with quietDays "skip" (the default): commits nothing', async (t) => {
  const dir = await tempRepo(t);
  const { result, text } = await run(dir, quietWorld());
  assert.equal(result.exitCode, EXIT.OK);
  assert.equal(result.outcome, 'quiet-skip');
  assert.match(text, /Quiet day/);
  assert.equal(await exists(path.join(dir, 'logs')), false);
  assert.equal(await commitCount(dir), 1);
  assert.equal((await readRuns(path.join(dir, 'data', 'runs.jsonl')))[0].outcome, 'quiet-skip');
});

test('quiet day with quietDays "log": one honest commit, no trailers, real date, repo identity', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  const before = Date.now();
  // Fake dates and identity in the environment must be ignored.
  const env = { ...process.env, GIT_AUTHOR_DATE: '2001-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z', GIT_AUTHOR_NAME: 'Someone Else' };
  const { result } = await run(dir, quietWorld(), { env });
  assert.equal(result.outcome, 'logged');
  assert.equal(result.pushed, null);
  const msg = 'Daily log 2026-11-28: quiet day, no changes since the last log';
  assert.equal(await git(dir, 'log', '-1', '--format=%B'), msg);
  assert.equal(await git(dir, 'log', '-1', '--format=%(trailers)'), '');
  assert.equal(await git(dir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>'), 'Test Person <test@example.com>|Test Person <test@example.com>');
  for (const fmt of ['%aI', '%cI']) {
    const when = Date.parse(await git(dir, 'log', '-1', `--format=${fmt}`));
    assert.ok(when >= before - 5000 && when <= Date.now() + 5000, `${fmt} is the real time`);
  }
  assert.equal(await git(dir, 'show', '--name-only', '--format=', 'HEAD'), `README.md\n${LOG_FILE}`);
  assert.match(await fs.readFile(path.join(dir, LOG_FILE), 'utf8'), /Quiet day — no changes since the last log/);
  const readme = await fs.readFile(path.join(dir, 'README.md'), 'utf8');
  assert.match(readme, /- \[2026-11-28\]\(logs\/2026\/11\/2026-11-28\.md\): Quiet day, no changes since the last log/);
});

test('a normal day: writes the log and README, private work anonymised everywhere', async (t) => {
  const dir = await tempRepo(t);
  const { result, text } = await run(dir, mixedWorld());
  assert.equal(result.outcome, 'logged', text);
  const log = await fs.readFile(path.join(dir, LOG_FILE), 'utf8');
  const readme = await fs.readFile(path.join(dir, 'README.md'), 'utf8');
  const message = await git(dir, 'log', '-1', '--format=%B');
  assertNoSecrets(log, 'log file');
  assertNoSecrets(readme, 'README');
  assertNoSecrets(message, 'commit message');
  assertNoSecrets(text, 'console output');
  assertNoSecrets(await fs.readFile(path.join(dir, 'data', 'runs.jsonl'), 'utf8'), 'runs.jsonl');
  assert.match(log, /\[js\\-spec\\-garage\\#12\]\(https:\/\/github\.com\/sam-dev\/js-spec-garage\/pull\/12\)\n/);
  assert.doesNotMatch(log, /Add the daily draft streak/, 'PR titles are never published, even for public repos');
  assert.doesNotMatch(log, /Add the daily draft streak/, 'PR titles are never published, even for public repos');
  assert.match(log, /9 commits across 2 private projects/);
  assert.equal(message, 'Daily log 2026-11-28: 2 PRs merged, 1 PR opened, 13 commits, 1 review, 5 PRs in progress, 3 branches in progress');
  assert.match(readme, /\[2026-11-28\]\(logs\/2026\/11\/2026-11-28\.md\): 2 PRs merged/);
});

test('already active today: says so, writes nothing', async (t) => {
  const dir = await tempRepo(t);
  const w = mixedWorld();
  w.activity.totalPullRequestContributions = 1;
  const { result, text, calls } = await run(dir, w);
  assert.equal(result.outcome, 'already-active');
  assert.match(text, new RegExp(ALREADY_ACTIVE));
  assert.equal(await exists(path.join(dir, 'logs')), false);
  assert.equal(await commitCount(dir), 1);
  assert.equal(calls.some((c) => c.body?.includes('DailyLogSummary')), false, 'stops before collecting the summary');
});

test('already active from the events feed alone (the calendar lags)', async (t) => {
  const dir = await tempRepo(t);
  const w = mixedWorld();
  w.events.unshift(push(PUBLIC_OWN.nameWithOwner, { at: hoursAgo(1) }));
  assert.equal((await run(dir, w)).result.outcome, 'already-active');
});

test('the tool\'s own commit earlier today does not count as activity', async (t) => {
  const dir = await tempRepo(t);
  const w = mixedWorld();
  addToolPush(w, { at: hoursAgo(2) });
  w.activity.commitContributionsByRepository = [{ repository: { nameWithOwner: `${LOGIN}/js-spec-log`, isPrivate: false }, contributions: { totalCount: 1 } }];
  const { result, text } = await run(dir, w);
  assert.equal(result.outcome, 'logged', text);
});

test('--force logs on an active day, still for today only', async (t) => {
  const dir = await tempRepo(t);
  const w = mixedWorld();
  w.activity.totalIssueContributions = 2;
  const { result, text } = await run(dir, w, { force: true });
  assert.equal(result.outcome, 'logged');
  assert.match(text, /--force: ignoring today's activity/);
  assert.match(await git(dir, 'log', '-1', '--format=%B'), /^Daily log 2026-11-28: /);
  // The log must not pretend it was a day with nothing else going on.
  const log = await fs.readFile(path.join(dir, LOG_FILE), 'utf8');
  assert.match(log, /run by hand with --force on a day that already had other GitHub activity/);
  assert.doesNotMatch(log, /no other GitHub activity/);
});

test('a normal (not forced) log says there had been no other activity *yet* that day', async (t) => {
  const dir = await tempRepo(t);
  await run(dir, mixedWorld());
  const log = await fs.readFile(path.join(dir, LOG_FILE), 'utf8');
  // Checked at 21:00, so it can't claim the whole day: you might still push something at 23:00.
  assert.match(log, /Written automatically by .*, when there had been no other GitHub activity yet that day\./);
  assert.doesNotMatch(log, /on a day with no other GitHub activity/);
  assert.doesNotMatch(log, /--force/);
});

test('--force on a quiet day says it was run by hand, not "automatically"', async (t) => {
  const dir = await tempRepo(t);
  await run(dir, mixedWorld(), { force: true, now: () => Date.parse('2026-11-28T09:30:00Z') });
  const log = await fs.readFile(path.join(dir, LOG_FILE), 'utf8');
  assert.match(log, /Written by .* \(Europe\/London\), run by hand with --force, when there had been no other GitHub activity yet that day\./);
  assert.doesNotMatch(log, /Written automatically/);
});

test('one log a day: if today\'s log exists, even --force does nothing', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  assert.equal((await run(dir, quietWorld())).result.outcome, 'logged');
  const again = await run(dir, quietWorld(), { force: true });
  assert.equal(again.result.outcome, 'already-logged');
  assert.equal(await commitCount(dir), 2);
});

test('--dry-run prints everything and touches nothing', async (t) => {
  const dir = await tempRepo(t);
  const head = await git(dir, 'rev-parse', 'HEAD');
  const before = await snapshot(dir);
  const { result, text } = await run(dir, mixedWorld(), { mode: 'dry-run' });
  assert.equal(result.outcome, 'dry-run');
  assert.deepEqual(await snapshot(dir), before, 'no files written');
  assert.equal(await exists(path.join(dir, 'data')), false, 'no run log');
  assert.equal(await git(dir, 'rev-parse', 'HEAD'), head, 'no commit');
  assert.equal(await git(dir, 'status', '--porcelain'), '');
  assert.match(text, /DRY RUN for 2026-11-28/);
  assert.match(text, /--- would write logs\/2026\/11\/2026-11-28\.md ---/);
  assert.match(text, /# Daily log: Saturday 28 November 2026/);
  assert.match(text, /Daily log 2026-11-28: 2 PRs merged/);
  assert.match(text, /no git remote, so it would not push/);
  assertNoSecrets(text, 'dry-run output');
  assert.equal(text.includes(TOKEN), false);
});

test('--dry-run on an active day says so, like the real run', async (t) => {
  const dir = await tempRepo(t);
  const w = mixedWorld();
  w.activity.totalPullRequestReviewContributions = 1;
  const { result, text } = await run(dir, w, { mode: 'dry-run' });
  assert.equal(result.outcome, 'already-active');
  assert.match(text, new RegExp(ALREADY_ACTIVE));
  assert.equal(await exists(path.join(dir, 'data')), false);
});

test('too early in the day: the scheduled run waits for notBefore; --force overrides', async (t) => {
  const dir = await tempRepo(t);
  const morning = () => Date.parse('2026-11-28T09:30:00Z');
  const early = await run(dir, mixedWorld(), { now: morning });
  assert.equal(early.result.outcome, 'too-early');
  const forced = await run(dir, mixedWorld(), { now: morning, mode: 'dry-run', force: true });
  assert.equal(forced.result.outcome, 'dry-run');
});

test('NO BACKFILL: any date other than today is refused', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  for (const date of ['2026-11-27', '2026-11-29', '2025-11-28']) {
    const { result, text } = await run(dir, quietWorld(), { date });
    assert.equal(result.exitCode, EXIT.USAGE);
    assert.equal(result.outcome, 'not-today');
    assert.match(text, /only ever logs today .* never backfills/i);
  }
  assert.equal(await exists(path.join(dir, 'logs')), false);
  assert.equal(await commitCount(dir), 1);
  assert.throws(() => assertToday('2026-11-27', NOW, TZ), /never backfills/);
  assert.equal(assertToday(TODAY, NOW, TZ), TODAY);
  // Passing today's own date is allowed (and pointless).
  assert.equal((await run(dir, quietWorld(), { date: TODAY })).result.outcome, 'logged');
});

test('NO BACKFILL: if midnight passes during the run, it stops instead of writing', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  let first = true;
  const now = () => (first ? ((first = false), NOW) : Date.parse('2026-11-29T00:00:01Z'));
  const { result, text } = await run(dir, quietWorld(), { now });
  assert.equal(result.exitCode, EXIT.ERROR);
  assert.match(text, /only ever logs today/);
  assert.equal(await exists(path.join(dir, 'logs')), false);
});

test('push: only when a remote exists; success is reported', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  const bare = await fs.mkdtemp(path.join(os.tmpdir(), 'js-spec-log-remote-'));
  t.after(() => fs.rm(bare, { recursive: true, force: true }));
  await git(bare, 'init', '-q', '--bare', '-b', 'main');
  await git(dir, 'remote', 'add', 'origin', bare);
  const { result, text } = await run(dir, quietWorld());
  assert.equal(result.outcome, 'logged');
  assert.equal(result.pushed, true);
  assert.match(text, /Pushed to "origin"/);
  assert.equal(await git(bare, 'log', '-1', '--format=%s', 'main'), 'Daily log 2026-11-28: quiet day, no changes since the last log');
});

test('push: a failed push keeps the commit and exits 4', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  await git(dir, 'remote', 'add', 'origin', path.join(os.tmpdir(), 'js-spec-log-no-such-remote-xyz'));
  const { result, text } = await run(dir, quietWorld());
  assert.equal(result.exitCode, EXIT.PUSH_FAILED);
  assert.equal(result.outcome, 'push-failed');
  assert.match(text, /The commit is kept/);
  assert.equal(await commitCount(dir), 2);
});

test('only the log and README are committed; anything else staged is left alone', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  await fs.writeFile(path.join(dir, 'notes.txt'), 'mine');
  await git(dir, 'add', 'notes.txt');
  await run(dir, quietWorld());
  assert.doesNotMatch(await git(dir, 'show', '--name-only', '--format=', 'HEAD'), /notes\.txt/);
  assert.match(await git(dir, 'status', '--porcelain'), /^A {2}notes\.txt$/m);
});

test('refuses to run outside its own git repo', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'js-spec-log-norepo-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.copyFile(path.join(APP_DIR, 'README.md'), path.join(dir, 'README.md'));
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ quietDays: 'log' }));
  const { result, text } = await run(dir, quietWorld());
  assert.equal(result.exitCode, EXIT.USAGE);
  assert.match(text, /not a git repository|inside another repository/);
});

test('gh not logged in: clear message, exit 3', async (t) => {
  const dir = await tempRepo(t);
  const { result, text } = await run(dir, quietWorld(), { readToken: async () => ({ error: 'not-logged-in', message: 'The GitHub CLI is installed but not logged in. Run "gh auth login" in a terminal, then try again.' }) });
  assert.equal(result.exitCode, EXIT.NO_GH);
  assert.match(text, /gh auth login/);
});

test('TOKEN: never appears in output, the run log, files or git history, even when errors quote it', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  // 1. A network failure whose text contains the token.
  const boom = await run(dir, quietWorld(), { fetchImpl: async () => { throw new Error(`connect failed for ${TOKEN}`); } });
  assert.equal(boom.result.exitCode, EXIT.ERROR);
  // 2. A GraphQL error message that (somehow) echoes it.
  const echo = await run(dir, quietWorld(), { fetchImpl: async () => new Response(JSON.stringify({ errors: [{ message: `bad credentials ${TOKEN}` }] })) });
  assert.equal(echo.result.exitCode, EXIT.ERROR);
  assert.match(echo.text, /\[redacted\]/);
  // 3. A normal successful run.
  const ok = await run(dir, quietWorld());
  assert.equal(ok.result.outcome, 'logged');
  // Every request carried it only in the Authorization header.
  for (const c of ok.calls) {
    assert.equal(c.url.includes(TOKEN), false);
    assert.equal(String(c.body ?? '').includes(TOKEN), false);
  }
  for (const out of [boom.text, echo.text, ok.text]) assert.equal(out.includes(TOKEN), false);
  const files = await snapshot(dir);
  for (const [name, content] of Object.entries(files)) assert.equal(content.includes(TOKEN), false, name);
  assert.equal((await git(dir, 'log', '-p', '--all')).includes(TOKEN), false);
});

test('--status: last run, schedule and today\'s verdict; writes nothing', async (t) => {
  const dir = await tempRepo(t);
  await run(dir, quietWorld()); // leaves one run-log line
  // A mirror run an hour ago, so nothing is overdue (tests/overdue.test.mjs covers the rest).
  await fs.writeFile(path.join(dir, 'data', 'mirrors.json'), JSON.stringify({ lastRun: { at: hoursAgo(1.1), finishedAt: hoursAgo(1), dir: 'D:\\m', repos: 1, ok: 1, failed: [], outcome: 'ok' } }));
  const runsBefore = await fs.readFile(path.join(dir, 'data', 'runs.jsonl'), 'utf8');
  const cap = capture();
  const w = quietWorld();
  w.activity.totalPullRequestContributions = 1;
  const result = await runDaily({
    mode: 'status', appDir: dir, now: () => NOW, fetchImpl: fakeGitHub(w).fetchImpl, readToken: async () => ({ token: TOKEN }), out: cap.out,
    queryTaskImpl: async () => ({ supported: true, installed: true, state: 'Ready', nextRun: '2026-11-29T21:00:00.000Z', lastRun: null, lastResult: 0 }),
  });
  assert.equal(result.exitCode, EXIT.OK);
  const text = cap.text();
  assert.match(text, /Last run: {2}Sat, 28 Nov 2026, 21:00: quiet-skip/);
  assert.match(text, /next run Sun, 29 Nov 2026, 21:00/);
  assert.match(text, /Today: {5}2026-11-28, active \(1 PR opened\)/);
  assert.equal(await fs.readFile(path.join(dir, 'data', 'runs.jsonl'), 'utf8'), runsBefore);
});

test('enabled: false does nothing at all', async (t) => {
  const dir = await tempRepo(t, { config: { enabled: false } });
  const { result, calls } = await run(dir, mixedWorld());
  assert.equal(result.outcome, 'disabled');
  assert.equal(calls.length, 0);
});

test('a broken config stops with exit 2 and says why', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'always' } });
  const { result, text } = await run(dir, quietWorld());
  assert.equal(result.exitCode, EXIT.USAGE);
  assert.match(text, /quietDays/);
});

test('CLI options', () => {
  assert.deepEqual(parseArgs([]), { mode: 'run', force: false, date: null, help: false });
  assert.deepEqual(parseArgs(['--dry-run', '--force']), { mode: 'dry-run', force: true, date: null, help: false });
  assert.equal(parseArgs(['--status']).mode, 'status');
  assert.equal(parseArgs(['--date=2026-01-01']).date, '2026-01-01');
  assert.match(parseArgs(['--status', '--dry-run']).error, /together/);
  assert.match(parseArgs(['--status', '--force']).error, /together/);
  assert.match(parseArgs(['--backfill']).error, /Unknown option/);
  assert.match(parseArgs(['--force', '--force']).error, /twice/);
});

test('README with uncommitted edits: refuses, so your half-done edits are never committed as a daily log', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  const readme = path.join(dir, 'README.md');
  await fs.appendFile(readme, '\nMy half-finished paragraph\n');
  const { result, text } = await run(dir, quietWorld());
  assert.equal(result.exitCode, EXIT.USAGE, text);
  assert.match(text, /README\.md has uncommitted changes/);
  assert.equal(await commitCount(dir), 1);
  assert.equal(await exists(path.join(dir, LOG_FILE)), false);
  assert.match(await fs.readFile(readme, 'utf8'), /My half-finished paragraph/, 'your edit is left alone');
  // A staged-only change counts too.
  await git(dir, 'add', 'README.md');
  assert.equal((await run(dir, quietWorld())).result.exitCode, EXIT.USAGE);
  assert.equal(await commitCount(dir), 1);
});

test('a failed commit is rolled back, so the next run can still log today', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  const readmeBefore = await fs.readFile(path.join(dir, 'README.md'), 'utf8');
  const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
  await fs.mkdir(path.dirname(hook), { recursive: true });
  await fs.writeFile(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
  const failed = await run(dir, quietWorld());
  assert.equal(failed.result.exitCode, EXIT.ERROR, failed.text);
  assert.equal(await exists(path.join(dir, LOG_FILE)), false, 'the log file is removed again');
  assert.equal(await fs.readFile(path.join(dir, 'README.md'), 'utf8'), readmeBefore, 'README is put back');
  assert.equal(await git(dir, 'status', '--porcelain'), '', 'nothing left staged or modified');
  await fs.rm(hook);
  const retry = await run(dir, quietWorld());
  assert.equal(retry.result.outcome, 'logged', retry.text);
  assert.equal(await commitCount(dir), 2);
});

test('a failed push is caught up by the next day\'s run: both commits are pushed', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  const bare = await fs.mkdtemp(path.join(os.tmpdir(), 'js-spec-log-remote-'));
  t.after(() => fs.rm(bare, { recursive: true, force: true }));
  await git(bare, 'init', '-q', '--bare', '-b', 'main');
  await git(dir, 'remote', 'add', 'origin', path.join(os.tmpdir(), 'js-spec-log-no-such-remote-xyz'));
  assert.equal((await run(dir, quietWorld())).result.outcome, 'push-failed');
  await git(dir, 'remote', 'set-url', 'origin', bare);
  const tomorrow = await run(dir, quietWorld(), { now: () => NOW + 86_400_000 });
  assert.equal(tomorrow.result.outcome, 'logged', tomorrow.text);
  assert.equal(tomorrow.result.pushed, true);
  assert.equal(await git(bare, 'log', '--format=%s', 'main'), [
    'Daily log 2026-11-29: quiet day, no changes since the last log',
    'Daily log 2026-11-28: quiet day, no changes since the last log',
    'Initial commit',
  ].join('\n'));
});

test('PRIVACY: repos known only from the events feed are looked up live; renamed or now-private ones stay anonymous', async (t) => {
  const dir = await tempRepo(t);
  const w = quietWorld();
  const add = (name, n) => {
    const p = push(name, { at: hoursAgo(22), isPublic: true, before: String(n).repeat(40), head: String(n + 1).repeat(40) });
    w.events.push(p);
    w.compare[`${name} ${String(n).repeat(40)}...${String(n + 1).repeat(40)}`] = [commit(40 + n, { at: hoursAgo(22) })];
  };
  add(`${LOGIN}/old-public-name`, 2);   // renamed since: GitHub answers with the new name
  add(`${LOGIN}/made-private-today`, 4); // public when pushed, private now
  add(`${LOGIN}/still-public`, 6);       // public then and now
  w.repos[`${LOGIN}/old-public-name`] = { full_name: `${LOGIN}/new-private-name`, private: true };
  w.repos[`${LOGIN}/made-private-today`] = { full_name: `${LOGIN}/made-private-today`, private: true };
  w.repos[`${LOGIN}/still-public`] = { full_name: `${LOGIN}/still-public`, private: false };
  const { result, text, calls } = await run(dir, w, { mode: 'dry-run' });
  assert.equal(result.outcome, 'dry-run', text);
  for (const s of ['old-public-name', 'new-private-name', 'made-private-today']) assert.equal(text.includes(s), false, `named ${s}`);
  assert.match(text, /\[still\\-public\]\(https:\/\/github\.com\/sam-dev\/still-public\): 1 commit/);
  assert.match(text, /2 commits across 2 private projects/);
  assert.equal(calls.filter((c) => c.method === 'GET' && /\/repos\/[^/]+\/[^/]+$/.test(new URL(c.url).pathname)).length, 3);
});
