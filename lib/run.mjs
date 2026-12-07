// One run of the daily log, start to finish. Everything with side effects (fetch, child
// processes, the clock, printing) is passed in, so the tests can run it against fakes.
//
//   1. config + "is it today, and late enough?"           (never backfills)
//   2. already logged today?                               -> stop
//   3. token from gh                                       (memory only)
//   4. already active on GitHub today?                     -> stop (unless --force)
//   5. collect + build the summary                          (privacy applied as items come in)
//   6. quiet day and quietDays = "skip"?                   -> stop
//   7. --dry-run: print everything and stop
//   8. write the log + README, commit those two files, push if there's a remote

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile as nodeExecFile } from 'node:child_process';
import { loadConfig } from './config.mjs';
import { readGhToken, makeLogger, redact } from './token.mjs';
import { createGitHub } from './github.mjs';
import { dayBounds, localDate, localTime, parseClock, formatLocal, isDateString } from './time.mjs';
import { fetchActivity, fetchEvents, fetchAllPushCommits, fetchSummaryData, branchCandidates, fetchBranchComparisons, eventOnlyRepos, fetchRepoVisibility } from './collect.mjs';
import { assessActivity } from './activity.mjs';
import { createPrivacy } from './privacy.mjs';
import { buildSummary, renderMarkdown, commitMessage, oneLineSummary } from './summary.mjs';
import { readLocalSources } from './local.mjs';
import { listLogs, logPath, renderRecentDays, summaryOf, updateReadme } from './readme.mjs';
import { createGit, repoFromRemoteUrl, pushRemote } from './git.mjs';
import { appendRun, readRuns, readState, writeState } from './runlog.mjs';
import { queryTask, TASK_NAME } from './schedule.mjs';
import { mirrorStatusLines } from './mirror.mjs';
import { readDailyRecord, readMirrorRecord, jobState, jobLine, needsAttention } from './overdue.mjs';

// OVERDUE is --status only: the log or the mirrors are overdue, never ran, or can't be checked.
export const EXIT = Object.freeze({ OK: 0, ERROR: 1, USAGE: 2, NO_GH: 3, PUSH_FAILED: 4, OVERDUE: 6 });
export const ALREADY_ACTIVE = 'Already active today — nothing to do';
const DAY_MS = 86_400_000;

// The no-backfill rule in one place: the only date this tool will ever write is today's.
export function assertToday(date, nowMs, timeZone) {
  const today = localDate(nowMs, timeZone);
  if (date !== today) {
    throw Object.assign(new Error(`Refusing to write a log for ${date}: this tool only ever logs today (${today}, ${timeZone}). It never backfills.`), { code: 'not-today' });
  }
  return today;
}

const exists = (file) => fs.access(file).then(() => true, () => false);

