// The smaller pieces: README section, config, local sources, token, GitHub client guard, git helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { START, END, renderRecentDays, updateReadme, listLogs, summaryOf, logPath } from '../lib/readme.mjs';
import { DEFAULT_CONFIG, validateConfig, loadConfig, isLoopbackUrl } from '../lib/config.mjs';
import { garageItem, matsumiItem, readLocalSources } from '../lib/local.mjs';
import { readGhToken, redact, makeLogger } from '../lib/token.mjs';
import { createGitHub, assertReadOnlyQuery, apiUrl } from '../lib/github.mjs';
import { ACTIVITY_QUERY, SUMMARY_QUERY, branchQuery, branchCandidates } from '../lib/collect.mjs';
import { cleanEnv, repoFromRemoteUrl } from '../lib/git.mjs';
import { appendRun, readRuns } from '../lib/runlog.mjs';
import { APP_DIR, NOW, TOKEN, TZ, LOGIN, hoursAgo } from './helpers.mjs';

const tmp = async (t) => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'js-spec-log-part-'));
  t.after(() => fs.rm(d, { recursive: true, force: true }));
  return d;
};

// ---------- README ----------

test('README: the committed README has exactly one Recent days block', async () => {
  const readme = await fs.readFile(path.join(APP_DIR, 'README.md'), 'utf8');
  assert.equal(readme.split(START).length, 2);
  assert.equal(readme.split(END).length, 2);
  assert.doesNotThrow(() => updateReadme(readme, renderRecentDays([], '2026-11-28')));
});

test('README: Recent days shows only the last 14 days, newest first, and nothing else changes', () => {
  const logs = ['2026-11-28', '2026-11-20', '2026-11-15', '2026-11-14', '2026-10-01'].map((date) => ({ date, file: logPath(date), summary: `summary for ${date}` }));
  const section = renderRecentDays(logs, '2026-11-28');
  assert.deepEqual(section.match(/\d{4}-\d{2}-\d{2}\]/g), ['2026-11-28]', '2026-11-20]', '2026-11-15]']);
  assert.match(section, /- \[2026-11-28\]\(logs\/2026\/11\/2026-11-28\.md\): summary for 2026-11-28/);
  const before = `# Title\n\nIntro\n\n${START}\nold stuff\n${END}\n\n## After\n`;
  const after = updateReadme(before, section);
  assert.ok(after.startsWith('# Title\n\nIntro\n\n'));
  assert.ok(after.endsWith('\n\n## After\n'));
  assert.doesNotMatch(after, /old stuff/);
  assert.equal(updateReadme(after, section), after, 'idempotent');
});

test('README: missing or doubled markers are refused, not guessed', () => {
  assert.throws(() => updateReadme('# no markers', 'x'), /Recent days/);
  assert.throws(() => updateReadme(`${START}${END}${START}${END}`, 'x'), /exactly one/);
  assert.throws(() => updateReadme(`${END}${START}`, 'x'), /exactly one/);
});

test('README: listLogs reads logs/YYYY/MM/YYYY-MM-DD.md and their summary lines', async (t) => {
  const dir = await tmp(t);
  await fs.mkdir(path.join(dir, 'logs', '2026', '11'), { recursive: true });
  await fs.writeFile(path.join(dir, 'logs', '2026', '11', '2026-11-27.md'), '# x\n\n**Summary:** 1 PR merged\n');
  await fs.writeFile(path.join(dir, 'logs', '2026', '11', '2026-10-01.md'), '**Summary:** wrong folder\n'); // ignored
  await fs.writeFile(path.join(dir, 'logs', '2026', '11', 'notes.md'), 'ignored');
  assert.deepEqual(await listLogs(dir), [{ date: '2026-11-27', file: 'logs/2026/11/2026-11-27.md', summary: '1 PR merged' }]);
  assert.equal(summaryOf('nothing'), '');
});

// ---------- config ----------

