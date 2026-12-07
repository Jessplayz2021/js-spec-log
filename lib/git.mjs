// The git steps, run with execFile (no shell) inside this app's own folder only.
//
//   - refuses to work unless the folder is the top of its own git repository
//   - stages and commits only the files it names (`git commit -- <files>` ignores anything else
//     that happens to be staged)
//   - commits with the repo's configured identity and the real current time: it strips
//     GIT_AUTHOR_DATE / GIT_COMMITTER_DATE and identity overrides from the environment
//   - the message is exactly what it's given: no trailers, no attribution
//   - refuses to touch a file you have uncommitted changes in (they'd be swept into the log commit)
//   - pushes only when a remote exists, never with --force; a failed push leaves the commit in place
//   - never amends, rebases, resets or otherwise rewrites history (after a failed commit it only
//     unstages its own two files again)
//   - for --status, lists the commits not pushed yet using read-only commands only (`unpushed()`)

import { execFile as nodeExecFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

export const GIT_CANDIDATES = ['git', 'C:\\Program Files\\Git\\cmd\\git.exe'];

// Environment variables that could fake a date or identity. Removed before every git call.
export const STRIPPED_ENV = ['GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'];

export class GitError extends Error {
  constructor(message, { code = 'git' } = {}) {
    super(message);
    this.name = 'GitError';
    this.code = code;
  }
}

export function cleanEnv(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (STRIPPED_ENV.includes(k.toUpperCase())) delete out[k];
  out.GIT_TERMINAL_PROMPT = '0'; // a scheduled run must never sit waiting for a password prompt
  out.GCM_INTERACTIVE = 'never'; // ...nor for Git Credential Manager's sign-in window
  return out;
}

const samePath = (a, b) => {
  const norm = (p) => {
    let r = path.resolve(p);
    try { r = fs.realpathSync.native(r); } catch { /* keep resolved */ }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
};

// The remote a run pushes to: "origin" if there is one, otherwise the first remote, or null.
export const pushRemote = (remotes) => (remotes.includes('origin') ? 'origin' : remotes[0] ?? null);

// The only git commands `unpushed()` may run: none of them changes the repository.
const READ_ONLY = new Set(['rev-parse', 'symbolic-ref', 'rev-list', 'log']);
const SYMBOLIC_REF_READ = new Set(['-q', '--quiet', '--short']);
export const isReadOnly = (args) => {
  if (args.some((a) => String(a).startsWith('--output'))) return false; // `log --output=<file>` writes a file
  if (args[0] === 'symbolic-ref') { // only the read form `symbolic-ref [-q] [--short] <name>` (two names, or -d, would write)
    const names = args.slice(1).filter((a) => !SYMBOLIC_REF_READ.has(a));
    return names.length === 1 && !names[0].startsWith('-');
  }
  return READ_ONLY.has(args[0]) || (args.length === 1 && args[0] === 'remote');
};

// Text made safe for one console line: no control characters or bidi controls, at most `max` characters.
const oneLine = (s, max = 72) => {
  const clean = String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

export function createGit({ cwd, execFileImpl = nodeExecFile, candidates = GIT_CANDIDATES, env = process.env, redactText = (s) => s }) {
  let gitPath = null;

  function exec(file, args) {
    return new Promise((resolve) => {
      execFileImpl(file, args, { cwd, env: cleanEnv(env), windowsHide: true, encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024 }, (err, stdout = '', stderr = '') => {
        resolve({ err, stdout: String(stdout), stderr: String(stderr) });
      });
    });
  }

  async function run(args, { allowFail = false } = {}) {
    if (!gitPath) {
      for (const c of candidates) {
        const probe = await exec(c, ['--version']);
        if (!probe.err) { gitPath = c; break; }
      }
      if (!gitPath) throw new GitError('git was not found. Install Git for Windows from https://git-scm.com/.', { code: 'no-git' });
    }
    const r = await exec(gitPath, args);
    if (r.err && !allowFail) {
      const detail = redactText(r.stderr.trim().split('\n').slice(-3).join(' ')).slice(0, 400);
      throw new GitError(`git ${args[0]} failed${detail ? `: ${detail}` : '.'}`);
    }
    return { ok: !r.err, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
  }

  return {
    run,

    // Throws unless `cwd` is the top level of a git repository (so we never touch a parent repo).
    async assertOwnRepo() {
      const r = await run(['rev-parse', '--show-toplevel'], { allowFail: true });
      if (!r.ok || !r.stdout) throw new GitError(`${cwd} is not a git repository. Run "git init -b main" there first.`, { code: 'not-a-repo' });
      if (!samePath(r.stdout, cwd)) throw new GitError(`Refusing to commit: ${cwd} is inside another repository (${r.stdout}), not its own.`, { code: 'wrong-repo' });
      const head = await run(['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
      if (!head.ok) throw new GitError('Refusing to commit on a detached HEAD. Check out a branch (e.g. "git switch main").', { code: 'detached' });
      return head.stdout;
    },

    async identity() {
      const name = (await run(['config', 'user.name'], { allowFail: true })).stdout;
      const email = (await run(['config', 'user.email'], { allowFail: true })).stdout;
      if (!name || !email) throw new GitError('git has no user.name / user.email set. Run: git config user.name "Your Name" and git config user.email you@example.com', { code: 'no-identity' });
      return { name, email };
    },

    // When the last daily-log commit was made (ISO), or null.
    async lastLogCommitTime() {
      const r = await run(['log', '-1', '--format=%cI', '--extended-regexp', '--grep=^Daily log [0-9]{4}-[0-9]{2}-[0-9]{2}: ', '--', 'logs'], { allowFail: true });
      return r.ok && r.stdout ? r.stdout : null;
    },

    async remotes() {
      const r = await run(['remote'], { allowFail: true });
      return r.ok ? r.stdout.split(/\s+/).filter(Boolean) : [];
    },

    async remoteUrl(name) {
      const r = await run(['remote', 'get-url', name], { allowFail: true });
      return r.ok ? r.stdout : null;
    },

    // Throws unless `files` match HEAD exactly: no staged, unstaged or untracked changes. The log
    // commit takes the whole working-tree file, so your own edits would otherwise go in with it.
    async assertClean(files) {
      const r = await run(['status', '--porcelain', '--untracked-files=all', '--', ...files]);
      if (r.stdout) {
        const names = [...new Set(r.stdout.split('\n').map((l) => l.trim().replace(/^\S+\s+/, '')).filter(Boolean))].join(', ');
        throw new GitError(`${names} has uncommitted changes. Commit or stash them first, so they aren't swept into the daily log commit.`, { code: 'dirty' });
      }
    },

    // Undo `git add` for these files after a failed commit (the index only; history is untouched).
    async unstage(files) {
      for (const f of files) await run(['restore', '--staged', '--', f], { allowFail: true });
    },

    // Stage and commit exactly `files` with exactly `message`. -> { sha, author, authorDate, body }
    async commitFiles(files, message) {
      if (!files.length) throw new GitError('Nothing to commit.');
      if (/[\r\n]/.test(message)) throw new GitError('The commit message must be one line.');
      await run(['add', '--', ...files]);
      await run(['commit', '--quiet', '-m', message, '--', ...files]);
      const info = await run(['log', '-1', '--format=%H%n%an <%ae>%n%aI%n%B']);
      const [sha, author, authorDate, ...body] = info.stdout.split('\n');
      return { sha, author, authorDate, body: body.join('\n').trim() };
    },

    // Push the current branch to `remote`. Never forced. -> { ok, detail }
    async push(remote) {
      const r = await run(['push', remote, 'HEAD'], { allowFail: true });
      return { ok: r.ok, detail: r.ok ? '' : redactText(r.stderr.split('\n').slice(-2).join(' ')).slice(0, 300) };
    },

    // For --status: commits on the current branch that are kept here but not pushed yet (what a
    // push that failed, exit 4, leaves behind). Only looks: every command passes isReadOnly, and it
    // never throws. It compares HEAD with <remote>/<branch>, which is what `push()` updates, or
    // else with the branch's upstream. -> { status, branch?, remote?, ref?, count?, commits?, message? }
    //   status: 'ok' | 'no-repo' | 'wrong-repo' | 'detached' | 'no-commits' | 'no-remote' |
    //           'no-upstream' | 'no-git' | 'error'
    async unpushed({ limit = 5 } = {}) {
      const look = (args) => {
        if (!isReadOnly(args)) throw new GitError(`Refusing to run "git ${args[0]}": --status only looks.`, { code: 'not-read-only' });
        return run(args, { allowFail: true });
      };
      try {
        if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return { status: 'no-repo' };
        const top = await look(['rev-parse', '--show-toplevel']);
        if (!top.ok || !top.stdout) return { status: 'no-repo' };
        if (!samePath(top.stdout, cwd)) return { status: 'wrong-repo' };
        const head = await look(['symbolic-ref', '--quiet', '--short', 'HEAD']);
        if (!head.ok || !head.stdout) return { status: 'detached' };
        const branch = head.stdout;
        if (!(await look(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).ok) return { status: 'no-commits', branch };
        const listed = await look(['remote']);
        const remote = pushRemote(listed.ok ? listed.stdout.split(/\s+/).filter(Boolean) : []);
        if (!remote) return { status: 'no-remote', branch };

        let ref = `refs/remotes/${remote}/${branch}`;
        if (!(await look(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).ok) {
          const up = await look(['rev-parse', '--symbolic-full-name', '@{upstream}']);
          if (!up.ok || !up.stdout.startsWith('refs/remotes/')) return { status: 'no-upstream', branch, remote };
          ref = up.stdout;
        }
        const shown = ref.slice('refs/remotes/'.length);
        const counted = await look(['rev-list', '--count', `${ref}..HEAD`]);
        if (!counted.ok || !/^\d+$/.test(counted.stdout)) return { status: 'error', branch, remote, ref: shown, message: `couldn't compare ${branch} with ${shown}.` };
        const count = Number(counted.stdout);
        let commits = [];
        if (count > 0) {
          const listedLog = await look(['log', '--no-color', '--no-show-signature', `--max-count=${limit}`, '--format=%h%x09%s', `${ref}..HEAD`]);
          if (listedLog.ok) {
            commits = listedLog.stdout.split('\n').filter(Boolean).map((line) => {
              const tab = line.indexOf('\t');
              return tab < 0 ? { sha: oneLine(line), subject: '' } : { sha: line.slice(0, tab), subject: oneLine(line.slice(tab + 1)) };
            });
          }
        }
        return { status: 'ok', branch, remote, ref: shown, count, commits };
      } catch (err) {
        return { status: err?.code === 'no-git' ? 'no-git' : 'error', message: oneLine(redactText(err?.message ?? String(err)), 300) };
      }
    },
  };
}

// "https://github.com/owner/name.git" or "git@github.com:owner/name.git" -> "owner/name"
export function repoFromRemoteUrl(url) {
  const m = /github\.com[/:]([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(String(url ?? '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}
