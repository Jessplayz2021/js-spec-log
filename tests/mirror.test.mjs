// js-spec-idm#86: nightly local mirrors. Every test runs real git against LOCAL fake remotes (bare
// repos in a temporary folder, reached by file:// URLs) and a fake GitHub API. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { validateConfig, DEFAULT_CONFIG } from '../lib/config.mjs';
import {
  runMirrors, MIRROR_EXIT, SNAPSHOT_DIR, assertMirrorGitArgs, mirrorEnv, createMirrorGit, inspectMirror,
  writeSnapshot, rotateSnapshots, listSnapshots, defaultMirrorsDir, githubRemote, pickRepos, mirrorStatusLines, tokenForms,
  runStartFromEnv, mirrorDeadline, RUN_STARTED_ENV, TASK_LIMIT_MINUTES,
} from '../lib/mirror.mjs';
import { isRepoBaseName } from '../lib/config.mjs';
import { parseMirrorArgs } from '../mirror.mjs';
import { runDaily } from '../lib/run.mjs';
import { APP_DIR, TOKEN, NOW as LOG_NOW, quietWorld, fakeGitHub, capture, git, tempRepo } from './helpers.mjs';

const OWNER = 'sam-dev';
const NOW = Date.parse('2026-12-02T21:00:00Z');
const MINUTE = 60_000;
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const exists = (p) => fs.access(p).then(() => true, () => false);
const subcommand = (args) => (String(args[0]).startsWith('--git-dir=') ? args[1] : args[0]);

// A fake api.github.com: who the token belongs to, and the account's own repos.
function fakeApi({ login = OWNER, repos = [], failRepos = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET' });
    const u = new URL(url);
    if (u.origin !== 'https://api.github.com') throw new Error(`unexpected host ${u.origin}`);
    if (u.pathname === '/user') return json({ login });
    if (u.pathname === '/user/repos') {
      if (failRepos) return json({ message: 'Server Error' }, 500);
      return json(repos.map((r) => (typeof r === 'string' ? { name: r, owner: { login } } : r)));
    }
    return json({ message: 'Not Found' }, 404);
  };
  return { fetchImpl, calls };
}

// Records every git call and then really runs it (execFile, argument list, no shell).
function spyExec() {
  const calls = [];
  const impl = (file, args, opts, cb) => {
    calls.push({ file, args: [...args], opts });
    return execFile(file, args, opts, cb);
  };
  return { impl, calls };
}

// A temporary world: an app folder, fake GitHub remotes with a working copy each, and a mirrors folder.
async function world(t, names, { config = {} } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'js-spec-mirror-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const w = {
    base,
    app: path.join(base, 'app'),
    home: path.join(base, 'home'),
    remotes: path.join(base, 'remotes'),
    mirrors: path.join(base, 'mirrors'),
    work: {},
  };
  w.urlFor = (owner, name) => pathToFileURL(path.join(w.remotes, `${name}.git`)).href;
  w.mirrorOf = (name) => path.join(w.mirrors, `${name}.git`);
  w.setConfig = (extra = {}) => fs.writeFile(path.join(w.app, 'config.json'), JSON.stringify({
    ghUser: OWNER,
    ...extra,
    mirrors: { dir: w.mirrors, discover: false, repos: names, ...extra.mirrors },
  }));
  await fs.mkdir(w.app, { recursive: true });
  await fs.mkdir(w.remotes, { recursive: true });
  await w.setConfig(config);
  for (const name of names) await addRemote(w, name);
  return w;
}

async function addRemote(w, name, { branches = ['feature'], tag = 'v1' } = {}) {
  const remote = path.join(w.remotes, `${name}.git`);
  await git(w.base, 'init', '-q', '--bare', '-b', 'main', remote);
  const work = path.join(w.base, 'work', name);
  await fs.mkdir(work, { recursive: true });
  await git(work, 'init', '-q', '-b', 'main');
  await git(work, 'config', 'user.name', 'Test Person');
  await git(work, 'config', 'user.email', 'test@example.com');
  await git(work, 'config', 'commit.gpgsign', 'false');
  await git(work, 'remote', 'add', 'origin', remote);
  await commitIn(work, `${name} first`);
  await git(work, 'push', '-q', 'origin', 'main');
  for (const b of branches) await git(work, 'push', '-q', 'origin', `main:refs/heads/${b}`);
  if (tag) {
    await git(work, 'tag', tag);
    await git(work, 'push', '-q', 'origin', tag);
  }
  w.work[name] = work;
  return work;
}

let n = 0;
async function commitIn(work, message) {
  n += 1;
  await fs.writeFile(path.join(work, 'file.txt'), `${message} ${n}\n`);
  await git(work, 'add', 'file.txt');
  await git(work, 'commit', '-q', '-m', message);
  return git(work, 'rev-parse', 'HEAD');
}

// One run. Each call gets its own clock, an hour after the last, ticking a second per reading.
let hour = 0;
async function mirror(w, { readToken, api, execFileImpl, dryRun = false, now, env } = {}) {
  hour += 1;
  let clock = NOW + hour * 3_600_000;
  const cap = capture();
  const result = await runMirrors({
    appDir: w.app,
    dryRun,
    now: now ?? (() => (clock += 1000)),
    fetchImpl: (api ?? fakeApi()).fetchImpl,
    readToken: readToken ?? (async () => ({ token: TOKEN, user: OWNER })),
    execFileImpl,
    env,
    out: cap.out,
    homedir: () => w.home,
    remoteUrlFor: w.urlFor,
  });
  return { result, text: cap.text() };
}

const refsIn = (gitDir) => git(path.dirname(gitDir), `--git-dir=${gitDir}`, 'for-each-ref', '--format=%(objectname) %(refname)');
const readMirrorState = async (w) => JSON.parse(await fs.readFile(path.join(w.app, 'data', 'mirrors.json'), 'utf8'));