test('config: config.example.json is valid and matches the defaults', async () => {
  const example = JSON.parse(await fs.readFile(path.join(APP_DIR, 'config.example.json'), 'utf8'));
  const { config, errors } = validateConfig(example);
  assert.deepEqual(errors, []);
  assert.deepEqual(config, structuredClone(DEFAULT_CONFIG));
  assert.equal(DEFAULT_CONFIG.quietDays, 'skip');
  assert.equal(DEFAULT_CONFIG.localSources.garage.enabled, false);
  assert.equal(DEFAULT_CONFIG.localSources.matsumi.enabled, false);
  assert.deepEqual(DEFAULT_CONFIG.extraPublicRepos, []);
});

test('config: bad values are reported and keep their defaults', () => {
  const { config, errors } = validateConfig({
    enabled: 'yes', timeZone: 'Mars/Base', quietDays: 'sometimes', notBefore: '25:00', extraPublicRepos: ['ok/repo', 'no-slash', 5],
    logRepo: 'a/b/c', inProgressDays: 0, localSources: { garage: { enabled: true, url: 'https://evil.example/api' }, other: {} }, token: 'dropped',
  });
  assert.equal(errors.length, 9);
  assert.equal(config.enabled, true);
  assert.equal(config.timeZone, 'Europe/London');
  assert.equal(config.quietDays, 'skip');
  assert.deepEqual(config.extraPublicRepos, ['ok/repo']);
  assert.equal(config.localSources.garage.url, DEFAULT_CONFIG.localSources.garage.url);
  assert.equal('token' in config, false);
});

test('config: missing file means defaults; broken JSON is an error', async (t) => {
  const dir = await tmp(t);
  const missing = await loadConfig(path.join(dir, 'config.json'));
  assert.equal(missing.found, false);
  assert.deepEqual(missing.errors, []);
  await fs.writeFile(path.join(dir, 'config.json'), '{ nope');
  assert.deepEqual((await loadConfig(path.join(dir, 'config.json'))).errors, ['config.json is not valid JSON.']);
});

test('config: local sources must be loopback http', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:4185/api/summary'), true);
  assert.equal(isLoopbackUrl('http://localhost:4174/api/runs'), true);
  for (const bad of ['https://127.0.0.1/x', 'http://192.168.1.2/x', 'http://127.0.0.1.evil.example/x', 'http://user:pw@127.0.0.1/x', 'nope']) assert.equal(isLoopbackUrl(bad), false, bad);
});

// ---------- local sources ----------

test('GARAGE: headline on first sight, nothing when unchanged, the difference when it grows', () => {
  const s = { drafts: 5, finished: 3, bestBeat: '-0.412s', headline: '3/5 drafts run · 2 in a row' };
  const first = garageItem(s, {});
  assert.deepEqual(first.item.lines, ['3/5 drafts run · 2 in a row', 'Best beat so far: -0.412s']);
  assert.equal(first.state.garageFinished, 3);
  assert.equal(garageItem(s, first.state).item, null);
  const more = garageItem({ ...s, finished: 4, headline: '4/5 drafts run' }, first.state);
  assert.equal(more.item.lines[0], '1 draft finished since the last log (4/5 drafts run)');
  assert.equal(garageItem({ nonsense: true }, {}).item, null);
});

test('MATSUMI: only runs since the last log, and only car, class and time', () => {
  const runs = [
    { car: 'Skyline GT-R', class: 'A', time: '1:23.456', notes: 'PRIVATE NOTE', status: 'x', pi: 800, createdAt: hoursAgo(2) },
    { car: 'Old Car', class: 'B', time: '2:00.000', notes: 'old', createdAt: hoursAgo(48) },
    { car: 'Dated Car', class: 'S1', time: '1:10.000', date: '2026-11-28' },
    { car: 'Dated Old', class: 'S1', time: '1:10.000', date: '2026-11-27' },
  ];
  const item = matsumiItem({ runs }, { from: NOW - 86_400_000, to: NOW, timeZone: TZ });
  assert.deepEqual(item.lines, ['2 new runs:', 'Skyline GT-R (A) 1:23.456', 'Dated Car (S1) 1:10.000']);
  assert.doesNotMatch(JSON.stringify(item), /PRIVATE NOTE|800/);
  assert.equal(matsumiItem({ runs: [] }, { from: 0, to: NOW, timeZone: TZ }), null);
});

