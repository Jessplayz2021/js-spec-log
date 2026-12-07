// --status: commits kept here but not pushed yet (what a failed push, exit 4, leaves behind).
// Real git in temporary folders only; the "remote" is always a bare repo in a temporary folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { runDaily, unpushedLines, EXIT } from '../lib/run.mjs';
import { createGit, isReadOnly } from '../lib/git.mjs';
import { NOW, TOKEN, quietWorld, fakeGitHub, capture, tempRepo, git, hoursAgo } from './helpers.mjs';

const DAY = 86_400_000;
const NO_TASK = async () => ({ supported: true, installed: false });

async function tempDir(t, prefix = 'js-spec-log-unpushed-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

// A bare repo in a temporary folder, added as `origin` (nothing pushed yet).
async function withRemote(t, dir, name = 'origin') {
  const bare = await tempDir(t, 'js-spec-log-remote-');
  await git(bare, 'init', '-q', '--bare', '-b', 'main');
  await git(dir, 'remote', 'add', name, bare);
  return bare;
}

const commitEmpty = (dir, message) => git(dir, 'commit', '-q', '--allow-empty', '-m', message);

// An execFile that records every git command it's asked to run.
function spyExec() {
  const calls = [];
  const impl = (file, args, opts, cb) => { calls.push(args); return execFile(file, args, opts, cb); };
  return { impl, calls };
}

async function status(dir, { now = NOW, execFileImpl, env } = {}) {
  const cap = capture();
  const result = await runDaily({
    mode: 'status', appDir: dir, now: () => now, env, execFileImpl,
    fetchImpl: fakeGitHub(quietWorld()).fetchImpl, readToken: async () => ({ token: TOKEN }), queryTaskImpl: NO_TASK, out: cap.out,
  });
  return { result, text: cap.text() };
}

async function dailyRun(dir, now) {
  const cap = capture();
  const result = await runDaily({ mode: 'run', appDir: dir, now: () => now, fetchImpl: fakeGitHub(quietWorld()).fetchImpl, readToken: async () => ({ token: TOKEN }), queryTaskImpl: NO_TASK, out: cap.out });
  return { result, text: cap.text() };
}

// ---------------------------------------------------------------- through --status

test('unpushed: after a failed push (exit 4), --status lists the commit that is still waiting, using read-only git only', async (t) => {
  const dir = await tempRepo(t, { config: { quietDays: 'log' } });
  const bare = await withRemote(t, dir);
  assert.equal((await dailyRun(dir, NOW)).result.outcome, 'logged');
  // The next day the remote can't be reached: the commit is kept, the run exits 4.
  await git(dir, 'remote', 'set-url', 'origin', path.join(os.tmpdir(), 'js-spec-log-no-such-remote-xyz'));
  const failed = await dailyRun(dir, NOW + DAY);
  assert.equal(failed.result.exitCode, EXIT.PUSH_FAILED, failed.text);
  const sha = await git(dir, 'rev-parse', '--short=7', 'HEAD');
  // Mirrors ran an hour ago, so nothing is overdue and the exit code is about this alone.
  await fs.writeFile(path.join(dir, 'data', 'mirrors.json'), JSON.stringify({ lastRun: { at: hoursAgo(1.1, NOW + DAY), finishedAt: hoursAgo(1, NOW + DAY), dir: 'D:\\m', repos: 1, ok: 1, failed: [], outcome: 'ok' } }));
  const headBefore = await git(dir, 'rev-parse', 'HEAD');
  const refsBefore = await git(dir, 'for-each-ref');
  const bareBefore = await git(bare, 'for-each-ref');

  const spy = spyExec();
  const { result, text } = await status(dir, { now: NOW + DAY, execFileImpl: spy.impl });
  assert.equal(result.exitCode, EXIT.OK, text);
  assert.match(text, /Last run: {2}.*push-failed \(exit 4\)/);
  assert.match(text, /Unpushed: {2}1 commit on main kept here but not pushed to origin\/main yet\. The next run that writes a log pushes it too, or run "git push"\./);
  assert.ok(text.includes(`           ${sha.slice(0, 7)}`), text);
  assert.match(text, /Daily log 2026-11-29: quiet day, no changes since the last log/);

  // Every git command --status ran only looked.
  const gitCalls = spy.calls.filter((a) => a[0] !== '--version');
  assert.ok(gitCalls.length > 0);
  for (const args of gitCalls) assert.ok(isReadOnly(args), `ran a non-read-only command: git ${args.join(' ')}`);
  for (const word of ['push', 'fetch', 'commit', 'add', 'reset', 'gc', 'update-ref', 'branch', 'config']) {
    assert.equal(gitCalls.some((a) => a[0] === word), false, `ran git ${word}`);
  }
  assert.equal(await git(dir, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(await git(dir, 'for-each-ref'), refsBefore);
  assert.equal(await git(bare, 'for-each-ref'), bareBefore);
});

test('unpushed: --status says so when everything is pushed, and when there is no remote', async (t) => {
  const dir = await tempRepo(t);
  assert.match((await status(dir)).text, /Unpushed: {2}no git remote, so commits stay on this PC and nothing is pushed\./);
  await withRemote(t, dir);
  assert.match((await status(dir)).text, /Unpushed: {2}can't tell: there's no origin\/main here yet/);
  await git(dir, 'push', '-q', 'origin', 'HEAD');
  assert.match((await status(dir)).text, /Unpushed: {2}nothing waiting: every commit on main is on origin\/main\./);
});

test('unpushed: a folder that is not a git repo, or a git that is missing, still gives a full --status', async (t) => {
  const dir = await tempDir(t);
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ enabled: false, mirrors: { enabled: false } }));
  // Stop git looking above the temporary folder, wherever the system keeps it.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) };
  const plain = await status(dir, { env });
  assert.match(plain.text, /Unpushed: {2}can't tell: this folder is not a git repository\./);
  assert.match(plain.text, /Today: {5}/);

  const noGit = (file, args, opts, cb) => cb(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), '', '');
  const missing = await status(dir, { execFileImpl: noGit });
  assert.match(missing.text, /Unpushed: {2}can't tell: git was not found\./);
  assert.match(missing.text, /Today: {5}/);
});

// ---------------------------------------------------------------- git.unpushed() itself

test('unpushed: counts every waiting commit but lists only the newest few', async (t) => {
  const dir = await tempRepo(t);
  await withRemote(t, dir);
  await git(dir, 'push', '-q', 'origin', 'HEAD');
  for (let i = 1; i <= 8; i++) await commitEmpty(dir, `Work ${i}`);
  const u = await createGit({ cwd: dir }).unpushed();
  assert.equal(u.status, 'ok');
  assert.equal(u.count, 8);
  assert.deepEqual(u.commits.map((c) => c.subject), ['Work 8', 'Work 7', 'Work 6', 'Work 5', 'Work 4']);
  assert.equal(u.commits[0].sha, await git(dir, 'rev-parse', `--short=${u.commits[0].sha.length}`, 'HEAD'));
  const lines = unpushedLines(u);
  assert.match(lines[0], /^Unpushed: {2}8 commits on main kept here but not pushed to origin\/main yet\. The next run that writes a log pushes them too/);
  assert.equal(lines.length, 7);
  assert.equal(lines.at(-1), '           ...and 3 more.');
  assert.equal((await createGit({ cwd: dir }).unpushed({ limit: 2 })).commits.length, 2);
});

test('unpushed: compares with what a run pushes to (origin, else the first remote), or else the upstream', async (t) => {
  // No "origin": the first remote is used, just as the run pushes to it.
  const other = await tempRepo(t);
  await withRemote(t, other, 'backup');
  await git(other, 'push', '-q', 'backup', 'HEAD');
  await commitEmpty(other, 'Not on backup yet');
  const u1 = await createGit({ cwd: other }).unpushed();
  assert.deepEqual([u1.status, u1.ref, u1.count], ['ok', 'backup/main', 1]);

  // The branch tracks a differently named remote branch: its upstream is used.
  const dir = await tempRepo(t);
  await withRemote(t, dir);
  await git(dir, 'push', '-q', '-u', 'origin', 'main:trunk');
  await commitEmpty(dir, 'Not on trunk yet');
  const u2 = await createGit({ cwd: dir }).unpushed();
  assert.deepEqual([u2.status, u2.ref, u2.count], ['ok', 'origin/trunk', 1]);
  assert.equal(u2.commits[0].subject, 'Not on trunk yet');
});

test('unpushed: detached HEAD, no commits yet, inside another repo, a missing folder: says so, never throws', async (t) => {
  const detached = await tempRepo(t);
  await withRemote(t, detached);
  await git(detached, 'push', '-q', 'origin', 'HEAD');
  await git(detached, 'checkout', '-q', '--detach');
  const d = await createGit({ cwd: detached }).unpushed();
  assert.equal(d.status, 'detached');
  assert.match(unpushedLines(d)[0], /can't tell: HEAD is detached/);

  const fresh = await tempDir(t);
  await git(fresh, 'init', '-q', '-b', 'main');
  const f = await createGit({ cwd: fresh }).unpushed();
  assert.deepEqual(f, { status: 'no-commits', branch: 'main' });
  assert.match(unpushedLines(f)[0], /nothing: main has no commits yet/);

  const parent = await tempRepo(t);
  const sub = path.join(parent, 'sub');
  await fs.mkdir(sub);
  const w = await createGit({ cwd: sub }).unpushed();
  assert.equal(w.status, 'wrong-repo');
  assert.match(unpushedLines(w)[0], /inside another git repository/);

  const gone = path.join(await tempDir(t), 'no-such-folder');
  assert.deepEqual(await createGit({ cwd: gone }).unpushed(), { status: 'no-repo' });
});

test('unpushed: commit subjects are one safe line each', async (t) => {
  const dir = await tempRepo(t);
  await withRemote(t, dir);
  await git(dir, 'push', '-q', 'origin', 'HEAD');
  await commitEmpty(dir, `Paint it \u001b[31mred\u001b[0m and ring \u0007 ${'x'.repeat(100)}`);
  const u = await createGit({ cwd: dir }).unpushed();
  const subject = u.commits[0].subject;
  assert.equal(/[\u0000-\u001f\u007f]/.test(subject), false, JSON.stringify(subject));
  assert.ok(subject.startsWith('Paint it  [31mred'), subject);
  assert.equal(subject.length, 72);
  assert.ok(subject.endsWith('…'));
});

test('unpushed: only read-only git commands pass the guard', () => {
  for (const args of [['rev-parse', 'HEAD'], ['symbolic-ref', '--quiet', 'HEAD'], ['rev-list', '--count', 'a..b'], ['log', '-1'], ['remote']]) {
    assert.equal(isReadOnly(args), true, args.join(' '));
  }
  for (const args of [['push', 'origin', 'HEAD'], ['fetch'], ['commit', '-m', 'x'], ['remote', 'add', 'x', 'y'], ['remote', 'set-url', 'origin', 'y'], ['gc'], ['update-ref', 'HEAD', 'x'], ['branch', '-u', 'x'], ['config', 'a', 'b']]) {
    assert.equal(isReadOnly(args), false, args.join(' '));
  }
});

test('unpushed: every answer becomes a plain line', () => {
  assert.deepEqual(unpushedLines({ status: 'ok', branch: 'main', ref: 'origin/main', count: 0, commits: [] }), ['Unpushed:  nothing waiting: every commit on main is on origin/main.']);
  assert.deepEqual(unpushedLines({ status: 'ok', branch: 'main', ref: 'origin/main', count: 2, commits: [{ sha: 'abc1234', subject: 'Two' }, { sha: 'def5678', subject: '' }] }), [
    'Unpushed:  2 commits on main kept here but not pushed to origin/main yet. The next run that writes a log pushes them too, or run "git push".',
    '           abc1234 Two',
    '           def5678',
  ]);
  assert.match(unpushedLines({ status: 'no-repo' })[0], /not a git repository/);
  assert.match(unpushedLines({ status: 'no-git' })[0], /git was not found/);
  assert.equal(unpushedLines({ status: 'error', message: 'something odd' })[0], 'Unpushed:  can\'t tell: something odd');
  assert.equal(unpushedLines(undefined)[0], 'Unpushed:  can\'t tell.');
});

// ---------------------------------------------------------------- review fixes

test('unpushed: the guard lets through only symbolic-ref\'s read form, and refuses any --output', () => {
  for (const args of [['symbolic-ref', '--quiet', '--short', 'HEAD'], ['symbolic-ref', '-q', 'HEAD'], ['symbolic-ref', 'HEAD']]) {
    assert.equal(isReadOnly(args), true, args.join(' '));
  }
  for (const args of [
    ['symbolic-ref', 'HEAD', 'refs/heads/x'], ['symbolic-ref', '--quiet', 'HEAD', 'refs/heads/x'], ['symbolic-ref', '-m', 'why', 'HEAD', 'refs/heads/x'],
    ['symbolic-ref', '-d', 'HEAD'], ['symbolic-ref', '--delete', 'HEAD'], ['symbolic-ref'], ['symbolic-ref', '--quiet'],
    ['log', '--output=notes.txt', '-1'], ['log', '-1', '--output', 'notes.txt'], ['rev-list', '--output=x', 'HEAD'], ['rev-parse', '--output=x'],
  ]) {
    assert.equal(isReadOnly(args), false, args.join(' '));
  }
});

test('unpushed: log.showSignature=true can\'t slip gpg lines in as commits', async (t) => {
  const dir = await tempRepo(t);
  await withRemote(t, dir);
  await git(dir, 'push', '-q', 'origin', 'HEAD');
  await git(dir, 'config', 'log.showSignature', 'true');
  await commitEmpty(dir, 'Only this one');
  // Real git, except that a log asked for signatures gets the lines gpg would add for a signed commit.
  const calls = [];
  const impl = (file, args, opts, cb) => {
    calls.push(args);
    if (args[0] !== 'log' || args.includes('--no-show-signature')) return execFile(file, args, opts, cb);
    return execFile(file, args, opts, (err, stdout, stderr) => cb(err, `gpg: Signature made Sun Dec  6 12:00:00 2026\ngpg: Good signature from "Someone"\n${stdout}`, stderr));
  };
  const u = await createGit({ cwd: dir, execFileImpl: impl }).unpushed();
  assert.equal(u.status, 'ok');
  assert.equal(u.count, 1);
  assert.deepEqual(u.commits.map((c) => c.subject), ['Only this one']);
  assert.ok(calls.find((a) => a[0] === 'log').includes('--no-show-signature'));
});

test('unpushed: bidi controls are stripped from a subject, so it reads in the order it was written', async (t) => {
  const dir = await tempRepo(t);
  await withRemote(t, dir);
  await git(dir, 'push', '-q', 'origin', 'HEAD');
  await commitEmpty(dir, 'Fix \u202egnp.exe\u202c, \u2066a\u2069 \u2067b\u2069 \u2068c\u2069 \u202ad\u202c \u202be\u202c \u202df\u202c');
  const u = await createGit({ cwd: dir }).unpushed();
  assert.equal(u.commits[0].subject, 'Fix gnp.exe, a b c d e f');
});