async function allText(dir) {
  const out = [];
  if (!(await exists(dir))) return '';
  for (const rel of await fs.readdir(dir, { recursive: true })) {
    const p = path.join(dir, rel);
    if ((await fs.stat(p)).isFile()) out.push(await fs.readFile(p, 'latin1'));
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- config

test('mirrors config: defaults, and bad values are errors', () => {
  const d = validateConfig({}).config.mirrors;
  assert.deepEqual(d, { enabled: true, dir: '', discover: true, prefix: 'js-spec-', repos: ['JSspec-portfolio', 'garden-ios-lab', 'Darlings_corner'], exclude: [], keepSnapshots: 7, budgetMinutes: 10, overdueHours: 26 });
  assert.equal(Object.isFrozen(DEFAULT_CONFIG.mirrors), true);

  const dir = path.resolve(os.tmpdir(), 'somewhere', 'mirrors');
  const ok = validateConfig({ mirrors: { dir, discover: false, repos: ['a-repo', 'b.repo'], exclude: ['x'], keepSnapshots: 3, budgetMinutes: 5, prefix: 'js-' } });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.config.mirrors.dir, dir);
  assert.deepEqual(ok.config.mirrors.repos, ['a-repo', 'b.repo']);
  assert.equal(ok.config.mirrors.enabled, true, 'keys not given keep their defaults');

  for (const bad of [
    { dir: 'relative/mirrors' }, { dir: '~/mirrors' }, { dir: path.parse(os.tmpdir()).root }, { dir: 7 },
    { repos: ['owner/name'] }, { repos: ['../up'] }, { repos: ['.hidden'] }, { repos: ['thing.git'] }, { repos: 'js-spec-hub' },
    { exclude: [''] }, { keepSnapshots: 0 }, { keepSnapshots: 2.5 }, { budgetMinutes: 0 }, { enabled: 'yes' },
    { prefix: 'js spec' }, { surprise: true },
  ]) {
    assert.equal(validateConfig({ mirrors: bad }).errors.length, 1, `rejects ${JSON.stringify(bad)}`);
  }
  assert.equal(validateConfig({ mirrors: [] }).errors.length, 1);
  for (const name of ['js-spec-hub', 'JSspec-portfolio', 'garden-ios-lab', 'Darlings_corner', 'a.b_c-d']) assert.ok(isRepoBaseName(name));
});

test('mirrors config: the default folder comes from the home folder at run time, never a fixed path', async () => {
  assert.equal(defaultMirrorsDir(path.join('/home', 'someone')), path.join('/home', 'someone', 'Documents', 'JSspec-mirrors'));
  assert.equal(defaultMirrorsDir(), path.join(os.homedir(), 'Documents', 'JSspec-mirrors'));
  assert.equal(githubRemote('Jessplayz2021', 'js-spec-hub'), 'https://github.com/Jessplayz2021/js-spec-hub.git');
  const example = JSON.parse(await fs.readFile(path.join(APP_DIR, 'config.example.json'), 'utf8'));
  assert.deepEqual(validateConfig(example).errors, []);
  assert.equal(example.mirrors.dir, '');
  assert.deepEqual(example.mirrors.repos, [...DEFAULT_CONFIG.mirrors.repos], 'the example lists the same extra repos as the defaults');
  const source = await fs.readFile(path.join(APP_DIR, 'lib', 'mirror.mjs'), 'utf8');
  assert.doesNotMatch(source, /[A-Z]:\\\\Users|\/Users\/|\/home\//, 'no personal path in the code');
});

test('mirror.mjs options', () => {
  assert.deepEqual(parseMirrorArgs([]), { dryRun: false, help: false });
  assert.equal(parseMirrorArgs(['--dry-run']).dryRun, true);
  assert.match(parseMirrorArgs(['--dry-run', '--dry-run']).error, /dry-run/);
  assert.match(parseMirrorArgs(['--force']).error, /force/);
});

test('run-daily.cmd runs mirror.mjs after the log, only as the schedule runs it (no options)', async () => {
  const cmd = await fs.readFile(path.join(APP_DIR, 'run-daily.cmd'), 'utf8');
  const lines = cmd.split(/\r?\n/);
  const daily = lines.findIndex((l) => /daily\.mjs %\*/.test(l));
  const skip = lines.findIndex((l) => /if not "%~1"=="" goto done/.test(l));
  const mirrorLine = lines.findIndex((l) => /"%NODE%" mirror\.mjs >> data\\last-output\.txt 2>&1/.test(l));
  assert.ok(daily >= 0 && skip > daily && mirrorLine > skip, 'daily.mjs, then the no-options check, then mirror.mjs');
  assert.ok(!lines[mirrorLine].includes('%*'), 'mirror.mjs is never handed the log\'s options');
  // js-spec-idm#92: the start of the whole run is handed to mirror.mjs, set before the log runs.
  const started = lines.findIndex((l) => l.includes(`set "${RUN_STARTED_ENV}=%%T"`) && /Date\.now\(\)/.test(l));
  assert.ok(started >= 0 && started < daily, `${RUN_STARTED_ENV} is set before daily.mjs runs`);
});

// ---------------------------------------------------------------- the read-only guard and the token

test('read-only guard: only clone --mirror, fetch --prune origin, rev-parse, for-each-ref and config reads/safety settings', async () => {
  for (const args of [
    ['clone', '--mirror', '--quiet', '--', 'url', 'dir'], ['fetch', '--prune', 'origin'], ['rev-parse', '--is-bare-repository'],
    ['for-each-ref', '--format=%(refname)'], ['config', '--get', 'remote.origin.url'], ['config', '--get-all', 'remote.origin.fetch'],
    ['config', '--local', '--name-only', '--get-regexp', '^(url|http|include|includeif)\\.'],
    ['config', 'gc.auto', '0'], ['--version'], ['remote'],
  ]) assert.doesNotThrow(() => assertMirrorGitArgs(args), args.join(' '));
  for (const args of [
    ['push', 'origin', 'main'], ['push', '--mirror'], ['fetch', 'origin'], ['clone', 'url', 'dir'], ['remote', 'add', 'x', 'url'],
    ['remote', 'update', '--prune'], ['remote', 'update'], ['fetch', '--prune', 'other'], ['fetch', '--all', '--prune'], ['fetch', '--prune', 'origin', 'main'],
    ['fetch', '--prune', 'https://example.com/x.git'], ['fetch', '--prune', '--', 'origin'],
    ['config', '--get-regexp', '.*'], ['config', '--local', '--name-only', '--get-regexp', '.*'], ['config', '--local', '--get-regexp', '^(url|http|include|includeif)\\.'],
    ['remote', 'set-url', 'origin', 'url'], ['remote', 'remove', 'origin'], ['config', 'remote.origin.url', 'https://x@github.com/'], ['config', '--get', 'user.password'],
    ['config', 'credential.helper', 'store'], ['gc', '--prune=now'], ['reset', '--hard'], ['update-ref', '-d', 'refs/heads/main'], ['--version', 'x'],
  ]) assert.throws(() => assertMirrorGitArgs(args), /Refused/, args.join(' '));

  let spawned = 0;
  const g = createMirrorGit({ execFileImpl: (f, a, o, cb) => { spawned += 1; cb(null, '', ''); } });
  await assert.rejects(g.run(os.tmpdir(), ['push', 'origin']), /Refused/);
  assert.equal(spawned, 0, 'a refused command never starts git');
});

test('token: only in the git process environment, as a github.com-only header, with credential helpers off', () => {
  const env = mirrorEnv({
    PATH: 'x', GIT_DIR: '/elsewhere', GIT_TRACE: '1', GIT_TRACE_CURL: '1', GIT_CURL_VERBOSE: '1', GIT_ASKPASS: 'evil',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'remote.origin.pushurl', GIT_CONFIG_VALUE_0: 'x', GIT_CONFIG_PARAMETERS: "'a.b'='c'", GIT_SSH_COMMAND: 'x',
  }, TOKEN);
  for (const k of ['GIT_DIR', 'GIT_TRACE', 'GIT_TRACE_CURL', 'GIT_CURL_VERBOSE', 'GIT_ASKPASS', 'GIT_CONFIG_PARAMETERS', 'GIT_SSH_COMMAND']) assert.equal(env[k], undefined, k);
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GCM_INTERACTIVE, 'never');
  const pairs = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
  assert.deepEqual(pairs, [
    ['credential.helper', ''],
    ['core.askPass', ''],
    ['http.https://github.com/.extraheader', `Authorization: Basic ${BASIC}`],
  ]);
  assert.equal(mirrorEnv({}, null).GIT_CONFIG_COUNT, '2', 'no token, no header');
  assert.deepEqual(tokenForms(TOKEN), [TOKEN, BASIC]);
});

test('token: never on a command line, in a mirror, in data/ or in the output', async (t) => {
  const w = await world(t, ['js-spec-alpha', 'js-spec-beta']);
  const spy = spyExec();
  const first = await mirror(w, { execFileImpl: spy.impl });
  assert.equal(first.result.exitCode, MIRROR_EXIT.OK, first.text);
  await commitIn(w.work['js-spec-alpha'], 'more');
  await git(w.work['js-spec-alpha'], 'push', '-q', 'origin', 'main');
  const second = await mirror(w, { execFileImpl: spy.impl });
  assert.equal(second.result.exitCode, MIRROR_EXIT.OK, second.text);

  assert.ok(spy.calls.length > 10);
  for (const c of spy.calls) {
    const line = [c.file, ...c.args].join(' ');
    assert.ok(!line.includes(TOKEN) && !line.includes(BASIC) && !/x-access-token/.test(line), `no token in: ${line}`);
    assert.equal(c.opts.shell, undefined, 'no shell');
    assert.equal(c.opts.env.GIT_CONFIG_VALUE_2, `Authorization: Basic ${BASIC}`);
    assert.equal(c.opts.env.GIT_CONFIG_KEY_2, 'http.https://github.com/.extraheader');
    assert.notEqual(subcommand(c.args), 'push');
  }
  const stored = `${await allText(w.mirrors)}\n${await allText(path.join(w.app, 'data'))}\n${first.text}\n${second.text}`;
  for (const secret of [TOKEN, BASIC, 'x-access-token', 'extraheader']) assert.ok(!stored.includes(secret), `"${secret}" stayed out`);
  const config = await fs.readFile(path.join(w.mirrorOf('js-spec-alpha'), 'config'), 'utf8');
  assert.match(config, /mirror = true/);
  assert.ok(!/@/.test(config.match(/url = (.*)/)[1]), 'the remote URL has no credentials');
});

test('token: a git error that quotes it is redacted in the output and in data/mirrors.json', async (t) => {
  const w = await world(t, ['js-spec-alpha']);
  const fake = (file, args, opts, cb) => {
    const sub = subcommand(args);
    if (sub === '--version') return cb(null, 'git version 2.50.0', '');
    if (sub === 'rev-parse') return cb(Object.assign(new Error('not a repo'), { code: 128 }), '', 'fatal: not a git repository');
    if (sub === 'clone') return cb(Object.assign(new Error('exit 128'), { code: 128 }), '', `fatal: unable to access 'https://x-access-token:${TOKEN}@github.com/': header ${BASIC}`);
    return cb(Object.assign(new Error('unexpected'), { code: 1 }), '', 'unexpected');
  };
  const { result, text } = await mirror(w, { execFileImpl: fake });
  assert.equal(result.exitCode, MIRROR_EXIT.FAILED);
  assert.equal(result.results['js-spec-alpha'].result, 'failed');
  const saved = await fs.readFile(path.join(w.app, 'data', 'mirrors.json'), 'utf8');
  for (const s of [TOKEN, BASIC]) {
    assert.ok(!text.includes(s), 'not in the output');
    assert.ok(!saved.includes(s), 'not in data/mirrors.json');
  }
  assert.match(text, /\[redacted\]/);
});

// ---------------------------------------------------------------- the pinned account

test('account: the token is asked for ghUser only, and no token means nothing is touched', async (t) => {
  const w = await world(t, ['js-spec-alpha']);
  const asked = [];
  const spy = spyExec();
  const api = fakeApi();
  const { result, text } = await mirror(w, { execFileImpl: spy.impl, api, readToken: async (opts) => { asked.push(opts.user); return { error: 'not-logged-in', message: `The GitHub CLI isn't signed in as ${OWNER}.` }; } });
  assert.deepEqual(asked, [OWNER]);
  assert.equal(result.exitCode, MIRROR_EXIT.NO_GH);
  assert.match(text, /isn't signed in as sam-dev/);
  assert.equal(spy.calls.length, 0, 'git never ran');
  assert.equal(api.calls.length, 0, 'GitHub never asked');
  assert.equal(await exists(w.mirrors), false, 'no mirrors folder');
  assert.match((await mirrorStatusLines(w.app, 'Europe/London'))[0], /stopped before mirroring anything/);
});

test('account: a token GitHub says is someone else\'s stops everything', async (t) => {
  const w = await world(t, ['js-spec-alpha']);
  const spy = spyExec();
  const api = fakeApi({ login: 'jsspec-agent' });
  const { result, text } = await mirror(w, { execFileImpl: spy.impl, api });
  assert.equal(result.exitCode, MIRROR_EXIT.NO_GH);
  assert.match(text, /isn't sam-dev's/);
  assert.equal(spy.calls.length, 0);
  assert.deepEqual(api.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), ['GET /user']);
  assert.equal(await exists(w.mirrors), false);

  const down = { fetchImpl: async () => { throw new Error('offline'); } };
  const r2 = await mirror(w, { execFileImpl: spy.impl, api: down });
  assert.equal(r2.result.exitCode, MIRROR_EXIT.FAILED);
  assert.equal(spy.calls.length, 0);
  assert.equal(await exists(w.mirrors), false);
});

// ---------------------------------------------------------------- set-up, update, prune, snapshots

test('first run: a bare --mirror clone of every repo, with all branches and tags, a snapshot and a report', async (t) => {
  const names = ['js-spec-alpha', 'JSspec-portfolio'];
  const w = await world(t, names);
  const spy = spyExec();
  const { result, text } = await mirror(w, { execFileImpl: spy.impl });
  assert.equal(result.exitCode, MIRROR_EXIT.OK, text);
  assert.match(text, /All 2 mirrors up to date/);
  for (const name of names) {
    const dir = w.mirrorOf(name);
    assert.equal(result.results[name].result, 'cloned');
    assert.equal(await git(w.mirrors, `--git-dir=${dir}`, 'rev-parse', '--is-bare-repository'), 'true');
    assert.equal(await git(w.mirrors, `--git-dir=${dir}`, 'config', '--get', 'remote.origin.mirror'), 'true');
    assert.equal(await git(w.mirrors, `--git-dir=${dir}`, 'config', '--get', 'gc.auto'), '0');
    assert.equal(await git(w.mirrors, `--git-dir=${dir}`, 'config', '--get', 'gc.pruneExpire'), 'never');
    const refs = await refsIn(dir);
    assert.equal(refs, await refsIn(path.join(w.remotes, `${name}.git`)), 'the same refs as the remote');
    assert.match(refs, /refs\/heads\/feature/);
    assert.match(refs, /refs\/tags\/v1/);
    const snaps = await listSnapshots(dir);
    assert.equal(snaps.length, 1);
    assert.equal(await fs.readFile(path.join(dir, SNAPSHOT_DIR, snaps[0]), 'utf8'), `${refs}\n`);
  }
  assert.deepEqual((await fs.readdir(w.mirrors)).sort(), ['JSspec-portfolio.git', 'js-spec-alpha.git'], 'no half-made clones left behind');
  const allowed = new Set(['--version', 'clone', 'fetch', 'remote', 'rev-parse', 'for-each-ref', 'config']);
  for (const c of spy.calls) assert.ok(allowed.has(subcommand(c.args)), c.args.join(' '));
  const state = await readMirrorState(w);
  assert.equal(state.lastRun.outcome, 'ok');
  assert.equal(state.lastRun.ok, 2);
  assert.equal(state.repos['js-spec-alpha'].result, 'cloned');
  assert.ok(state.repos['js-spec-alpha'].lastSuccess);
  assert.match((await mirrorStatusLines(w.app, 'Europe/London'))[0], /2 of 2 up to date/);
});

test('update: new work arrives, --prune removes a branch GitHub deleted, and a force-push stays recoverable', async (t) => {
  const w = await world(t, ['js-spec-alpha']);
  const work = w.work['js-spec-alpha'];
  await git(work, 'push', '-q', 'origin', 'main:refs/heads/gone');
  const before = await git(work, 'rev-parse', 'HEAD');
  assert.equal((await mirror(w)).result.exitCode, MIRROR_EXIT.OK);
  const dir = w.mirrorOf('js-spec-alpha');

  // Upstream: one branch deleted, main rewritten (force-push), a new branch.
  await git(work, 'push', '-q', 'origin', '--delete', 'gone');
  await git(work, 'commit', '-q', '--amend', '-m', 'rewritten history');
  const rewritten = await git(work, 'rev-parse', 'HEAD');
  await git(work, 'push', '-q', '--force', 'origin', 'main');
  await git(work, 'push', '-q', 'origin', 'main:refs/heads/new-work');

  const spy = spyExec();
  const { result, text } = await mirror(w, { execFileImpl: spy.impl });
  assert.equal(result.exitCode, MIRROR_EXIT.OK, text);
  assert.equal(result.results['js-spec-alpha'].result, 'updated');
  // js-spec-idm#92: origin only, never "remote update" (which fetches every remote).
  const fetches = spy.calls.filter((c) => ['fetch', 'remote'].includes(subcommand(c.args)) && c.args.length > 2);
  assert.deepEqual(fetches.map((c) => c.args), [[`--git-dir=${dir}`, 'fetch', '--prune', 'origin']]);
  const refs = await refsIn(dir);
  assert.equal(refs, await refsIn(path.join(w.remotes, 'js-spec-alpha.git')));
  assert.doesNotMatch(refs, /refs\/heads\/gone/, 'pruned');
  assert.match(refs, new RegExp(`${rewritten} refs/heads/main`));
  assert.match(refs, /refs\/heads\/new-work/);

  const snaps = await listSnapshots(dir);
  assert.equal(snaps.length, 2);
  const old = await fs.readFile(path.join(dir, SNAPSHOT_DIR, snaps[0]), 'utf8');
  assert.match(old, new RegExp(`${before} refs/heads/main`), 'the snapshot still has main as it was');
  assert.match(old, /refs\/heads\/gone/);
  await git(w.mirrors, `--git-dir=${dir}`, 'cat-file', '-e', `${before}^{commit}`); // throws if the old commit had gone

  // Nothing changed upstream: no new snapshot.
  assert.equal((await mirror(w)).result.results['js-spec-alpha'].result, 'updated');
  assert.equal((await listSnapshots(dir)).length, 2);
});

test('snapshots: the newest N are kept, identical states are not repeated, other files are left alone', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'js-spec-snap-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const written = [];
  for (let i = 0; i < 5; i++) written.push(await writeSnapshot(dir, `${String(i).repeat(40)} refs/heads/main`, { now: NOW + i * 86_400_000, keep: 3 }));
  assert.deepEqual(written, ['20261202T210000Z.refs', '20261203T210000Z.refs', '20261204T210000Z.refs', '20261205T210000Z.refs', '20261206T210000Z.refs']);
  assert.deepEqual(await listSnapshots(dir), written.slice(2));
  assert.equal(await writeSnapshot(dir, `${'4'.repeat(40)} refs/heads/main`, { now: NOW + 9 * 86_400_000, keep: 3 }), null, 'same as the newest');
  assert.equal(await writeSnapshot(dir, '', { now: NOW + 9 * 86_400_000, keep: 3 }), null, 'an empty repo has nothing to record');

  await fs.writeFile(path.join(dir, SNAPSHOT_DIR, 'notes.txt'), 'mine');
  const r = await rotateSnapshots(dir, 1);
  assert.deepEqual(r.removed, written.slice(2, 4));
  assert.deepEqual((await fs.readdir(path.join(dir, SNAPSHOT_DIR))).sort(), ['20261206T210000Z.refs', 'notes.txt']);
});