test('local sources: off by default (no requests), and a closed app is skipped silently', async () => {
  let calls = 0;
  const counting = async () => { calls += 1; throw new Error('ECONNREFUSED'); };
  const off = await readLocalSources(DEFAULT_CONFIG, { fetchImpl: counting, from: 0, to: NOW, timeZone: TZ });
  assert.deepEqual(off.items, []);
  assert.equal(calls, 0);
  const on = validateConfig({ localSources: { garage: { enabled: true }, matsumi: { enabled: true } } }).config;
  const down = await readLocalSources(on, { fetchImpl: counting, from: 0, to: NOW, timeZone: TZ });
  assert.deepEqual(down.items, []);
  assert.equal(calls, 2);
  // A slow app times out instead of hanging the run.
  const slow = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const t0 = Date.now();
  assert.deepEqual((await readLocalSources(on, { fetchImpl: slow, from: 0, to: NOW, timeZone: TZ, timeoutMs: 50 })).items, []);
  assert.ok(Date.now() - t0 < 2000);
});

test('local sources: a working app is read with a GET', async () => {
  const on = validateConfig({ localSources: { matsumi: { enabled: true } } }).config;
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([url, init.method]);
    return new Response(JSON.stringify([{ car: 'Supra', class: 'A', time: '1:00.000', createdAt: hoursAgo(1) }]));
  };
  const r = await readLocalSources(on, { fetchImpl, from: NOW - 86_400_000, to: NOW, timeZone: TZ });
  assert.deepEqual(seen, [['http://127.0.0.1:4174/api/runs', 'GET']]);
  assert.equal(r.items[0].source, 'MATSUMI');
});

// ---------- token ----------

function fakeExecFile(results) {
  const calls = [];
  const impl = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    const r = results[file] ?? { err: Object.assign(new Error('nf'), { code: 'ENOENT' }) };
    cb(r.err ?? null, r.stdout ?? '', r.stderr ?? '');
  };
  return { impl, calls };
}

test('token: read with execFile (no shell) from gh auth token', async () => {
  const gh = 'C:\\Program Files\\GitHub CLI\\gh.exe';
  const { impl, calls } = fakeExecFile({ [gh]: { stdout: `${TOKEN}\n` } });
  const r = await readGhToken({ execFileImpl: impl, candidates: [gh] });
  assert.equal(r.token, TOKEN);
  assert.deepEqual(calls[0].args, ['auth', 'token', '--hostname', 'github.com', '--user', 'Jessplayz2021']);
  assert.equal(calls[0].opts.shell, undefined);
});

test('token: not logged in / not installed give clear messages without echoing gh output', async () => {
  const gh = 'gh';
  const { impl } = fakeExecFile({ [gh]: { err: Object.assign(new Error('exit 1'), { code: 1 }), stdout: TOKEN, stderr: TOKEN } });
  const r = await readGhToken({ execFileImpl: impl, candidates: [gh] });
  assert.equal(r.error, 'not-logged-in');
  assert.match(r.message, /gh auth login/);
  assert.equal(r.message.includes(TOKEN), false);
  const none = await readGhToken({ execFileImpl: fakeExecFile({}).impl, candidates: ['a', 'b'] });
  assert.equal(none.error, 'not-installed');
});

test('token: redact removes the token and anything shaped like one', () => {
  assert.equal(redact(`x ${TOKEN} y`, [TOKEN]), 'x [redacted] y');
  assert.equal(redact('ghp_abcdefghijklmnopqrstuvwxyz0123'), '[redacted]');
  const lines = [];
  makeLogger(() => [TOKEN], { log: (s) => lines.push(s), warn: () => {}, error: () => {} }).info('token is', TOKEN, new Error(TOKEN));
  assert.equal(lines.join().includes(TOKEN), false);
});

// ---------- GitHub client ----------

