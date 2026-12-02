// js-spec-idm#75: the daily log acts as one GitHub account (config "ghUser", default Jessplayz2021),
// never whichever account happens to be active in gh. The token is read with
// `gh auth token --user`, a failure stops there (no second try without --user), and a token
// GitHub says belongs to someone else stops the run before anything is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as tokenModule from '../lib/token.mjs';
import { validateConfig, DEFAULT_CONFIG } from '../lib/config.mjs';
import { runDaily, EXIT } from '../lib/run.mjs';
import { NOW, TOKEN, LOGIN, quietWorld, fakeGitHub, capture, tempRepo, git } from './helpers.mjs';

const { readGhToken } = tokenModule;
const NO_TASK = async () => ({ supported: true, installed: false });

// A stand-in for child_process.execFile: answer(file, args, opts) -> { err, stdout, stderr }.
function fakeExec(answer) {
  const calls = [];
  const impl = (file, args, opts, cb) => {
    calls.push({ file, args: [...args], opts });
    const { err = null, stdout = '', stderr = '' } = answer(file, args, opts) ?? {};
    cb(err, stdout, stderr);
  };
  return { impl, calls };
}
const exit1 = () => ({ err: Object.assign(new Error('exit status 1'), { code: 1 }), stdout: '', stderr: 'no oauth token found for github.com account Jessplayz2021' });

async function run(dir, { mode = 'run', readToken } = {}) {
  const cap = capture();
  const result = await runDaily({ mode, appDir: dir, now: () => NOW, fetchImpl: fakeGitHub(quietWorld()).fetchImpl, readToken, queryTaskImpl: NO_TASK, out: cap.out });
  return { result, text: cap.text() };
}
const files = async (dir) => (await fs.readdir(dir, { recursive: true })).filter((f) => !f.startsWith('.git')).sort();

test('ghUser: the token is read for Jessplayz2021 by default, with --user, through execFile and no shell', async () => {
  assert.equal(tokenModule.DEFAULT_GH_USER, 'Jessplayz2021');
  const { impl, calls } = fakeExec(() => ({ stdout: `${TOKEN}\n` }));
  const r = await readGhToken({ execFileImpl: impl, candidates: ['gh'] });
  assert.equal(r.token, TOKEN);
  assert.equal(r.user, 'Jessplayz2021');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['auth', 'token', '--hostname', 'github.com', '--user', 'Jessplayz2021']);
  assert.equal(calls[0].opts.shell, undefined, 'never runs through a shell');
  assert.equal(calls[0].opts.timeout, 15_000);
});

test('ghUser: a configured account is the one asked for', async () => {
  const { impl, calls } = fakeExec(() => ({ stdout: TOKEN }));
  const r = await readGhToken({ execFileImpl: impl, candidates: ['gh'], user: 'someone-else' });
  assert.equal(r.user, 'someone-else');
  assert.deepEqual(calls[0].args.slice(-2), ['--user', 'someone-else']);
});

test('ghUser: an invalid account is refused before gh is run', async () => {
  for (const user of ['', 'a b', '-x', '--hostname', 'x--y', 'bot[bot]', 'a'.repeat(40), 'x;calc', 42, null]) {
    const { impl, calls } = fakeExec(() => ({ stdout: TOKEN }));
    const r = await readGhToken({ execFileImpl: impl, candidates: ['gh'], user });
    assert.equal(r.error, 'bad-user', `refuses ${JSON.stringify(user)}`);
    assert.equal(r.token, undefined);
    assert.equal(calls.length, 0, 'gh is never run');
  }
});

test('ghUser: if gh has no token for that account, it fails closed with no second call without --user', async () => {
  const { impl, calls } = fakeExec(exit1);
  const r = await readGhToken({ execFileImpl: impl, candidates: ['gh', 'C:\\other\\gh.exe'] });
  assert.equal(r.error, 'not-logged-in');
  assert.equal(r.token, undefined);
  assert.match(r.message, /isn't signed in as Jessplayz2021/);
  assert.match(r.message, /gh auth login/);
  assert.equal(calls.length, 1, 'stops at the first gh that answered');
  assert.ok(calls.every((c) => c.args.includes('--user') && c.args[c.args.indexOf('--user') + 1] === 'Jessplayz2021'));

  const both = fakeExec((file) => (file === 'missing' ? { err: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) } : exit1()));
  const r2 = await readGhToken({ execFileImpl: both.impl, candidates: ['missing', 'gh'] });
  assert.equal(r2.error, 'not-logged-in');
  assert.equal(both.calls.length, 2);
  assert.ok(both.calls.every((c) => c.args.includes('--user')));
});

test('ghUser: config.json sets it, and an invalid value is an error that stops the run before gh is asked', async (t) => {
  assert.equal(DEFAULT_CONFIG.ghUser, 'Jessplayz2021');
  assert.equal(validateConfig({}).config.ghUser, 'Jessplayz2021');
  const ok = validateConfig({ ghUser: 'someone-else' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.config.ghUser, 'someone-else');
  for (const ghUser of ['a b', '-x', 'jsspec-agent[bot]', '', 7, null]) {
    const bad = validateConfig({ ghUser });
    assert.equal(bad.errors.length, 1, `rejects ${JSON.stringify(ghUser)}`);
    assert.match(bad.errors[0], /ghUser/);
  }

  const dir = await tempRepo(t, { config: { ghUser: 'not a login' } });
  let asked = 0;
  const { result } = await run(dir, { readToken: async () => { asked += 1; return { token: TOKEN }; } });
  assert.equal(result.exitCode, EXIT.USAGE);
  assert.equal(result.outcome, 'bad-config');
  assert.equal(asked, 0, 'no token is read');
});

test('ghUser: the run asks for the configured account', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } }); // ghUser: LOGIN, the fake world's account
  const asked = [];
  const { result } = await run(dir, { readToken: async (opts) => { asked.push(opts?.user); return { token: TOKEN }; } });
  assert.deepEqual(asked, [LOGIN]);
  assert.notEqual(result.outcome, 'no-gh');
});

test('ghUser: a token GitHub says belongs to another account stops the run and --status, with nothing written', async (t) => {
  // The fake world signs in as LOGIN; the log is pinned to Jessplayz2021.
  const dir = await tempRepo(t, { config: { ghUser: 'Jessplayz2021', quietDays: 'log' } });
  const before = await files(dir);
  const commits = Number(await git(dir, 'rev-list', '--count', 'HEAD'));
  const { result, text } = await run(dir, { readToken: async () => ({ token: TOKEN }) });
  assert.equal(result.exitCode, EXIT.NO_GH);
  assert.equal(result.outcome, 'no-gh');
  assert.match(text, /isn't Jessplayz2021's/);
  assert.ok(!text.includes(LOGIN), 'the other login is not echoed');
  assert.equal(Number(await git(dir, 'rev-list', '--count', 'HEAD')), commits, 'no commit');
  assert.deepEqual((await files(dir)).filter((f) => !f.startsWith('data')), before.filter((f) => !f.startsWith('data')), 'no log file');

  const status = await run(dir, { mode: 'status', readToken: async () => ({ token: TOKEN }) });
  assert.equal(status.result.exitCode, EXIT.NO_GH);
});