test('snapshots: keepSnapshots is applied to every mirror, night after night', async (t) => {
  const w = await world(t, ['js-spec-alpha'], { config: { mirrors: { keepSnapshots: 2 } } });
  for (let i = 0; i < 4; i++) {
    if (i) {
      await commitIn(w.work['js-spec-alpha'], `night ${i}`);
      await git(w.work['js-spec-alpha'], 'push', '-q', 'origin', 'main');
    }
    assert.equal((await mirror(w)).result.exitCode, MIRROR_EXIT.OK);
  }
  const snaps = await listSnapshots(w.mirrorOf('js-spec-alpha'));
  assert.equal(snaps.length, 2);
  const newest = await fs.readFile(path.join(w.mirrorOf('js-spec-alpha'), SNAPSHOT_DIR, snaps[1]), 'utf8');
  assert.equal(newest, `${await refsIn(w.mirrorOf('js-spec-alpha'))}\n`);
});

// ---------------------------------------------------------------- failures

test('failures: one repo failing doesn\'t stop the others, and is reported', async (t) => {
  const w = await world(t, ['js-spec-alpha', 'js-spec-beta']);
  await w.setConfig({ mirrors: { repos: ['js-spec-alpha', 'js-spec-missing', 'js-spec-beta'] } });
  const { result, text } = await mirror(w);
  assert.equal(result.exitCode, MIRROR_EXIT.FAILED);
  assert.equal(result.outcome, 'failures');
  assert.equal(result.results['js-spec-alpha'].result, 'cloned');
  assert.equal(result.results['js-spec-beta'].result, 'cloned');
  assert.equal(result.results['js-spec-missing'].result, 'failed');
  assert.match(result.results['js-spec-missing'].message, /git clone failed/);
  assert.match(text, /js-spec-missing\s+FAILED/);
  assert.match(text, /2 of 3 mirrors up to date\. Not done: js-spec-missing\./);
  assert.equal(await exists(w.mirrorOf('js-spec-missing')), false);
  assert.deepEqual((await fs.readdir(w.mirrors)).sort(), ['js-spec-alpha.git', 'js-spec-beta.git'], 'no partial clone left');

  const state = await readMirrorState(w);
  assert.deepEqual(state.lastRun.failed, ['js-spec-missing']);
  assert.equal(state.repos['js-spec-missing'].lastSuccess, null);
  const lines = await mirrorStatusLines(w.app, 'Europe/London');
  assert.match(lines[0], /2 of 3 up to date, not done: js-spec-missing/);
  assert.match(lines[1], /js-spec-missing: failed, git clone failed.*never mirrored yet/);

  // It comes back: the next run clones it and the report is clean again.
  await addRemote(w, 'js-spec-missing');
  const again = await mirror(w);
  assert.equal(again.result.exitCode, MIRROR_EXIT.OK, again.text);
  assert.equal((await readMirrorState(w)).repos['js-spec-missing'].result, 'cloned');
});

