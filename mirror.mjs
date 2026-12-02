#!/usr/bin/env node
// JS SPEC // DAILY LOG - nightly local mirrors of the JS Spec repos (js-spec-idm#86).
//
//   node mirror.mjs              clone (first time) or update every mirror; run-daily.cmd runs this after the log
//   node mirror.mjs --dry-run    list the repos and what would happen to each; clone, fetch and write nothing
//
// Exit codes: 0 every mirror up to date (or mirrors turned off), 1 at least one repo failed,
//             2 setup problem (bad config, mirrors folder inside a git checkout, git not found),
//             3 GitHub CLI missing or not signed in as ghUser (or the token is someone else's).

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMirrors, MIRROR_EXIT } from './lib/mirror.mjs';

const HELP = `JS SPEC // MIRRORS - a local "git clone --mirror" of every JS Spec repo, updated nightly.

Usage: node mirror.mjs [--dry-run] | --help

  (no options)  clone any repo not mirrored yet and update the rest (git fetch --prune origin)
  --dry-run     list the repos and what would happen to each; clone, fetch and write nothing

Mirrors go to Documents\\JSspec-mirrors in your home folder unless "mirrors.dir" in config.json
says otherwise. It never pushes. Exit codes: 0 ok, 1 a repo failed, 2 setup problem (bad
config, mirrors folder inside a checkout, git not found), 3 GitHub CLI not signed in as ghUser.`;

export function parseMirrorArgs(argv) {
  const opts = { dryRun: false, help: false };
  for (const arg of argv) {
    if (arg === '--dry-run' && !opts.dryRun) opts.dryRun = true;
    else if ((arg === '--help' || arg === '-h') && !opts.help) opts.help = true;
    else return { error: `Unknown or repeated option: ${arg}` };
  }
  return opts;
}

async function main() {
  const opts = parseMirrorArgs(process.argv.slice(2));
  if (opts.error) {
    console.error(`${opts.error}\n\n${HELP}`);
    return MIRROR_EXIT.USAGE;
  }
  if (opts.help) {
    console.log(HELP);
    return MIRROR_EXIT.OK;
  }
  const appDir = path.dirname(fileURLToPath(import.meta.url));
  const result = await runMirrors({ appDir, dryRun: opts.dryRun });
  return result.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