export async function runDaily({
  mode = 'run',            // 'run' | 'dry-run' | 'status'
  force = false,
  date: requestedDate = null,
  appDir,
  now = () => Date.now(),
  fetchImpl = globalThis.fetch,
  localFetchImpl = fetchImpl,
  execFileImpl = nodeExecFile,
  readToken = readGhToken,
  queryTaskImpl = queryTask,
  out = console,
  env = process.env,
} = {}) {
  const secrets = [];
  const log = makeLogger(() => secrets, out);
  const files = {
    config: path.join(appDir, 'config.json'),
    readme: path.join(appDir, 'README.md'),
    runs: path.join(appDir, 'data', 'runs.jsonl'),
    state: path.join(appDir, 'data', 'state.json'),
  };
  const startedAt = now();
  const entry = { at: new Date(startedAt).toISOString(), mode, force };
  const git = createGit({ cwd: appDir, execFileImpl, env, redactText: (s) => redact(s, secrets) });
  const quietly = async (fn, fallback) => { try { return await fn(); } catch { return fallback; } };

  const finish = async (exitCode, outcome, message, extra = {}) => {
    if (message) (exitCode === EXIT.OK ? log.info : log.error)(message);
    Object.assign(entry, { outcome, exitCode, ...extra, message: message ? redact(message, secrets).slice(0, 300) : undefined });
    if (mode === 'run') await quietly(() => appendRun(files.runs, entry, { secrets }));
    return { exitCode, outcome, ...extra };
  };

  try {
    // 1. Config, and which day it is.
    const { config, errors } = await loadConfig(files.config);
    if (errors.length) return await finish(EXIT.USAGE, 'bad-config', `config.json has problems:\n  - ${errors.join('\n  - ')}`);
    const tz = config.timeZone;
    const date = localDate(startedAt, tz);
    entry.date = date;
    if (requestedDate !== null) {
      if (!isDateString(requestedDate)) return await finish(EXIT.USAGE, 'bad-date', `Not a date: ${requestedDate}`);
      try { assertToday(requestedDate, startedAt, tz); } catch (err) { return await finish(EXIT.USAGE, 'not-today', err.message); }
    }

    // The same "is today active?" check the real run makes, reused by --status.
    const checkToday = async (gh) => {
      const { start, end } = dayBounds(date, tz);
      const act = await fetchActivity(gh, { from: start, to: Math.max(start + 1000, Math.min(end, startedAt)) });
      const login = act.login;
      if (!login) throw new Error('GitHub did not say who is signed in.');
      // Pinned to config.ghUser (js-spec-idm#75): a token GitHub says is anyone else's is refused.
      if (login.toLowerCase() !== config.ghUser.toLowerCase()) {
        throw Object.assign(new Error(`GitHub says the GitHub CLI's token isn't ${config.ghUser}'s, so nothing was checked or logged. Run "gh auth login" as ${config.ghUser}, then try again.`), { code: 'wrong-gh-user' });
      }
      const remote = (await quietly(() => git.remotes(), []))[0];
      const logRepo = config.logRepo || repoFromRemoteUrl(remote ? await quietly(() => git.remoteUrl(remote), null) : null) || `${login}/js-spec-log`;
      return { login, logRepo, start, end, contributions: act.contributions };
    };
    const signIn = async () => {
      const t = await readToken({ execFileImpl, user: config.ghUser });
      if (t.error) return { error: t.message };
      secrets.push(t.token);
      return { gh: createGitHub({ token: t.token, fetchImpl }) };
    };
    const verdictFor = async (gh, today) => {
      const events = await fetchEvents(gh, today.login, Math.min(today.start, startedAt - DAY_MS));
      const mine = (e) => String(e?.actor?.login).toLowerCase() === today.login.toLowerCase();
      const todayLogPushes = events.filter((e) => e.type === 'PushEvent' && mine(e) && String(e.repo?.name).toLowerCase() === today.logRepo.toLowerCase() && Date.parse(e.created_at) >= today.start);
      const pushCommits = await fetchAllPushCommits(gh, todayLogPushes);
      return { events, pushCommits, verdict: assessActivity({ ...today, events, pushCommits }) };
    };

    if (mode === 'status') return await status({ config, date, tz, files, startedAt, log, queryTaskImpl, execFileImpl, signIn, checkToday, verdictFor, appDir, finish, git });

    if (!config.enabled) return await finish(EXIT.OK, 'disabled', 'Turned off in config.json ("enabled": false) — nothing to do.');

    // 2. Already logged today? (Also true for --force: one log per day, ever.)
    const logRel = logPath(date);
    const logAbs = path.join(appDir, ...logRel.split('/'));
    if (await exists(logAbs)) return await finish(EXIT.OK, 'already-logged', `Already logged today (${logRel}) — nothing to do.`);

    const nowMinutes = parseClock(localTime(startedAt, tz));
    if (!force && nowMinutes < parseClock(config.notBefore)) {
      return await finish(EXIT.OK, 'too-early', `Too early: it's ${localTime(startedAt, tz)} and logs are only written after ${config.notBefore} (${tz}) — nothing to do.`);
    }

    let branch = null;
    if (mode === 'run') {
      branch = await git.assertOwnRepo();
      await git.identity();
    }

    // 3. Token.
    const auth = await signIn();
    if (auth.error) return await finish(EXIT.NO_GH, 'no-gh', auth.error);
    const { gh } = auth;

    // 4. Already active today?
    const today = await checkToday(gh);
    const { events, pushCommits: todayPushCommits, verdict } = await verdictFor(gh, today);
    entry.activity = verdict.reasons;
    if (verdict.active && !force) {
      log.info(`Today so far (${date}, ${tz}): ${verdict.reasons.join(', ')}.`);
      return await finish(EXIT.OK, 'already-active', ALREADY_ACTIVE);
    }
    if (verdict.active) log.info(`--force: ignoring today's activity (${verdict.reasons.join(', ')}). The log is still for today only.`);

    // 5. Collect and build. The "done" window is the last 24 hours, but never earlier than the last log.
    const lastLogIso = await quietly(() => git.lastLogCommitTime(), null);
    const lastLogMs = lastLogIso ? Date.parse(lastLogIso) : NaN;
    const sinceLastLog = Number.isFinite(lastLogMs) && lastLogMs > startedAt - DAY_MS;
    const from = sinceLastLog ? lastLogMs : startedAt - DAY_MS;
    const to = startedAt;

    const data = await fetchSummaryData(gh, { login: today.login, from, to });
    const mine = (e) => String(e?.actor?.login).toLowerCase() === today.login.toLowerCase();
    const windowPushes = events.filter((e) => e.type === 'PushEvent' && mine(e) && Date.parse(e.created_at) >= from && !todayPushCommits.has(String(e.id)));
    const pushCommits = new Map([...todayPushCommits, ...await fetchAllPushCommits(gh, windowPushes)]);
    const candidates = branchCandidates(data.ownedRepos, { login: today.login, now: startedAt, days: config.inProgressDays });
    const branches = await fetchBranchComparisons(gh, candidates);
    const state = await readState(files.state);
    const local = await readLocalSources(config, { fetchImpl: localFetchImpl, from, to, timeZone: tz, state });

    const repoChecks = await fetchRepoVisibility(gh, eventOnlyRepos(events, data, { login: today.login, from, to }));

    const privacy = createPrivacy({ login: today.login, extraPublicRepos: config.extraPublicRepos });
    const model = buildSummary({ privacy, login: today.login, logRepo: today.logRepo, from, to, data, events, pushCommits, branches, local: local.items, repoChecks });

    // 6. Quiet day?
    if (model.isEmpty && config.quietDays === 'skip') {
      return await finish(EXIT.OK, 'quiet-skip', 'Quiet day — no changes since the last log and nothing in progress. quietDays is "skip", so nothing was written.');
    }

    // 7. What would be written.
    const markdown = renderMarkdown(model, { date, timeZone: tz, generatedAt: startedAt, sinceLastLog, activeToday: verdict.active, forced: force });
    const message = commitMessage(date, model);
    const logs = (await listLogs(appDir)).filter((l) => l.date !== date);
    logs.unshift({ date, file: logRel, summary: summaryOf(markdown) });
    const readmeBefore = await fs.readFile(files.readme, 'utf8');
    const section = renderRecentDays(logs, date);
    const readmeAfter = updateReadme(readmeBefore, section);
    const remotes = await quietly(() => git.remotes(), []);
    const pushTo = pushRemote(remotes);

    if (mode === 'dry-run') {
      log.info([
        `DRY RUN for ${date} (${tz}). Nothing will be written, committed or pushed.`,
        '',
        `--- would write ${logRel} ---`,
        markdown.trimEnd(),
        '',
        '--- would update the Recent days section of README.md ---',
        section,
        '',
        `--- would commit (${logRel}, README.md) ---`,
        message,
        '',
        pushTo ? `--- would push to "${pushTo}" ---` : '--- no git remote, so it would not push ---',
      ].join('\n'));
      return await finish(EXIT.OK, 'dry-run', '', { markdown, message, readme: readmeAfter, section });
    }

    // 8. Write and commit. Check the day again: if midnight passed during the run, stop.
    assertToday(date, now(), tz);
    if (await exists(logAbs)) return await finish(EXIT.OK, 'already-logged', `Already logged today (${logRel}) — nothing to do.`);
    const ours = [logRel, 'README.md'];
    await git.assertClean(ours);
    await fs.mkdir(path.dirname(logAbs), { recursive: true });
    try {
      await fs.writeFile(logAbs, markdown, { flag: 'wx' }); // 'wx': never overwrite a log another run just wrote
    } catch (err) {
      if (err?.code === 'EEXIST') return await finish(EXIT.OK, 'already-logged', `Already logged today (${logRel}) — nothing to do.`);
      throw err;
    }
    let commit;
    try {
      await fs.writeFile(files.readme, readmeAfter);
      commit = await git.commitFiles(ours, message);
    } catch (err) {
      // Put everything back as it was, or the half-written log would block every later run today
      // ("already logged") and sit uncommitted, linked from tomorrow's README.
      await quietly(() => git.unstage(ours));
      await quietly(() => fs.rm(logAbs, { force: true }));
      await quietly(() => fs.writeFile(files.readme, readmeBefore));
      throw err;
    }
    if (commit.body !== message) log.warn('Note: a git hook changed the commit message. This tool never adds trailers itself.');
    if (local.state !== state) await quietly(() => writeState(files.state, local.state));
    const summary = oneLineSummary(model);
    log.info(`Logged ${date} on ${branch}: ${summary} (commit ${commit.sha.slice(0, 7)}).`);

    if (!pushTo) return await finish(EXIT.OK, 'logged', 'No git remote is set up, so nothing was pushed.', { sha: commit.sha, pushed: null, summary, markdown, message });
    const pushed = await git.push(pushTo);
    if (!pushed.ok) {
      return await finish(EXIT.PUSH_FAILED, 'push-failed', `Committed ${commit.sha.slice(0, 7)}, but pushing to "${pushTo}" failed${pushed.detail ? `: ${pushed.detail}` : '.'} The commit is kept; run "git push" when you can.`, { sha: commit.sha, pushed: false, summary, markdown, message });
    }
    return await finish(EXIT.OK, 'logged', `Pushed to "${pushTo}".`, { sha: commit.sha, pushed: true, summary, markdown, message });
  } catch (err) {
    if (err?.code === 'wrong-gh-user') return await finish(EXIT.NO_GH, 'no-gh', err.message);
    const usage = ['not-a-repo', 'wrong-repo', 'detached', 'no-identity', 'no-git', 'dirty'].includes(err?.code) || /README\.md needs/.test(err?.message ?? '');
    return await finish(usage ? EXIT.USAGE : EXIT.ERROR, 'error', `Stopped: ${err?.message ?? err}`);
  }
}