test('failures: the time budget stops new repos starting, and they wait for the next run', async (t) => {
  const w = await world(t, ['js-spec-alpha', 'js-spec-beta'], { config: { mirrors: { budgetMinutes: 10 } } });
  let clock = NOW;
  const { result, text } = await mirror(w, { now: () => (clock += 4 * MINUTE) });
  assert.equal(result.results['js-spec-alpha'].result, 'cloned');
  assert.equal(result.results['js-spec-beta'].result, 'skipped');
  assert.match(text, /Out of time/);
  assert.equal(result.exitCode, MIRROR_EXIT.FAILED);
});

test('time budget: counted from when run-daily.cmd started, and never past a minute before the task limit (js-spec-idm#92)', () => {
  const T = NOW;
  assert.equal(TASK_LIMIT_MINUTES, 15);
  // Without run-daily.cmd's start time: as before, the budget counts from mirror.mjs's own start.
  assert.equal(mirrorDeadline({ startedAt: T, budgetMinutes: 10 }), T + 10 * MINUTE);
  assert.equal(mirrorDeadline({ startedAt: T, budgetMinutes: 30 }), T + 30 * MINUTE, 'run by hand there is no task limit');
  // With it: from the run's start, so a slow log leaves the mirrors less time...
  assert.equal(mirrorDeadline({ startedAt: T, runStartedAt: T - 4 * MINUTE, budgetMinutes: 10 }), T + 6 * MINUTE);
  // ...and never later than 14 minutes after it, whatever budgetMinutes says.
  assert.equal(mirrorDeadline({ startedAt: T, runStartedAt: T - 2 * MINUTE, budgetMinutes: 30 }), T + 12 * MINUTE);
  assert.equal(mirrorDeadline({ startedAt: T, runStartedAt: T, budgetMinutes: 600 }), T + (TASK_LIMIT_MINUTES - 1) * MINUTE);

  assert.equal(runStartFromEnv({ [RUN_STARTED_ENV]: String(T - 3 * MINUTE) }, T), T - 3 * MINUTE);
  assert.equal(runStartFromEnv({ [RUN_STARTED_ENV]: ` ${T - 3 * MINUTE}\r` }, T), T - 3 * MINUTE, 'stray spaces from cmd are fine');
  for (const bad of [undefined, '', 'soon', '12.5', '-5', String(T + 5 * MINUTE), String(T - 25 * 60 * MINUTE), '1e12']) {
    assert.equal(runStartFromEnv({ [RUN_STARTED_ENV]: bad }, T), null, String(bad));
  }
  assert.equal(runStartFromEnv(undefined, T), null);
});

