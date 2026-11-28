// Optional notes from Jess's own local apps. Both are off unless switched on in config.json.
//
//   GARAGE DRAFT  GET http://127.0.0.1:4185/api/summary  -> its headline, when you've finished a
//                 draft since the last log (the finished count is remembered in data/state.json)
//   MATSUMI       GET http://127.0.0.1:4174/api/runs     -> runs added since the last log: car,
//                 class and time only. Notes and everything else are never read into the log.
//
// Each source is one GET to a loopback address with a short timeout. If an app is closed, slow or
// answers with something unexpected, it is skipped silently: it's a nice-to-have, not a reason to fail.

import { isLoopbackUrl } from './config.mjs';
import { isDateString, localDate } from './time.mjs';

async function getJson(fetchImpl, url, timeoutMs) {
  if (!isLoopbackUrl(url)) return null; // local apps only, whatever the config says
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, signal: ctrl.signal, redirect: 'error' });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const str = (v, max = 80) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, max) : '');

// -> { item | null, state }  `state.garageFinished` is the finished-draft count at the last log.
export function garageItem(summary, state = {}) {
  const finished = Number(summary?.finished);
  if (!summary || !Number.isInteger(finished) || finished < 0) return { item: null, state };
  const before = Number.isInteger(state.garageFinished) ? state.garageFinished : null;
  const nextState = { ...state, garageFinished: finished };
  if (before !== null && finished <= before) return { item: null, state: nextState };
  const lines = [];
  const headline = str(summary.headline, 120);
  if (headline) lines.push(before === null ? headline : `${finished - before} draft${finished - before === 1 ? '' : 's'} finished since the last log (${headline})`);
  if (str(summary.bestBeat)) lines.push(`Best beat so far: ${str(summary.bestBeat)}`);
  return { item: lines.length ? { source: 'GARAGE DRAFT', lines } : null, state: nextState };
}

// Runs added in the window. Uses a run's timestamp when it has one, otherwise its date.
export function matsumiItem(body, { from, to, timeZone, max = 8 }) {
  const runs = Array.isArray(body) ? body : Array.isArray(body?.runs) ? body.runs : null;
  if (!runs) return null;
  const fromDate = localDate(from, timeZone);
  const toDate = localDate(to, timeZone);
  const fresh = runs.filter((r) => {
    if (!r || typeof r !== 'object') return false;
    const stamp = Date.parse(r.createdAt ?? r.loggedAt ?? r.at ?? '');
    if (Number.isFinite(stamp)) return stamp >= from && stamp <= to;
    return isDateString(r.date) && r.date > fromDate && r.date <= toDate;
  });
  if (!fresh.length) return null;
  // Only these three fields are ever read from a run.
  const lines = fresh.slice(0, max).map((r) => [str(r.car), str(r.class, 8) && `(${str(r.class, 8)})`, str(r.time, 16)].filter(Boolean).join(' ')).filter(Boolean);
  if (fresh.length > max) lines.push(`and ${fresh.length - max} more`);
  return lines.length ? { source: 'MATSUMI', lines: [`${fresh.length} new run${fresh.length === 1 ? '' : 's'}:`, ...lines] } : null;
}

// -> { items: [{ source, lines }], state }
export async function readLocalSources(config, { fetchImpl = globalThis.fetch, from, to, timeZone, state = {}, timeoutMs = 1500 }) {
  const items = [];
  let nextState = state;
  const { garage, matsumi } = config.localSources ?? {};
  if (garage?.enabled) {
    const body = await getJson(fetchImpl, garage.url, timeoutMs);
    if (body) {
      const r = garageItem(body, state);
      nextState = r.state;
      if (r.item) items.push(r.item);
    }
  }
  if (matsumi?.enabled) {
    const body = await getJson(fetchImpl, matsumi.url, timeoutMs);
    const item = body ? matsumiItem(body, { from, to, timeZone }) : null;
    if (item) items.push(item);
  }
  return { items, state: nextState };
}
