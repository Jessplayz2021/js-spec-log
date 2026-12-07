#!/usr/bin/env node
// JS SPEC // DAILY LOG
//
//   node daily.mjs              run normally (what the scheduled task does)
//   node daily.mjs --dry-run    print exactly what would be written and committed; touch nothing
//   node daily.mjs --force      ignore the "already active today" check (still today only, still honest)
//   node daily.mjs --status     last run, unpushed commits, next scheduled run, overdue jobs, and whether today counts as active
//
// Exit codes: 0 ok (including "nothing to do"), 1 error, 2 setup/usage problem,
//             3 GitHub CLI missing or not logged in, 4 committed but the push failed,
//             6 (--status only) the log or the mirrors are overdue, never ran, or can't be checked.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDaily, EXIT } from './lib/run.mjs';

const HELP = `JS SPEC // DAILY LOG - an honest daily summary of your GitHub activity, only on days you weren't active.

Usage: node daily.mjs [--dry-run] [--force] | --status | --help

  (no options)  run normally: do nothing if you've already been active today, otherwise
                write today's log, commit it and push it (if this repo has a remote)
  --dry-run     print the log, the README change and the commit message; write nothing
  --force       write today's log even if you've already been active today
  --status      show the last run, commits not pushed yet, the next scheduled run, whether the
                log or the mirrors are overdue, and whether today counts as active

It never writes a log for any day except today. Exit codes: 0 ok, 1 error, 2 setup problem,
3 GitHub CLI not logged in, 4 committed but the push failed, 6 (--status) something is overdue.`;

export function parseArgs(argv) {
  const opts = { mode: 'run', force: false, date: null, help: false };
  const seen = new Set();
  for (const arg of argv) {
    if (seen.has(arg)) return { error: `${arg} was given twice.` };
    seen.add(arg);
    if (arg === '--dry-run') opts.mode = opts.mode === 'status' ? 'conflict' : 'dry-run';
    else if (arg === '--status') opts.mode = opts.mode === 'dry-run' ? 'conflict' : 'status';
    else if (arg === '--force') opts.force = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--date=')) opts.date = arg.slice(7); // accepted only so it can be refused clearly
    else return { error: `Unknown option: ${arg}` };
  }
  if (opts.mode === 'conflict') return { error: '--status and --dry-run can\'t be used together.' };
  if (opts.mode === 'status' && opts.force) return { error: '--status and --force can\'t be used together.' };
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    console.error(`${opts.error}\n\n${HELP}`);
    return EXIT.USAGE;
  }
  if (opts.help) {
    console.log(HELP);
    return EXIT.OK;
  }
  const appDir = path.dirname(fileURLToPath(import.meta.url));
  const result = await runDaily({ mode: opts.mode, force: opts.force, date: opts.date, appDir });
  return result.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