test('MUTATION GUARD: anything that could change GitHub is refused before sending', async () => {
  const sneaky = [
    'mutation { addStar(input: {starrableId: "x"}) { clientMutationId } }',
    'MUTATION{ x }',
    'query A { viewer { login } } mutation B { x }',
    '# just a comment\nmutation { x }',
    'subscription { x }',
    'query { viewer { login } } # mutation later',
    'fragment F on User { login } query { viewer { ...F } }',
    '  \n',
  ];
  let fetched = 0;
  const gh = createGitHub({ token: TOKEN, fetchImpl: async () => { fetched += 1; return new Response('{}'); } });
  for (const q of sneaky) {
    assert.throws(() => assertReadOnlyQuery(q), /Refused/, q);
    await assert.rejects(gh.graphql(q), /Refused/);
  }
  assert.equal(fetched, 0);
});

test('MUTATION GUARD: this tool\'s own queries pass', () => {
  for (const q of [ACTIVITY_QUERY, SUMMARY_QUERY, branchQuery(1), branchQuery(20), '{ viewer { login } }']) assert.doesNotThrow(() => assertReadOnlyQuery(q));
});

test('client: REST is GET-only to api.github.com; GraphQL POSTs only to /graphql', async () => {
  const calls = [];
  const gh = createGitHub({ token: TOKEN, fetchImpl: async (url, init) => { calls.push([url, init.method]); return new Response(JSON.stringify({ data: {} })); } });
  await gh.rest('/user');
  await gh.graphql('{ viewer { login } }');
  assert.deepEqual(calls, [['https://api.github.com/user', 'GET'], ['https://api.github.com/graphql', 'POST']]);
  for (const bad of ['https://evil.example/x', '//evil.example/x', 'https://user:pw@api.github.com/x']) assert.throws(() => apiUrl(bad), /Refused/);
  await assert.rejects(gh.rest('https://evil.example/user'), /Refused/);
  assert.equal(calls.length, 2);
});