// The --status lines for git.unpushed()'s answer: how many commits are kept here but not pushed
// yet, and the newest few, so a failed push (exit 4) still shows as waiting for the next run.
export function unpushedLines(u) {
  const label = 'Unpushed:  ';
  const more = '           ';
  switch (u?.status) {
    case 'ok': {
      if (u.count === 0) return [`${label}nothing waiting: every commit on ${u.branch} is on ${u.ref}.`];
      const lines = [`${label}${u.count} commit${u.count === 1 ? '' : 's'} on ${u.branch} kept here but not pushed to ${u.ref} yet. The next run that writes a log pushes ${u.count === 1 ? 'it' : 'them'} too, or run "git push".`];
      for (const c of u.commits) lines.push(`${more}${c.sha}${c.subject ? ` ${c.subject}` : ''}`);
      if (u.count > u.commits.length) lines.push(`${more}...and ${u.count - u.commits.length} more.`);
      return lines;
    }
    case 'no-remote': return [`${label}no git remote, so commits stay on this PC and nothing is pushed.`];
    case 'no-commits': return [`${label}nothing: ${u.branch} has no commits yet.`];
    case 'no-upstream': return [`${label}can't tell: there's no ${u.remote}/${u.branch} here yet (nothing pushed or fetched from this copy), so nothing to compare with.`];
    case 'detached': return [`${label}can't tell: HEAD is detached (not on a branch). Check out a branch, e.g. "git switch main".`];
    case 'no-repo': return [`${label}can't tell: this folder is not a git repository.`];
    case 'wrong-repo': return [`${label}can't tell: this folder is inside another git repository, not its own.`];
    case 'no-git': return [`${label}can't tell: git was not found.`];
    default: return [`${label}can't tell${u?.message ? `: ${u.message}` : '.'}`];
  }
}

