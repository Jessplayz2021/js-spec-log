// Nightly local mirrors of the JS Spec repos (js-spec-idm#86), so a GitHub outage or an account
// problem never means losing code or history.
//
//   1. config + the pinned account: ghUser's token (gh auth token --user), checked against
//      GET /user, fail closed, exactly like the daily log
//   2. which repos: config "repos" plus, with "discover", every repo ghUser owns whose name starts
//      with "prefix" (REST, read-only), minus "exclude"
//   3. each repo, one at a time, a failure never stopping the others:
//        not there yet  -> git clone --mirror (into a temporary name, renamed when complete)
//        there          -> checked (bare, a mirror, of exactly that GitHub repo), then
//                          git remote update --prune
//      then the safety settings below, and a snapshot of every ref if anything changed
//   4. the result per repo in data/mirrors.json, shown by `node daily.mjs --status`
//
// Read-only on GitHub: a guard refuses every git command except clone --mirror, remote update,
// rev-parse, for-each-ref and config (reads, plus the few safety settings below). There is no
// push, and nothing runs in any folder that isn't a mirror this tool made.
//
// The token never touches the disk. git gets it through its environment for that one process
// only (GIT_CONFIG_COUNT: an Authorization header scoped to https://github.com/, and the
// credential helpers switched off), never on the command line, in a URL or in the mirror's config.
//
// --prune only removes refs GitHub no longer has. Old objects stay: automatic gc is off in each
// mirror (gc.auto 0, maintenance.auto false, gc.pruneExpire never), and the last `keepSnapshots`
// states of the refs are kept in <mirror>/jsspec-snapshots/, so a force-push upstream can be undone.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile as nodeExecFile } from 'node:child_process';
import { loadConfig, isRepoBaseName } from './config.mjs';
import { readGhToken, makeLogger, redact } from './token.mjs';
import { createGitHub } from './github.mjs';
import { cleanEnv, GIT_CANDIDATES, GitError } from './git.mjs';
import { readState, writeState } from './runlog.mjs';
import { formatLocal } from './time.mjs';

export const MIRROR_EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2, NO_GH: 3 });
export const SNAPSHOT_DIR = 'jsspec-snapshots';
const SNAPSHOT_FILE = /^\d{8}T\d{6}Z\.refs$/;
const MIRROR_REFSPEC = '+refs/*:refs/*';
const MINUTE = 60_000;
const LONG_TIMEOUT = 10 * MINUTE; // one clone or update
const SHORT_TIMEOUT = 30_000;

// Set in every mirror, every night: nothing is ever garbage-collected away, so a ref recorded in a
// snapshot can always be brought back. core.logAllRefUpdates keeps reflogs in the bare repo too.
export const SAFETY_SETTINGS = Object.freeze([
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['gc.pruneExpire', 'never'],
  ['gc.reflogExpire', 'never'],
  ['gc.reflogExpireUnreachable', 'never'],
  ['core.logAllRefUpdates', 'always'],
]);
const SAFETY_KEYS = new Set(SAFETY_SETTINGS.map(([k]) => k));
const READ_KEYS = new Set(['remote.origin.mirror', 'remote.origin.url', 'remote.origin.fetch', ...SAFETY_KEYS]);

export const defaultMirrorsDir = (home = os.homedir()) => path.join(home, 'Documents', 'JSspec-mirrors');
export const githubRemote = (owner, name) => `https://github.com/${owner}/${name}.git`;

// The read-only guard: every git command this tool runs passes through here first.
export function assertMirrorGitArgs(args) {
  const [sub, ...rest] = args;
  const ok = (sub === '--version' && rest.length === 0)
    || (sub === 'clone' && rest.includes('--mirror'))
    || (sub === 'remote' && (rest[0] === 'update' || rest.length === 0)) // update, or just list the remotes
    || sub === 'rev-parse'
    || sub === 'for-each-ref'
    || (sub === 'config' && ['--get', '--get-all'].includes(rest[0]) && READ_KEYS.has(rest[1]) && rest.length === 2)
    || (sub === 'config' && SAFETY_KEYS.has(rest[0]) && rest.length === 2);
  if (!ok) throw new GitError(`Refused "git ${args.slice(0, 2).join(' ')}": the mirrors only clone, update and read.`, { code: 'refused-git' });
  return args;
}