test('client: errors never contain the token or the raw network error', async () => {
  const gh = createGitHub({ token: TOKEN, fetchImpl: async () => { throw new Error(`socket hang up with ${TOKEN}`); } });
  const err = await gh.rest('/user').catch((e) => e);
  assert.match(err.message, /Couldn't reach api\.github\.com/);
  assert.equal(err.message.includes(TOKEN), false);
  assert.equal(JSON.stringify(err).includes(TOKEN), false);
  const gh401 = createGitHub({ token: TOKEN, fetchImpl: async () => new Response(JSON.stringify({ message: `bad ${TOKEN}` }), { status: 401 }) });
  const e401 = await gh401.rest('/user').catch((e) => e);
  assert.match(e401.message, /gh auth login/);
  assert.equal(e401.message.includes(TOKEN), false);
});

// ---------- collect ----------

test('branch candidates: your own non-fork repos, recent non-default branches without an open or merged PR', () => {
  const r = (extra) => ({ nameWithOwner: `${LOGIN}/a`, owner: { login: LOGIN }, isArchived: false, isFork: false, pushedAt: hoursAgo(1), defaultBranchRef: { name: 'main' }, refs: { nodes: [
    { name: 'main', target: { committedDate: hoursAgo(1) }, associatedPullRequests: { totalCount: 0 } },
    { name: 'fresh', target: { committedDate: hoursAgo(1) }, associatedPullRequests: { totalCount: 0 } },
    { name: 'old', target: { committedDate: hoursAgo(24 * 30) }, associatedPullRequests: { totalCount: 0 } },
    { name: 'has-pr', target: { committedDate: hoursAgo(1) }, associatedPullRequests: { totalCount: 1 } },
  ] }, ...extra });
  const opts = { login: LOGIN, now: NOW, days: 14 };
  assert.deepEqual(branchCandidates([r({})], opts), [{ repo: `${LOGIN}/a`, branch: 'fresh', base: 'main' }]);
  assert.deepEqual(branchCandidates([r({ isFork: true }), r({ isArchived: true }), r({ owner: { login: 'other' } })], opts), []);
});

test('branchQuery is built from indexes only; names go in variables', () => {
  const q = branchQuery(2);
  assert.match(q, /b1: repository\(owner: \$o1, name: \$n1\)/);
  assert.doesNotMatch(q, /refs\/heads/);
});

// ---------- git helpers ----------

test('git: date and identity overrides are stripped from the environment', () => {
  const env = cleanEnv({ PATH: 'x', GIT_AUTHOR_DATE: '2001-01-01', git_committer_date: '2001', GIT_AUTHOR_NAME: 'Fake', GIT_DIR: '/elsewhere' });
  assert.deepEqual(Object.keys(env).sort(), ['GCM_INTERACTIVE', 'GIT_TERMINAL_PROMPT', 'PATH']);
  assert.equal(env.GCM_INTERACTIVE, 'never', 'no credential sign-in window during a scheduled run');
});

test('git: the log repo name is read from common remote URL shapes', () => {
  assert.equal(repoFromRemoteUrl('https://github.com/sam-dev/js-spec-log.git'), 'sam-dev/js-spec-log');
  assert.equal(repoFromRemoteUrl('git@github.com:sam-dev/js-spec-log.git'), 'sam-dev/js-spec-log');
  assert.equal(repoFromRemoteUrl('https://github.com/sam-dev/js-spec-log'), 'sam-dev/js-spec-log');
  assert.equal(repoFromRemoteUrl('https://gitlab.com/a/b'), null);
  assert.equal(repoFromRemoteUrl(null), null);
});

// ---------- run log ----------

test('run log: capped at the newest entries and redacted', async (t) => {
  const file = path.join(await tmp(t), 'data', 'runs.jsonl');
  for (let i = 0; i < 12; i++) await appendRun(file, { i, note: i === 11 ? `oops ${TOKEN}` : '' }, { secrets: [TOKEN], cap: 5 });
  const runs = await readRuns(file);
  assert.deepEqual(runs.map((r) => r.i), [7, 8, 9, 10, 11]);
  assert.equal((await fs.readFile(file, 'utf8')).includes(TOKEN), false);
});

// ---------- scheduling scripts ----------

test('schedule scripts: per-user, 21:00, catch up when missed, logged-on only, no admin, Node fallback', async () => {
  const install = await fs.readFile(path.join(APP_DIR, 'install-schedule.ps1'), 'utf8');
  const uninstall = await fs.readFile(path.join(APP_DIR, 'uninstall-schedule.ps1'), 'utf8');
  const runner = await fs.readFile(path.join(APP_DIR, 'run-daily.cmd'), 'utf8');
  assert.match(install, /\$TaskName = 'JS SPEC Daily Log'/);
  assert.match(install, /\$At = '21:00'/);
  assert.match(install, /-StartWhenAvailable/);
  assert.match(install, /-LogonType Interactive/);
  assert.match(install, /-RunLevel Limited/);
  assert.doesNotMatch(install, /Highest|-Password|S4U|NT AUTHORITY|-UserIds+'?SYSTEM/i);
  assert.match(uninstall, /Unregister-ScheduledTask -TaskName \$TaskName -Confirm:\$false/);
  assert.match(runner, /%%~\$PATH:N/);
  assert.match(runner, /C:\\Program Files\\nodejs\\node\.exe/);
  assert.match(runner, /%ProgramFiles%\\nodejs\\node\.exe/);
});

test('schedule: the runner path is quoted, so a folder with spaces still works', async () => {
  const install = await fs.readFile(path.join(APP_DIR, 'install-schedule.ps1'), 'utf8');
  assert.match(install, /New-ScheduledTaskAction -Execute "`"\$Runner`"" -WorkingDirectory \$AppDir/);
});

// New-ScheduledTaskTrigger writes "...T21:00:00Z" (or "+01:00" in summer). Task Scheduler then keeps
// that UTC instant all year, so 21:00 becomes 22:00 after the clocks change. Runs the script's own
// trigger lines (nothing is registered) and checks the start time is plain local time.
test('schedule: the start time has no UTC offset, so 21:00 stays 21:00 through DST', { skip: process.platform !== 'win32' }, async () => {
  const install = await fs.readFile(path.join(APP_DIR, 'install-schedule.ps1'), 'utf8');
  const lines = install.split(/\r?\n/).filter((l) => /^\$trigger(\.StartBoundary)? = /.test(l));
  assert.ok(lines.length >= 1);
  const script = ["$At = '21:00'", ...lines, '$trigger.StartBoundary'].join('\n');
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
  assert.match(stdout.trim(), /^\d{4}-\d{2}-\d{2}T21:00:00$/);
});
