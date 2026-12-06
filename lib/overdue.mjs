// For `node daily.mjs --status`: has each nightly job (the daily log, the mirrors) run recently
// enough? It only reads what the jobs already record: data/runs.jsonl for the log, the "lastRun"
// in data/mirrors.json for the mirrors. A job that never ran, or whose record can't be read, needs
// attention too: a job that has quietly stopped is exactly what this is here to catch.

import fs from 'node:fs/promises';
import { formatLocal } from './time.mjs';

const HOUR_MS = 3_600_000;
// A recorded time further ahead than this is treated as damaged, or a wrong clock could hide a
// stopped job for good.
const FUTURE_SLACK_MS = HOUR_MS;

const readText = async (file) => {
  try {
    return { text: await fs.readFile(file, 'utf8') };
  } catch (err) {
    return err?.code === 'ENOENT' ? { missing: true } : { error: true };
  }
};
const timeOf = (iso) => (typeof iso === 'string' ? Date.parse(iso) : NaN);

// The daily log's record -> { status: 'none' | 'damaged' | 'ok', at, ok, result }
// ok: true (exit 0), false (any other exit), null (no exit code recorded).
export async function readDailyRecord(file) {
  const { text, missing, error } = await readText(file);
  if (missing) return { status: 'none' };
  if (error) return { status: 'damaged' };
  const lines = text.split('\n').filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let r;
    try { r = JSON.parse(lines[i]); } catch { continue; }
    const at = timeOf(r?.at);
    if (!Number.isFinite(at)) continue;
    const ok = Number.isInteger(r.exitCode) ? r.exitCode === 0 : null;
    return { status: 'ok', at, ok, result: ok === null ? '' : `${r.outcome ?? 'finished'}, exit ${r.exitCode}` };
  }
  return { status: lines.length ? 'damaged' : 'none' };
}

// The mirrors' record -> the same shape. outcome "ok" is a success; "failures" (some repos not done)
// and a run that stopped early are not.
export async function readMirrorRecord(file) {
  const { text, missing, error } = await readText(file);
  if (missing) return { status: 'none' };
  if (error) return { status: 'damaged' };
  let state;
  try { state = JSON.parse(text); } catch { return { status: 'damaged' }; }
  if (!state || typeof state !== 'object' || Array.isArray(state)) return { status: 'damaged' };
  const last = state.lastRun;
  if (last === undefined) return { status: 'none' };
  if (!last || typeof last !== 'object') return { status: 'damaged' };
  const at = timeOf(last.finishedAt ?? last.at);
  if (!Number.isFinite(at)) return { status: 'damaged' };
  const outcome = typeof last.outcome === 'string' ? last.outcome : null;
  return { status: 'ok', at, ok: outcome === null ? null : outcome === 'ok', result: outcome === 'failures' ? 'some repos not done' : outcome ?? '' };
}

// -> 'fresh' | 'overdue' | 'never' | 'unreadable'
export function jobState(record, { now, overdueHours }) {
  if (record.status === 'none') return 'never';
  if (record.status !== 'ok' || record.at - now > FUTURE_SLACK_MS) return 'unreadable';
  return now - record.at > overdueHours * HOUR_MS ? 'overdue' : 'fresh';
}

export const needsAttention = (state) => state !== 'fresh';

// "25 min", "5 h", "3 days"
export function formatAge(ms) {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

// One plain line for one job, e.g. "daily log: OVERDUE. Last ran 3 days ago (...) ..."
export function jobLine({ name, file, record, state, now, overdueHours, timeZone }) {
  const every = `it should run at least every ${overdueHours} h`;
  if (state === 'never') return `${name}: NEVER RAN. Nothing recorded in ${file}, so it may never have been run or scheduled.`;
  if (state === 'unreadable') return `${name}: CAN'T TELL. ${file} is damaged or has a time in the future, so there's no way to know when it last ran.`;
  const when = `${formatAge(now - record.at)} ago (${formatLocal(record.at, timeZone)})`;
  const result = record.ok === true ? 'It succeeded.' : record.ok === false ? `It did NOT succeed${record.result ? ` (${record.result})` : ''}.` : 'Whether it succeeded wasn\'t recorded.';
  return state === 'overdue'
    ? `${name}: OVERDUE. Last ran ${when}, but ${every}. ${result}`
    : `${name}: on time. Last ran ${when}. ${result}`;
}