test('time budget: run-daily.cmd\'s start time limits each clone and fetch, and a repo isn\'t started with under 30 s left', async (t) => {
  const T = NOW + 500 * 3_600_000;
  const w = await world(t, ['js-spec-alpha']);
  const runWith = async (runStarted, budgetMinutes) => {
    await w.setConfig({ mirrors: { budgetMinutes } });
    const spy = spyExec();
    const env = { ...process.env, [RUN_STARTED_ENV]: runStarted === null ? '' : String(runStarted) };
    const r = await mirror(w, { execFileImpl: spy.impl, now: () => T, env });
    const timeouts = spy.calls.filter((c) => ['clone', 'fetch'].includes(subcommand(c.args))).map((c) => c.opts.timeout);
    return { ...r, timeouts };
  };

  // The log took 9 of the 10 minutes: the clone gets the one minute left, not ten.
  const a = await runWith(T - 9 * MINUTE, 10);
  assert.equal(a.result.results['js-spec-alpha'].result, 'cloned', a.text);
  assert.deepEqual(a.timeouts, [MINUTE]);

  // A big budget can't push a fetch past a minute before the 15-minute task limit.
  const b = await runWith(T - 7 * MINUTE, 60);
  assert.equal(b.result.results['js-spec-alpha'].result, 'updated', b.text);
  assert.deepEqual(b.timeouts, [7 * MINUTE]);

  // 20 s left: not started at all (it used to get a 30 s minimum and overrun the budget).
  const c = await runWith(T - 10 * MINUTE + 20_000, 10);
  assert.equal(c.result.results['js-spec-alpha'].result, 'skipped');
  assert.match(c.text, /Out of time \(budgetMinutes is 10, counted from when the nightly run started\)/);
  assert.deepEqual(c.timeouts, []);
  assert.equal(c.result.exitCode, MIRROR_EXIT.FAILED);

  // Not set (run by hand) or nonsense: the budget counts from mirror.mjs's own start, as before.
  for (const runStarted of [null, T + 60 * MINUTE]) {
    const d = await runWith(runStarted, 10);
    assert.equal(d.result.results['js-spec-alpha'].result, 'updated', d.text);
    assert.deepEqual(d.timeouts, [10 * MINUTE]);
  }
});

