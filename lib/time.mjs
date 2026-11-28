// Calendar days in a named time zone (Europe/London by default), using only the built-in Intl API.
//
// "Today" for this tool is the user's local day, not the UTC day. In London that day is 24 hours
// long most of the year, 23 hours on the last Sunday of March (clocks go forward) and 25 hours on
// the last Sunday of October (clocks go back). Everything below works in UTC instants
// (milliseconds) and only converts to local dates at the edges, so DST never shifts a boundary.

export const DEFAULT_TIME_ZONE = 'Europe/London';

const formatters = new Map();
function partsFormatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-GB', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  return formatters.get(timeZone);
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone) return false;
  try {
    partsFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

const toMs = (instant) => (instant instanceof Date ? instant.getTime() : Number(instant));

// The wall-clock reading in `timeZone` at a UTC instant: { year, month, day, hour, minute, second }.
export function zonedParts(instant, timeZone = DEFAULT_TIME_ZONE) {
  const out = {};
  for (const p of partsFormatter(timeZone).formatToParts(new Date(toMs(instant)))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out;
}

// How far the zone's wall clock is ahead of UTC at that instant, in ms (London: 0 or 3,600,000).
export function offsetMs(instant, timeZone = DEFAULT_TIME_ZONE) {
  const t = Math.floor(toMs(instant) / 1000) * 1000;
  const p = zonedParts(t, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t;
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isDateString(s) {
  const m = DATE_RE.exec(String(s ?? ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

// "YYYY-MM-DD" of the local day that contains the instant.
export function localDate(instant, timeZone = DEFAULT_TIME_ZONE) {
  const p = zonedParts(instant, timeZone);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}

// "HH:MM" local time of the instant.
export function localTime(instant, timeZone = DEFAULT_TIME_ZONE) {
  const p = zonedParts(instant, timeZone);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

export function addDays(dateStr, n) {
  const m = DATE_RE.exec(dateStr);
  if (!m) throw new Error(`Not a date: ${dateStr}`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + n));
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// The UTC instant (ms) of local midnight at the start of `dateStr`.
// Guess "midnight UTC", subtract the zone's offset, then re-check the offset at the result, because
// the offset at the guess can differ from the offset at the answer on a DST change day.
export function startOfLocalDay(dateStr, timeZone = DEFAULT_TIME_ZONE) {
  const m = DATE_RE.exec(dateStr);
  if (!m) throw new Error(`Not a date: ${dateStr}`);
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const first = guess - offsetMs(guess, timeZone);
  return guess - offsetMs(first, timeZone);
}

// { start, end } as UTC ms for the local day: start inclusive, end exclusive.
export function dayBounds(dateStr, timeZone = DEFAULT_TIME_ZONE) {
  return { start: startOfLocalDay(dateStr, timeZone), end: startOfLocalDay(addDays(dateStr, 1), timeZone) };
}

// GitHub-friendly ISO time without milliseconds: 2026-11-28T21:00:00Z
export const isoSeconds = (instant) => new Date(Math.floor(toMs(instant) / 1000) * 1000).toISOString().replace('.000Z', 'Z');

// "Sat, 28 Nov 2026, 21:00" in the zone, for humans.
export function formatLocal(instant, timeZone = DEFAULT_TIME_ZONE) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, hourCycle: 'h23', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(new Date(toMs(instant))).replace(' at ', ', ');
}

// "Saturday 28 November 2026" for a YYYY-MM-DD date.
export function formatDateLong(dateStr) {
  const m = DATE_RE.exec(dateStr);
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    .formatToParts(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])))) parts[p.type] = p.value;
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.year}`;
}

// Minutes since local midnight for "HH:MM", or null when it isn't one.
export function parseClock(hhmm) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
