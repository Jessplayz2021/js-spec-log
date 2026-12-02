// Settings: defaults, validation and loading. config.json is git-ignored; config.example.json is
// the committed template. Unknown keys are dropped and bad values are reported, never guessed at.

import fs from 'node:fs/promises';
import { DEFAULT_TIME_ZONE, isValidTimeZone, parseClock } from './time.mjs';
import { DEFAULT_GH_USER, isGhUser } from './token.mjs';

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  ghUser: DEFAULT_GH_USER,    // the GitHub account to log for: its token only (gh auth token --user), never the active gh account
  timeZone: DEFAULT_TIME_ZONE,
  quietDays: 'skip',          // "skip": commit nothing on an empty day; "log": commit a short quiet-day note
  notBefore: '18:00',         // never log earlier than this local time (stops a late catch-up run just after midnight)
  extraPublicRepos: [],       // owner/name of public repos you don't own that may be named; private ones never are
  logRepo: '',                // owner/name of this log repo on GitHub; empty = read it from the git remote
  inProgressDays: 14,         // how recent a branch's last commit must be to count as "in progress"
  localSources: Object.freeze({
    garage: Object.freeze({ enabled: false, url: 'http://127.0.0.1:4185/api/summary' }),
    matsumi: Object.freeze({ enabled: false, url: 'http://127.0.0.1:4174/api/runs' }),
  }),
});

const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
export const isRepoName = (s) => typeof s === 'string' && REPO_RE.test(s) && !s.split('/')[1].startsWith('.');

// Local sources must stay on this PC.
export function isLoopbackUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

// -> { config, errors }  (config always complete; a bad value keeps its default)
export function validateConfig(input) {
  const errors = [];
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (input != null && src !== input) errors.push('config.json must be a JSON object.');
  const c = structuredClone(DEFAULT_CONFIG); // a deep, unfrozen copy

  if ('enabled' in src) {
    if (typeof src.enabled === 'boolean') c.enabled = src.enabled;
    else errors.push('"enabled" must be true or false.');
  }
  if ('ghUser' in src) {
    if (isGhUser(src.ghUser)) c.ghUser = src.ghUser;
    else errors.push('"ghUser" must be a GitHub login (the account to log for).');
  }
  if ('timeZone' in src) {
    if (isValidTimeZone(src.timeZone)) c.timeZone = src.timeZone;
    else errors.push(`"timeZone" is not a time zone this computer knows: ${JSON.stringify(src.timeZone)}.`);
  }
  if ('quietDays' in src) {
    if (src.quietDays === 'log' || src.quietDays === 'skip') c.quietDays = src.quietDays;
    else errors.push('"quietDays" must be "log" or "skip".');
  }
  if ('notBefore' in src) {
    if (parseClock(src.notBefore) !== null) c.notBefore = src.notBefore;
    else errors.push('"notBefore" must be a 24-hour time like "18:00".');
  }
  if ('extraPublicRepos' in src) {
    const list = Array.isArray(src.extraPublicRepos) ? src.extraPublicRepos : null;
    if (!list) errors.push('"extraPublicRepos" must be a list of "owner/name" strings.');
    else {
      const bad = list.filter((r) => !isRepoName(typeof r === 'string' ? r.trim() : r));
      if (bad.length) errors.push(`"extraPublicRepos" has entries that aren't "owner/name": ${bad.map((b) => JSON.stringify(b)).join(', ')}.`);
      c.extraPublicRepos = [...new Set(list.filter((r) => typeof r === 'string' && isRepoName(r.trim())).map((r) => r.trim()))];
    }
  }
  if ('logRepo' in src) {
    if (src.logRepo === '' || isRepoName(src.logRepo)) c.logRepo = src.logRepo;
    else errors.push('"logRepo" must be "owner/name" or empty.');
  }
  if ('inProgressDays' in src) {
    if (Number.isInteger(src.inProgressDays) && src.inProgressDays >= 1 && src.inProgressDays <= 90) c.inProgressDays = src.inProgressDays;
    else errors.push('"inProgressDays" must be a whole number from 1 to 90.');
  }
  if ('localSources' in src) {
    const ls = src.localSources;
    if (!ls || typeof ls !== 'object' || Array.isArray(ls)) errors.push('"localSources" must be an object.');
    else {
      for (const name of Object.keys(ls)) {
        if (!(name in c.localSources)) { errors.push(`Unknown local source "${name}" (known: garage, matsumi).`); continue; }
        const s = ls[name] ?? {};
        if ('enabled' in s) {
          if (typeof s.enabled === 'boolean') c.localSources[name].enabled = s.enabled;
          else errors.push(`"localSources.${name}.enabled" must be true or false.`);
        }
        if ('url' in s) {
          if (isLoopbackUrl(s.url)) c.localSources[name].url = s.url;
          else errors.push(`"localSources.${name}.url" must be an http://127.0.0.1 address (local apps only).`);
        }
      }
    }
  }
  return { config: c, errors };
}

// -> { config, errors, found }
export async function loadConfig(file) {
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { ...validateConfig({}), found: false };
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^﻿/, ''));
  } catch {
    return { config: validateConfig({}).config, errors: ['config.json is not valid JSON.'], found: true };
  }
  return { ...validateConfig(parsed), found: true };
}