// The environment one git process gets: the usual cleaning (no faked identity, no GIT_DIR, no
// prompts), nothing inherited that could redirect or trace it, credential helpers off, and the
// token as an Authorization header for https://github.com/ only.
export function mirrorEnv(env, token) {
  const out = cleanEnv(env);
  for (const k of Object.keys(out)) {
    if (/^GIT_CONFIG/i.test(k) || /^GIT_TRACE/i.test(k) || /^(?:GIT_CURL_VERBOSE|GIT_ASKPASS|SSH_ASKPASS|GIT_SSH|GIT_SSH_COMMAND|GIT_PROXY_COMMAND|GIT_EXEC_PATH|GIT_TEMPLATE_DIR)$/i.test(k)) delete out[k];
  }
  const settings = [['credential.helper', ''], ['core.askPass', '']];
  if (token) settings.push(['http.https://github.com/.extraheader', authHeader(token)]);
  out.GIT_CONFIG_COUNT = String(settings.length);
  settings.forEach(([key, value], i) => { out[`GIT_CONFIG_KEY_${i}`] = key; out[`GIT_CONFIG_VALUE_${i}`] = value; });
  return out;
}
const basicAuth = (token) => Buffer.from(`x-access-token:${token}`).toString('base64');
const authHeader = (token) => `Authorization: Basic ${basicAuth(token)}`;
// Every form the token takes in memory, for redact().
export const tokenForms = (token) => (token ? [token, basicAuth(token)] : []);