test('missing git: a short setup-problem message and exit code 2, no stack trace (js-spec-idm#92)', async (t) => {
  const w = await world(t, ['js-spec-alpha']);
  const tried = [];
  const noGit = (file, args, opts, cb) => {
    tried.push(file);
    cb(Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' }), '', '');
  };
  for (const dryRun of [false, true]) {
    const { result, text } = await mirror(w, { execFileImpl: noGit, dryRun });
    assert.equal(result.exitCode, MIRROR_EXIT.USAGE, text);
    assert.equal(result.outcome, 'no-git');
    assert.match(text, /git was not found\. Install Git for Windows/);
    assert.match(text, /No repos were mirrored/);
    assert.doesNotMatch(text, /GitError|\n\s+at |ENOENT/, 'no stack trace');
    assert.equal(text.trim().split('\n').length, 1, 'one short line');
  }
  assert.ok(tried.length >= 2, 'every place git might be was tried');
  assert.equal(await exists(w.mirrors), false, 'nothing was made');
  assert.match((await mirrorStatusLines(w.app, 'Europe/London'))[0], /stopped before mirroring anything: git was not found/);
});

// ---------------------------------------------------------------- refusing anything that isn't a mirror

test('refuses to touch a folder that isn\'t its own bare mirror', async (t) => {
  const names = ['js-spec-alpha', 'js-spec-beta', 'js-spec-gamma', 'js-spec-delta', 'js-spec-ok'];
  const w = await world(t, names);
  await fs.mkdir(w.mirrors, { recursive: true });

  // A working checkout where a mirror would go (like the live ones in Documents\JSspec).
  const checkout = w.mirrorOf('js-spec-alpha');
  await git(w.base, 'clone', '-q', w.urlFor(OWNER, 'js-spec-alpha'), checkout);
  await fs.writeFile(path.join(checkout, 'local-work.txt'), 'uncommitted');
  const checkoutRefs = await git(checkout, 'for-each-ref');
  // A bare repo that isn't a mirror.
  await git(w.base, 'init', '-q', '--bare', w.mirrorOf('js-spec-beta'));
  // A real mirror, but of a different repo.
  await git(w.base, 'clone', '-q', '--mirror', w.urlFor(OWNER, 'js-spec-alpha'), w.mirrorOf('js-spec-gamma'));
  const gammaRefs = await refsIn(w.mirrorOf('js-spec-gamma'));
  // A plain folder.
  await fs.mkdir(w.mirrorOf('js-spec-delta'));
  await fs.writeFile(path.join(w.mirrorOf('js-spec-delta'), 'keep.txt'), 'mine');

  const spy = spyExec();
  const { result, text } = await mirror(w, { execFileImpl: spy.impl });
  assert.equal(result.exitCode, MIRROR_EXIT.FAILED);
  assert.equal(result.results['js-spec-ok'].result, 'cloned', 'the good one still runs');
  const reasons = {
    'js-spec-alpha': /not a git repository|working folder/,
    'js-spec-beta': /not a mirror/,
    'js-spec-gamma': /different remote/,
    'js-spec-delta': /not a git repository/,
  };
  for (const [name, re] of Object.entries(reasons)) {
    assert.equal(result.results[name].result, 'refused', name);
    assert.match(result.results[name].message, re, name);
    assert.match(result.results[name].message, /Nothing was changed there/);
  }
  assert.match(text, /js-spec-alpha\s+REFUSED/);

  // Nothing ran in any of them except the read-only checks.
  for (const name of Object.keys(reasons)) {
    const dir = w.mirrorOf(name);
    const there = spy.calls.filter((c) => c.args[0] === `--git-dir=${dir}`).map((c) => subcommand(c.args));
    assert.ok(there.every((s) => s === 'rev-parse' || s === 'config'), `${name}: ${there.join(', ')}`);
    assert.ok(!spy.calls.some((c) => c.args.includes(dir) && subcommand(c.args) === 'clone'), `${name}: never cloned over`);
    assert.equal(await exists(path.join(dir, SNAPSHOT_DIR)), false);
  }
  for (const c of spy.calls.filter((x) => subcommand(x.args) === 'config' && !x.args[2].startsWith('--'))) {
    assert.ok([`--git-dir=${w.mirrorOf('js-spec-ok')}`, `--git-dir=${path.join(w.mirrors, '.js-spec-ok.git.partial')}`].includes(c.args[0]), `safety settings only go into its own mirrors: ${c.args[0]}`);
  }
  assert.equal(await git(checkout, 'for-each-ref'), checkoutRefs);
  assert.equal(await fs.readFile(path.join(checkout, 'local-work.txt'), 'utf8'), 'uncommitted');
  assert.equal(await git(checkout, 'config', '--get', 'remote.origin.mirror').catch(() => ''), '');
  assert.equal(await refsIn(w.mirrorOf('js-spec-gamma')), gammaRefs);
  assert.deepEqual(await fs.readdir(w.mirrorOf('js-spec-delta')), ['keep.txt']);
});

test('refuses a checkout\'s .git folder and a mirror with a changed fetch setting', async (t) => {
  const w = await world(t, ['js-spec-alpha']);
  const g = createMirrorGit();
  const url = w.urlFor(OWNER, 'js-spec-alpha');
  const dotGit = path.join(w.work['js-spec-alpha'], '.git');
  assert.match((await inspectMirror(g, dotGit, url)).reason, /working folder/);
  assert.equal((await inspectMirror(g, w.work['js-spec-alpha'], url)).ok, false);

  const odd = path.join(w.base, 'odd.git');
  await git(w.base, 'clone', '-q', '--mirror', url, odd);
  assert.equal((await inspectMirror(g, odd, url)).ok, true);
  await git(w.base, `--git-dir=${odd}`, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*');
  assert.match((await inspectMirror(g, odd, url)).reason, /fetch setting/);
  assert.deepEqual(await inspectMirror(g, path.join(w.base, 'nothing.git'), url), { exists: false });
  const file = path.join(w.base, 'file.git');
  await fs.writeFile(file, 'x');
  assert.match((await inspectMirror(g, file, url)).reason, /is a file/);
});

test('refuses a mirrors folder inside a checkout with a remote, or inside a .git folder, before cloning anything', async (t) => {
  const w = await world(t, ['js-spec-alpha']);
  const checkout = path.join(w.base, 'a-checkout');
  await fs.mkdir(checkout);
  await git(checkout, 'init', '-q', '-b', 'main');
  await git(checkout, 'remote', 'add', 'origin', 'https://github.com/someone/somewhere.git');
  for (const [dir, re] of [
    [path.join(checkout, 'mirrors-here', 'deeper'), /inside the git checkout at .*a-checkout, which has a remote/],
    [path.join(checkout, '.git', 'mirrors-here'), /inside a git repository's own folder/],
    [path.join(w.remotes, 'js-spec-alpha.git', 'mirrors-here'), /inside a git repository's own folder/],
  ]) {
    await w.setConfig({ mirrors: { dir } });
    const spy = spyExec();
    const { result, text } = await mirror(w, { execFileImpl: spy.impl });
    assert.equal(result.exitCode, MIRROR_EXIT.USAGE, dir);
    assert.equal(result.outcome, 'inside-repo');
    assert.match(text, re);
    assert.equal(await exists(dir), false);
    assert.ok(!spy.calls.some((c) => ['clone', 'for-each-ref'].includes(subcommand(c.args))));
  }

  // A checkout with no remote (a stray "git init" in a home folder) can't send the mirrors
  // anywhere, so it's allowed, and the checkout itself isn't touched.
  await git(checkout, 'remote', 'remove', 'origin');
  await w.setConfig({ mirrors: { dir: path.join(checkout, 'mirrors-here') } });
  const ok = await mirror(w);
  assert.equal(ok.result.exitCode, MIRROR_EXIT.OK, ok.text);
  assert.equal(await git(checkout, 'remote'), '');
  assert.equal(await git(checkout, 'rev-list', '--all'), '');
});

test('refuses a mirror with other remotes, or local url/http/include settings, and fetches nothing there (js-spec-idm#92)', async (t) => {
  const names = ['js-spec-extra', 'js-spec-insteadof', 'js-spec-proxy', 'js-spec-include', 'js-spec-ok'];
  const w = await world(t, names);
  assert.equal((await mirror(w)).result.exitCode, MIRROR_EXIT.OK);
  const elsewhere = pathToFileURL(path.join(w.remotes, 'js-spec-ok.git')).href;
  const setIn = (name, ...args) => git(w.mirrors, `--git-dir=${w.mirrorOf(name)}`, ...args);
  await setIn('js-spec-extra', 'remote', 'add', 'upstream', elsewhere);
  await setIn('js-spec-insteadof', 'config', `url.${elsewhere}.insteadOf`, w.urlFor(OWNER, 'js-spec-insteadof'));
  await setIn('js-spec-proxy', 'config', 'http.proxy', 'http://127.0.0.1:9');
  const extraConfig = path.join(w.base, 'extra.gitconfig');
  await fs.writeFile(extraConfig, '[http]\n\tsslVerify = false\n');
  await setIn('js-spec-include', 'config', 'include.path', extraConfig);

  // New work upstream everywhere, so a fetch would show.
  const before = {};
  for (const name of names) {
    await commitIn(w.work[name], 'more');
    await git(w.work[name], 'push', '-q', 'origin', 'main');
    before[name] = await refsIn(w.mirrorOf(name));
  }
  const spy = spyExec();
  const { result, text } = await mirror(w, { execFileImpl: spy.impl });
  assert.equal(result.exitCode, MIRROR_EXIT.FAILED);
  assert.equal(result.results['js-spec-ok'].result, 'updated', 'a clean mirror still updates');
  const reasons = {
    'js-spec-extra': /other remotes besides origin \(upstream\)/,
    'js-spec-insteadof': /url, http or include settings \(url\..*\.insteadof\)/,
    'js-spec-proxy': /url, http or include settings \(http\.proxy\)/,
    'js-spec-include': /url, http or include settings \(include\.path\)/,
  };
  for (const [name, re] of Object.entries(reasons)) {
    const flag = `--git-dir=${w.mirrorOf(name)}`;
    assert.equal(result.results[name].result, 'refused', name);
    assert.match(result.results[name].message, re, name);
    assert.match(text, new RegExp(`${name}\\s+REFUSED`));
    const there = spy.calls.filter((c) => c.args[0] === flag);
    assert.ok(there.every((c) => ['rev-parse', 'config', 'remote'].includes(subcommand(c.args))), `${name}: only read: ${there.map((c) => subcommand(c.args)).join(', ')}`);
    assert.ok(there.filter((c) => subcommand(c.args) === 'config').every((c) => c.args[2].startsWith('--')), `${name}: no settings written`);
    assert.equal(await refsIn(w.mirrorOf(name)), before[name], `${name}: nothing fetched`);
  }
  assert.notEqual(await refsIn(w.mirrorOf('js-spec-ok')), before['js-spec-ok']);
});

// ---------------------------------------------------------------- which repos

test('repos: discovery lists ghUser\'s own repos with the prefix, plus the extras, minus exclude', async (t) => {
  const w = await world(t, ['js-spec-alpha', 'js-spec-beta', 'JSspec-portfolio']);
  await w.setConfig({ mirrors: { discover: true, repos: ['JSspec-portfolio'], exclude: ['js-spec-beta'] } });
  const api = fakeApi({ repos: ['js-spec-alpha', 'js-spec-beta', 'other-project', { name: 'js-spec-theirs', owner: { login: 'someone-else' } }, { name: '../js-spec-x', owner: { login: OWNER } }] });
  const { result, text } = await mirror(w, { api });
  assert.equal(result.exitCode, MIRROR_EXIT.OK, text);
  assert.deepEqual(result.repos, ['js-spec-alpha', 'JSspec-portfolio']);
  assert.deepEqual(api.calls.map((c) => c.method), ['GET', 'GET']);
  assert.deepEqual(api.calls.map((c) => new URL(c.url).pathname), ['/user', '/user/repos']);
  assert.equal(new URL(api.calls[1].url).searchParams.get('affiliation'), 'owner');

  assert.deepEqual(pickRepos({ discovered: ['b', 'A'], extra: ['a', 'c'], exclude: ['C'], isName: isRepoBaseName }), ['A', 'b']);
});

test('repos: if GitHub can\'t list them, the ones already mirrored are still updated, and it says so', async (t) => {
  const w = await world(t, ['js-spec-alpha', 'garden-ios-lab']);
  await w.setConfig({ mirrors: { discover: true, repos: ['garden-ios-lab'] } });
  assert.equal((await mirror(w, { api: fakeApi({ repos: ['js-spec-alpha'] }) })).result.exitCode, MIRROR_EXIT.OK);
  const { result, text } = await mirror(w, { api: fakeApi({ failRepos: true }) });
  assert.deepEqual(result.repos, ['garden-ios-lab', 'js-spec-alpha']);
  assert.equal(result.results['js-spec-alpha'].result, 'updated');
  assert.equal(result.exitCode, MIRROR_EXIT.FAILED);
  assert.match(text, /Couldn't list sam-dev's repos/);
  assert.match((await mirrorStatusLines(w.app, 'Europe/London')).join('\n'), /Couldn't list/);
});

// ---------------------------------------------------------------- dry run, off switch, --status

test('--dry-run says what it would do and writes nothing', async (t) => {
  const w = await world(t, ['js-spec-alpha', 'js-spec-beta']);
  const spy = spyExec();
  const dry = await mirror(w, { dryRun: true, execFileImpl: spy.impl });
  assert.equal(dry.result.exitCode, MIRROR_EXIT.OK);
  assert.match(dry.text, /js-spec-alpha\s+would clone/);
  assert.equal(await exists(w.mirrors), false);
  assert.equal(await exists(path.join(w.app, 'data')), false);
  assert.ok(!spy.calls.some((c) => ['clone', 'for-each-ref'].includes(subcommand(c.args)) || c.args.includes('update') || (subcommand(c.args) === 'config' && !c.args[2].startsWith('--'))));

  await mirror(w);
  await git(w.base, 'init', '-q', '--bare', path.join(w.base, 'x'));
  await fs.rm(w.mirrorOf('js-spec-beta'), { recursive: true });
  await fs.mkdir(w.mirrorOf('js-spec-beta'));
  const before = await fs.readFile(path.join(w.app, 'data', 'mirrors.json'), 'utf8');
  const again = await mirror(w, { dryRun: true });
  assert.match(again.text, /js-spec-alpha\s+would update/);
  assert.match(again.text, /js-spec-beta\s+would refuse: is not a git repository/);
  assert.equal(await fs.readFile(path.join(w.app, 'data', 'mirrors.json'), 'utf8'), before);
});

test('"mirrors": { "enabled": false } turns them off', async (t) => {
  const w = await world(t, ['js-spec-alpha'], { config: { mirrors: { enabled: false } } });
  let asked = 0;
  const { result } = await mirror(w, { readToken: async () => { asked += 1; return { token: TOKEN }; } });
  assert.equal(result.outcome, 'disabled');
  assert.equal(result.exitCode, MIRROR_EXIT.OK);
  assert.equal(asked, 0);
  assert.equal(await exists(w.mirrors), false);
});

test('daily.mjs --status shows the last mirror run', async (t) => {
  const dir = await tempRepo(t);
  await fs.mkdir(path.join(dir, 'data'));
  await fs.writeFile(path.join(dir, 'data', 'mirrors.json'), JSON.stringify({
    lastRun: { at: '2026-11-28T20:59:00Z', finishedAt: '2026-11-28T21:00:00Z', dir: 'D:\\m', repos: 3, ok: 2, failed: ['js-spec-x'], outcome: 'failures' },
    repos: { 'js-spec-x': { result: 'refused', message: 'D:\\m\\js-spec-x.git is not a git repository.', lastSuccess: '2026-11-27T21:00:00Z' } },
  }));
  const cap = capture();
  await runDaily({ mode: 'status', appDir: dir, now: () => LOG_NOW, fetchImpl: fakeGitHub(quietWorld()).fetchImpl, readToken: async () => ({ token: TOKEN }), queryTaskImpl: async () => ({ supported: true, installed: false }), out: cap.out });
  assert.match(cap.text(), /Mirrors: {3}last run Sat, 28 Nov 2026, 21:00.*2 of 3 up to date, not done: js-spec-x/);
  assert.match(cap.text(), /js-spec-x: refused, .*is not a git repository.*last good/);
});
