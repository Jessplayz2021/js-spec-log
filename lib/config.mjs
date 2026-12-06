// Settings: defaults, validation and loading. config.json is git-ignored; config.example.json is
// the committed template. Unknown keys are dropped and bad values are reported, never guessed at.

import fs from 'node:fs/promises';
import path from 'node:path';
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
  overdueHours: 26,           // --status calls the daily log overdue when it hasn't run for longer than this
  localSources: Object.freeze({
    garage: Object.freeze({ enabled: false, url: 'http://127.0.0.1:4185/api/summary' }),
    matsumi: Object.freeze({ enabled: false, url: 'http://127.0.0.1:4174/api/runs' }),
  }),
  // Nightly local mirrors of the JS Spec repos (js-spec-idm#86), made by mirror.mjs.
  mirrors: Object.freeze({
    enabled: true,
    dir: '',                  // empty = Documents\JSspec-mirrors in your home folder, worked out when it runs
    discover: true,           // also mirror every repo ghUser owns whose name starts with `prefix`
    prefix: 'js-spec-',
    repos: Object.freeze(['JSspec-portfolio', 'garden-ios-lab', 'Darlings_corner']), // more of ghUser's own repos, by name
    exclude: Object.freeze([]),
    keepSnapshots: 7,         // how many earlier states of each mirror's refs to keep
    budgetMinutes: 10,        // stop starting new repos after this long (the scheduled task is stopped at 15)
    overdueHours: 26,         // --status calls the mirrors overdue when they haven't run for longer than this
  }),
});

// A repo name on its own, no owner: what GitHub allows, minus anything that could be a path trick.
const REPO_BASE_RE = /^[A-Za-z0-9._-]{1,100}$/;
export const isRepoBaseName = (s) => typeof s === 'string' && REPO_BASE_RE.test(s) && !s.startsWith('.') && !s.toLowerCase().endsWith('.git');
const MIRROR_KEYS = Object.keys(DEFAULT_CONFIG.mirrors);
const isOverdueHours = (n) => Number.isInteger(n) && n >= 1 && n <= 720;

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
  if ('overdueHours' in src) {
    if (isOverdueHours(src.overdueHours)) c.overdueHours = src.overdueHours;
    else errors.push('"overdueHours" must be a whole number of hours from 1 to 720.');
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
  if ('mirrors' in src) validateMirrors(src.mirrors, c.mirrors, errors);
  return { config: c, errors };
}

// The "mirrors" section. Unlike the top level, an unknown key here is an error: a typo in a
// backup setting should be loud.
function validateMirrors(m, out, errors) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) { errors.push('"mirrors" must be an object.'); return; }
  for (const key of Object.keys(m)) if (!MIRROR_KEYS.includes(key)) errors.push(`Unknown setting "mirrors.${key}" (known: ${MIRROR_KEYS.join(', ')}).`);
  for (const key of ['enabled', 'discover']) {
    if (!(key in m)) continue;
    if (typeof m[key] === 'boolean') out[key] = m[key];
    else errors.push(`"mirrors.${key}" must be true or false.`);
  }
  if ('dir' in m) {
    // A full path, or empty for the default. No "~" or relative paths: they'd depend on the folder
    // the task happens to start in. A drive's root on its own is refused too.
    const ok = typeof m.dir === 'string' && (m.dir === '' || (path.isAbsolute(m.dir) && !m.dir.includes(String.fromCharCode(0)) && path.resolve(m.dir) !== path.parse(path.resolve(m.dir)).root));
    if (ok) out.dir = m.dir;
    else errors.push('"mirrors.dir" must be a full folder path (like "D:\\Backups\\JSspec-mirrors"), or empty for the default.');
  }
  if ('prefix' in m) {
    if (typeof m.prefix === 'string' && /^[A-Za-z0-9._-]{1,50}$/.test(m.prefix)) out.prefix = m.prefix;
    else errors.push('"mirrors.prefix" must be the start of a repo name, like "js-spec-".');
  }
  for (const key of ['repos', 'exclude']) {
    if (!(key in m)) continue;
    if (!Array.isArray(m[key])) { errors.push(`"mirrors.${key}" must be a list of repo names.`); continue; }
    const bad = m[key].filter((r) => !isRepoBaseName(r));
    if (bad.length) errors.push(`"mirrors.${key}" has entries that aren't repo names (the name only, no owner): ${bad.map((b) => JSON.stringify(b)).join(', ')}.`);
    out[key] = [...new Set(m[key].filter(isRepoBaseName))];
  }
  if ('keepSnapshots' in m) {
    if (Number.isInteger(m.keepSnapshots) && m.keepSnapshots >= 1 && m.keepSnapshots <= 365) out.keepSnapshots = m.keepSnapshots;
    else errors.push('"mirrors.keepSnapshots" must be a whole number from 1 to 365.');
  }
  if ('budgetMinutes' in m) {
    if (Number.isInteger(m.budgetMinutes) && m.budgetMinutes >= 1 && m.budgetMinutes <= 600) out.budgetMinutes = m.budgetMinutes;
    else errors.push('"mirrors.budgetMinutes" must be a whole number of minutes from 1 to 600.');
  }
  if ('overdueHours' in m) {
    if (isOverdueHours(m.overdueHours)) out.overdueHours = m.overdueHours;
    else errors.push('"mirrors.overdueHours" must be a whole number of hours from 1 to 720.');
  }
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