export function createMirrorGit({ execFileImpl = nodeExecFile, candidates = GIT_CANDIDATES, env = process.env, token = null, redactText = (s) => s } = {}) {
  let gitPath = null;
  const childEnv = mirrorEnv(env, token);
  const spawnGit = (file, args, cwd, timeout) => new Promise((resolve) => {
    execFileImpl(file, args, { cwd, env: childEnv, windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout = '', stderr = '') => {
      resolve({ err, stdout: String(stdout), stderr: String(stderr) });
    });
  });

  // run(cwd, args, { gitDir, timeout, allowFail }) -> { ok, stdout, stderr }
  async function run(cwd, args, { gitDir = null, timeout = SHORT_TIMEOUT, allowFail = false } = {}) {
    assertMirrorGitArgs(args);
    if (!gitPath) {
      for (const c of candidates) {
        const probe = await spawnGit(c, ['--version'], cwd, SHORT_TIMEOUT);
        if (!probe.err) { gitPath = c; break; }
      }
      if (!gitPath) throw new GitError('git was not found. Install Git for Windows from https://git-scm.com/.', { code: 'no-git' });
    }
    const r = await spawnGit(gitPath, gitDir ? [`--git-dir=${gitDir}`, ...args] : args, cwd, timeout);
    if (r.err && !allowFail) {
      const why = r.err.killed ? 'it took too long and was stopped' : redactText(r.stderr.trim().split('\n').slice(-2).join(' ')).slice(0, 300);
      throw new GitError(`git ${args[0]} ${args[0] === 'remote' ? 'update ' : ''}failed${why ? `: ${why}` : '.'}`);
    }
    return { ok: !r.err, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
  }
  return { run };
}

const exists = (p) => fs.lstat(p).then(() => true, () => false);

// Would mirrors in `dir` end up inside another repository? -> null if not, or a reason.
// Refused: inside a .git folder or a bare repo, or inside a checkout that has a remote (one of the
// JS Spec checkouts, this app's own folder, a synced dotfiles repo...), where a "git add" could
// sweep every mirror into a commit and a push could send them anywhere. A checkout with no remote
// at all (a stray "git init" in a home folder, say) can't send them anywhere, so it's allowed.
export async function insideRepo(git, dir) {
  let probe = path.resolve(dir);
  while (!(await exists(probe))) {
    const up = path.dirname(probe);
    if (up === probe) return null;
    probe = up;
  }
  const r = await git.run(probe, ['rev-parse', '--is-inside-work-tree', '--is-inside-git-dir'], { allowFail: true });
  const [work, gitDir] = r.ok ? r.stdout.split(/\r?\n/) : [];
  if (gitDir === 'true') return `it's inside a git repository's own folder (${probe})`;
  if (work !== 'true') return null;
  const remotes = await git.run(probe, ['remote'], { allowFail: true });
  if (remotes.ok && !remotes.stdout) return null;
  const top = (await git.run(probe, ['rev-parse', '--show-toplevel'], { allowFail: true })).stdout;
  return `it's inside the git checkout at ${path.resolve(top || probe)}, which has a remote`;
}

// -> { exists: false } | { exists: true, ok: true } | { exists: true, ok: false, reason }
// Only a bare repository whose origin is a mirror of exactly `expectedUrl` is ever updated.
export async function inspectMirror(git, dir, expectedUrl) {
  let st;
  try { st = await fs.lstat(dir); } catch (err) {
    if (err.code === 'ENOENT') return { exists: false };
    throw err;
  }
  const no = (reason) => ({ exists: true, ok: false, reason });
  if (st.isSymbolicLink()) return no('is a link to somewhere else, not a mirror folder');
  if (!st.isDirectory()) return no('is a file, not a mirror folder');
  const opts = { gitDir: dir, allowFail: true };
  const cwd = path.dirname(dir);
  const bare = await git.run(cwd, ['rev-parse', '--is-bare-repository'], opts);
  if (!bare.ok) return no('is not a git repository');
  if (bare.stdout !== 'true') return no('is a git repository with a working folder (a checkout), not a bare mirror');
  const mirror = await git.run(cwd, ['config', '--get', 'remote.origin.mirror'], opts);
  if (mirror.stdout !== 'true') return no('is a bare repository but not a mirror (remote.origin.mirror isn\'t true)');
  const url = await git.run(cwd, ['config', '--get', 'remote.origin.url'], opts);
  if (url.stdout !== expectedUrl) return no('is a mirror of a different remote');
  const refspec = await git.run(cwd, ['config', '--get-all', 'remote.origin.fetch'], opts);
  if (refspec.stdout !== MIRROR_REFSPEC) return no(`is a mirror with an unexpected fetch setting (not ${MIRROR_REFSPEC})`);
  return { exists: true, ok: true };
}

const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export async function listSnapshots(dir) {
  let names = [];
  try { names = await fs.readdir(path.join(dir, SNAPSHOT_DIR)); } catch { return []; }
  return names.filter((n) => SNAPSHOT_FILE.test(n)).sort();
}

// Keeps the newest `keep` snapshot files and removes the rest. Anything else in the folder is left alone.
export async function rotateSnapshots(dir, keep) {
  const names = await listSnapshots(dir);
  const old = names.slice(0, Math.max(0, names.length - keep));
  for (const n of old) await fs.rm(path.join(dir, SNAPSHOT_DIR, n), { force: true });
  return { kept: names.slice(old.length), removed: old };
}

// Records `refs` (git for-each-ref output) unless it matches the newest snapshot. -> file name or null
export async function writeSnapshot(dir, refs, { now, keep }) {
  const names = await listSnapshots(dir);
  const text = refs.endsWith('\n') || !refs ? refs : `${refs}\n`;
  if (!text) return null;
  if (names.length) {
    const newest = await fs.readFile(path.join(dir, SNAPSHOT_DIR, names.at(-1)), 'utf8').catch(() => null);
    if (newest === text) { await rotateSnapshots(dir, keep); return null; }
  }
  await fs.mkdir(path.join(dir, SNAPSHOT_DIR), { recursive: true });
  const name = `${stamp(now)}.refs`;
  try {
    await fs.writeFile(path.join(dir, SNAPSHOT_DIR, name), text, { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    return null; // two runs in the same second: the first one's is kept
  }
  await rotateSnapshots(dir, keep);
  return name;
}

// GitHub's list of ghUser's own repos (REST, GET only), filtered by prefix.
export async function discoverRepos(gh, { owner, prefix }) {
  const all = await gh.restAll('/user/repos?affiliation=owner&per_page=100&sort=full_name', { maxPages: 10 });
  const p = prefix.toLowerCase();
  return all
    .filter((r) => String(r?.owner?.login).toLowerCase() === owner.toLowerCase() && typeof r?.name === 'string' && r.name.toLowerCase().startsWith(p))
    .map((r) => r.name);
}

// Extras + discovered, minus excluded, with no case-only duplicates (Windows folders ignore case).
export function pickRepos({ discovered = [], extra = [], exclude = [], isName }) {
  const out = new Map();
  const skip = new Set(exclude.map((n) => n.toLowerCase()));
  for (const n of [...discovered, ...extra]) {
    if (!isName(n) || skip.has(n.toLowerCase()) || out.has(n.toLowerCase())) continue;
    out.set(n.toLowerCase(), n);
  }
  return [...out.values()].sort((a, b) => a.localeCompare(b));
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function renameWithRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return await fs.rename(from, to); } catch (err) {
      // Windows: an antivirus scan can hold a just-written folder for a moment.
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await sleep(250 * (i + 1));
    }
  }
}

async function applySafety(git, dir) {
  for (const [k, v] of SAFETY_SETTINGS) await git.run(path.dirname(dir), ['config', k, v], { gitDir: dir });
}

async function refsOf(git, dir) {
  return (await git.run(path.dirname(dir), ['for-each-ref', '--format=%(objectname) %(refname)'], { gitDir: dir })).stdout;
}

// One repo. -> { result: 'cloned' | 'updated' | 'refused' | 'failed', message?, refs?, snapshot? }
export async function mirrorOne({ git, root, name, url, now, keep, timeout }) {
  const dir = path.join(root, `${name}.git`);
  const found = await inspectMirror(git, dir, url);
  if (found.exists && !found.ok) {
    return { result: 'refused', message: `${dir} ${found.reason}. Nothing was changed there. Move it away and the next run makes a fresh mirror.` };
  }
  let result;
  if (found.exists) {
    await applySafety(git, dir); // before fetching, so the fetch itself never starts a gc
    await git.run(root, ['remote', 'update', '--prune'], { gitDir: dir, timeout });
    result = 'updated';
  } else {
    // Cloned under a temporary name first, so a clone that's cut short never looks like a mirror.
    const partial = path.join(root, `.${name}.git.partial`);
    await fs.rm(partial, { recursive: true, force: true });
    try {
      await git.run(root, ['clone', '--mirror', '--quiet', '--', url, partial], { timeout });
      const check = await inspectMirror(git, partial, url);
      if (!check.ok) throw new GitError(`the new clone ${check.reason ?? 'is missing'}`);
      await applySafety(git, partial);
      await renameWithRetry(partial, dir);
    } catch (err) {
      await fs.rm(partial, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    result = 'cloned';
  }
  const refs = await refsOf(git, dir);
  const snapshot = await writeSnapshot(dir, refs, { now, keep });
  return { result, refs: refs ? refs.split('\n').length : 0, snapshot };
}

const OK_RESULTS = new Set(['cloned', 'updated']);

export async function runMirrors({
  appDir,
  dryRun = false,
  now = () => Date.now(),
  fetchImpl = globalThis.fetch,
  execFileImpl = nodeExecFile,
  readToken = readGhToken,
  out = console,
  env = process.env,
  homedir = os.homedir,
  remoteUrlFor = null,     // (owner, name) -> URL; the tests point this at local bare repos
} = {}) {
  const secrets = [];
  const log = makeLogger(() => secrets, out);
  const stateFile = path.join(appDir, 'data', 'mirrors.json');
  const startedAt = now();
  const done = (exitCode, outcome, message, extra = {}) => {
    if (message) (exitCode === MIRROR_EXIT.OK ? log.info : log.error)(message);
    return { exitCode, outcome, ...extra };
  };
  // A run that stops before mirroring anything still leaves a note for --status.
  const stopped = async (exitCode, outcome, message) => {
    if (!dryRun) {
      const state = await readState(stateFile);
      const lastRun = { at: new Date(startedAt).toISOString(), finishedAt: new Date(now()).toISOString(), outcome, message: redact(message, secrets).slice(0, 300) };
      try { await writeState(stateFile, { ...state, lastRun }); } catch { /* the console still has it */ }
    }
    return done(exitCode, outcome, message);
  };

  const { config, errors } = await loadConfig(path.join(appDir, 'config.json'));
  if (errors.length) return done(MIRROR_EXIT.USAGE, 'bad-config', `config.json has problems:\n  - ${errors.join('\n  - ')}`);
  const m = config.mirrors;
  if (!m.enabled) return done(MIRROR_EXIT.OK, 'disabled', 'Mirrors are turned off in config.json ("mirrors": { "enabled": false }), so nothing was mirrored.');
  const root = path.resolve(m.dir || defaultMirrorsDir(homedir()));
  const owner = config.ghUser;
  const urlFor = (name) => (remoteUrlFor ?? githubRemote)(owner, name);

  // The pinned account, failing closed: no token for ghUser, or a token GitHub says is someone
  // else's, and nothing is cloned or fetched.
  const t = await readToken({ execFileImpl, user: owner });
  if (t.error) return stopped(MIRROR_EXIT.NO_GH, 'no-gh', `${t.message} No repos were mirrored.`);
  secrets.push(...tokenForms(t.token));
  const git = createMirrorGit({ execFileImpl, env, token: t.token, redactText: (s) => redact(s, secrets) });
  const gh = createGitHub({ token: t.token, fetchImpl, userAgent: 'js-spec-log-mirrors' });
  let login;
  try {
    login = String((await gh.rest('/user')).data?.login ?? '');
  } catch (err) {
    return stopped(MIRROR_EXIT.FAILED, 'no-github', `Couldn't check which account the token belongs to (${err.message}), so nothing was mirrored.`);
  }
  if (login.toLowerCase() !== owner.toLowerCase()) {
    return stopped(MIRROR_EXIT.NO_GH, 'no-gh', `GitHub says the GitHub CLI's token isn't ${owner}'s, so nothing was mirrored. Run "gh auth login" as ${owner}, then try again.`);
  }

  const inRepo = await insideRepo(git, root);
  if (inRepo) return stopped(MIRROR_EXIT.USAGE, 'inside-repo', `Refusing to keep mirrors in ${root}: ${inRepo}. Pick a folder outside every checkout ("mirrors.dir" in config.json).`);

  const state = await readState(stateFile);
  const known = state.repos && typeof state.repos === 'object' ? Object.keys(state.repos) : [];
  let discovered = [];
  let discoveryError = null;
  if (m.discover) {
    try {
      discovered = await discoverRepos(gh, { owner, prefix: m.prefix });
    } catch (err) {
      // Carry on with what we know: the repos mirrored before, plus the configured ones.
      discoveryError = `Couldn't list ${owner}'s repos on GitHub (${err.message}), so only repos already mirrored or named in config.json were updated.`;
      discovered = known.filter((n) => n.toLowerCase().startsWith(m.prefix.toLowerCase()));
    }
  }
  const repos = pickRepos({ discovered, extra: m.repos, exclude: m.exclude, isName: isRepoBaseName });
  const width = Math.max(10, ...repos.map((n) => n.length));

  if (dryRun) {
    const lines = [`DRY RUN: mirrors of ${repos.length} repo(s) in ${root}. Nothing will be cloned, fetched or written.`];
    if (discoveryError) lines.push(discoveryError);
    for (const name of repos) {
      const dir = path.join(root, `${name}.git`);
      const found = await inspectMirror(git, dir, urlFor(name));
      lines.push(`  ${name.padEnd(width)}  ${!found.exists ? 'would clone' : found.ok ? 'would update' : `would refuse: ${found.reason}`}`);
    }
    log.info(lines.join('\n'));
    return done(MIRROR_EXIT.OK, 'dry-run', '', { repos, root });
  }

  await fs.mkdir(root, { recursive: true });
  const budgetEnds = startedAt + m.budgetMinutes * MINUTE;
  const results = {};
  for (const name of repos) {
    const at = now();
    if (at >= budgetEnds) {
      results[name] = { result: 'skipped', message: `Out of time (budgetMinutes is ${m.budgetMinutes}). It'll be done on the next run.` };
      continue;
    }
    try {
      const timeout = Math.max(SHORT_TIMEOUT, Math.min(LONG_TIMEOUT, budgetEnds - at));
      results[name] = await mirrorOne({ git, root, name, url: urlFor(name), now: at, keep: m.keepSnapshots, timeout });
    } catch (err) {
      results[name] = { result: 'failed', message: redact(err?.message ?? String(err), secrets).slice(0, 400) };
    }
  }

  const finishedAt = now();
  const repoState = { ...(state.repos ?? {}) };
  for (const [name, r] of Object.entries(results)) {
    const prev = repoState[name] ?? {};
    const ok = OK_RESULTS.has(r.result);
    repoState[name] = {
      lastAttempt: new Date(finishedAt).toISOString(),
      result: r.result,
      lastSuccess: ok ? new Date(finishedAt).toISOString() : prev.lastSuccess ?? null,
      ...(ok ? { refs: r.refs } : { message: r.message }),
    };
  }
  const failed = Object.entries(results).filter(([, r]) => !OK_RESULTS.has(r.result)).map(([n]) => n);
  const okCount = repos.length - failed.length;
  const outcome = failed.length || discoveryError ? 'failures' : 'ok';
  const newState = {
    lastRun: { at: new Date(startedAt).toISOString(), finishedAt: new Date(finishedAt).toISOString(), dir: root, repos: repos.length, ok: okCount, failed, discoveryError, outcome },
    repos: repoState,
  };
  try { await writeState(stateFile, JSON.parse(redact(JSON.stringify(newState), secrets))); } catch (err) { log.warn(`Couldn't save data/mirrors.json: ${err.message}`); }

  const lines = [`Mirrors (${formatLocal(finishedAt, config.timeZone)}), in ${root}:`];
  for (const name of repos) {
    const r = results[name];
    const extra = OK_RESULTS.has(r.result) ? `${r.refs} refs${r.snapshot ? ', snapshot saved' : ''}` : r.message;
    lines.push(`  ${name.padEnd(width)}  ${OK_RESULTS.has(r.result) ? r.result : r.result.toUpperCase()}  ${extra}`);
  }
  if (discoveryError) lines.push(discoveryError);
  lines.push(failed.length
    ? `${okCount} of ${repos.length} mirrors up to date. Not done: ${failed.join(', ')}.`
    : `All ${repos.length} mirrors up to date.`);
  (outcome === 'ok' ? log.info : log.error)(lines.join('\n'));
  return done(outcome === 'ok' ? MIRROR_EXIT.OK : MIRROR_EXIT.FAILED, outcome, '', { results, repos, root });
}

// For `node daily.mjs --status`: one line, plus one per repo that isn't up to date.
export async function mirrorStatusLines(appDir, timeZone) {
  const state = await readState(path.join(appDir, 'data', 'mirrors.json'));
  const last = state.lastRun;
  if (!last || typeof last !== 'object') return ['Mirrors:   none yet. "node mirror.mjs" makes them (the schedule runs it after the log).'];
  if (!['ok', 'failures'].includes(last.outcome)) {
    return [`Mirrors:   last run ${formatLocal(Date.parse(last.finishedAt ?? last.at), timeZone)} stopped before mirroring anything: ${String(last.message ?? last.outcome).split('\n')[0]}`];
  }
  const failed = Array.isArray(last.failed) ? last.failed : [];
  const lines = [`Mirrors:   last run ${formatLocal(Date.parse(last.finishedAt ?? last.at), timeZone)}: ${last.ok} of ${last.repos} up to date${failed.length ? `, not done: ${failed.join(', ')}` : ''} (${last.dir})`];
  for (const name of failed) {
    const r = state.repos?.[name] ?? {};
    lines.push(`           ${name}: ${r.result ?? 'failed'}${r.message ? `, ${String(r.message).split('\n')[0]}` : ''}${r.lastSuccess ? ` (last good ${formatLocal(Date.parse(r.lastSuccess), timeZone)})` : ' (never mirrored yet)'}`);
  }
  if (last.discoveryError) lines.push(`           ${last.discoveryError}`);
  return lines;
}