async function status({ config, date, tz, files, startedAt, log, queryTaskImpl, execFileImpl, signIn, checkToday, verdictFor, appDir, finish, git }) {
  const lines = ['JS SPEC // DAILY LOG status', ''];
  lines.push(`Settings:  ${config.enabled ? 'on' : 'OFF ("enabled": false)'}, ${tz}, quiet days: ${config.quietDays}, not before ${config.notBefore}`);

  const last = (await readRuns(files.runs)).at(-1);
  const lastAt = Date.parse(last?.at);
  lines.push(last
    ? `Last run:  ${Number.isFinite(lastAt) ? formatLocal(lastAt, tz) : 'at an unreadable time'}: ${last.outcome} (exit ${last.exitCode})${typeof last.message === 'string' && last.message ? `, "${last.message.split('\n')[0]}"` : ''}`
    : 'Last run:  none recorded yet');
  lines.push(...unpushedLines(await git.unpushed()));

  const task = await queryTaskImpl({ execFileImpl });
  if (!task.supported) lines.push('Schedule:  Windows Task Scheduler is only available on Windows.');
  else if (!task.installed) lines.push(`Schedule:  not installed${task.error ? ` (${task.error})` : ''}. Run install-schedule.ps1 to add "${TASK_NAME}".`);
  else lines.push(`Schedule:  "${TASK_NAME}" (${task.state}), next run ${task.nextRun ? formatLocal(Date.parse(task.nextRun), tz) : 'not set'}${task.lastRun ? `, last ran ${formatLocal(Date.parse(task.lastRun), tz)} (result ${task.lastResult})` : ''}`);
  lines.push(...(config.mirrors.enabled ? await mirrorStatusLines(appDir, tz) : ['Mirrors:   off ("mirrors": { "enabled": false })']));

  // Overdue? Read from what each job records; a job that's switched off isn't checked.
  const jobs = [
    { name: 'daily log', on: config.enabled, file: 'data/runs.jsonl', overdueHours: config.overdueHours, read: () => readDailyRecord(files.runs) },
    { name: 'mirrors', on: config.mirrors.enabled, file: 'data/mirrors.json', overdueHours: config.mirrors.overdueHours, read: () => readMirrorRecord(path.join(appDir, 'data', 'mirrors.json')) },
  ];
  const late = [];
  for (const job of jobs) {
    let line = `${job.name}: off in config.json, so not checked.`;
    if (job.on) {
      const record = await job.read();
      const state = jobState(record, { now: startedAt, overdueHours: job.overdueHours });
      if (needsAttention(state)) late.push(job.name);
      line = jobLine({ ...job, record, state, now: startedAt, timeZone: tz });
    }
    lines.push(`${job === jobs[0] ? 'Overdue?   ' : '           '}${line}`);
  }

  const logRel = logPath(date);
  const logged = await exists(path.join(appDir, ...logRel.split('/')));
  let exitCode = EXIT.OK;
  if (logged) lines.push(`Today:     ${date}, already logged (${logRel}).`);
  else {
    const auth = await signIn();
    if (auth.error) {
      lines.push(`Today:     ${date}, can't check GitHub: ${auth.error}`);
      exitCode = EXIT.NO_GH;
    } else {
      // A GitHub problem here mustn't hide the lines above, the overdue check above all.
      try {
        const today = await checkToday(auth.gh);
        const { verdict } = await verdictFor(auth.gh, today);
        lines.push(verdict.active
          ? `Today:     ${date}, active (${verdict.reasons.join(', ')}), so no log is needed.`
          : `Today:     ${date}, no activity yet, so the next run after ${config.notBefore} would write a log.`);
      } catch (err) {
        lines.push(`Today:     ${date}, can't check GitHub: ${err?.message ?? err}`);
        exitCode = err?.code === 'wrong-gh-user' ? EXIT.NO_GH : EXIT.ERROR;
      }
    }
  }
  if (late.length) {
    lines.push('', `ATTENTION: the ${late.join(' and the ')} may have stopped running. See "If --status says overdue" in README.md.`);
    // 3 and 1 mean the check above couldn't finish, so they stay; otherwise this is exit 6.
    if (exitCode === EXIT.OK) exitCode = EXIT.OVERDUE;
  }
  log.info(lines.join('\n'));
  return finish(exitCode, 'status', '');
}
