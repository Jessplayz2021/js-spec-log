// Europe/London day boundaries, DST, and the small date helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayBounds, localDate, localTime, addDays, isDateString, parseClock, isValidTimeZone, startOfLocalDay, offsetMs, isoSeconds } from '../lib/time.mjs';

const TZ = 'Europe/London';
const iso = (ms) => new Date(ms).toISOString();
const hours = (b) => (b.end - b.start) / 3_600_000;

test('a normal winter day in London is midnight to midnight UTC (GMT)', () => {
  const b = dayBounds('2026-11-28', TZ);
  assert.equal(iso(b.start), '2026-11-28T00:00:00.000Z');
  assert.equal(iso(b.end), '2026-11-29T00:00:00.000Z');
  assert.equal(hours(b), 24);
});

test('a summer day in London starts at 23:00 UTC the day before (BST)', () => {
  const b = dayBounds('2026-07-01', TZ);
  assert.equal(iso(b.start), '2026-06-30T23:00:00.000Z');
  assert.equal(iso(b.end), '2026-07-01T23:00:00.000Z');
});

test('the day the clocks go forward (29 March 2026) is 23 hours long', () => {
  const b = dayBounds('2026-03-29', TZ);
  assert.equal(iso(b.start), '2026-03-29T00:00:00.000Z');
  assert.equal(iso(b.end), '2026-03-29T23:00:00.000Z');
  assert.equal(hours(b), 23);
});

test('the day the clocks go back (25 October 2026) is 25 hours long', () => {
  const b = dayBounds('2026-10-25', TZ);
  assert.equal(iso(b.start), '2026-10-24T23:00:00.000Z');
  assert.equal(iso(b.end), '2026-10-26T00:00:00.000Z');
  assert.equal(hours(b), 25);
});

test('localDate uses the London day, not the UTC day', () => {
  assert.equal(localDate(Date.parse('2026-06-30T23:30:00Z'), TZ), '2026-07-01'); // 00:30 BST
  assert.equal(localDate(Date.parse('2026-11-28T23:30:00Z'), TZ), '2026-11-28'); // 23:30 GMT
  assert.equal(localDate(Date.parse('2026-03-29T00:59:59Z'), TZ), '2026-03-29'); // 00:59 GMT, just before the jump
  assert.equal(localDate(Date.parse('2026-03-29T23:00:00Z'), TZ), '2026-03-30'); // 00:00 BST next day
  assert.equal(localDate(Date.parse('2026-10-25T00:30:00Z'), TZ), '2026-10-25'); // 01:30 BST, first pass
  assert.equal(localDate(Date.parse('2026-10-25T01:30:00Z'), TZ), '2026-10-25'); // 01:30 GMT, second pass
  assert.equal(localTime(Date.parse('2026-07-01T20:00:00Z'), TZ), '21:00');
});

test('boundaries are exact: start is inside the day, end belongs to the next one', () => {
  for (const d of ['2026-01-15', '2026-03-29', '2026-03-30', '2026-10-25', '2026-10-26', '2026-12-31']) {
    const b = dayBounds(d, TZ);
    assert.equal(localDate(b.start, TZ), d, `${d} start`);
    assert.equal(localDate(b.end - 1, TZ), d, `${d} last ms`);
    assert.equal(localDate(b.end, TZ), addDays(d, 1), `${d} end`);
  }
});

test('works for other zones too (New York and a half-hour zone)', () => {
  assert.equal(iso(startOfLocalDay('2026-07-04', 'America/New_York')), '2026-07-04T04:00:00.000Z');
  assert.equal(iso(startOfLocalDay('2026-01-10', 'Asia/Kolkata')), '2026-01-09T18:30:00.000Z');
  assert.equal(offsetMs(Date.parse('2026-07-01T12:00:00Z'), TZ), 3_600_000);
});

test('date helpers', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.ok(isDateString('2028-02-29'));
  for (const bad of ['2026-02-30', '2026-13-01', '26-01-01', '2026-1-1', '', null, '2026-01-01T00:00']) assert.equal(isDateString(bad), false, String(bad));
  assert.equal(parseClock('21:00'), 1260);
  assert.equal(parseClock('24:00'), null);
  assert.equal(parseClock('9:00'), null);
  assert.ok(isValidTimeZone('Europe/London'));
  assert.equal(isValidTimeZone('Mars/Olympus'), false);
  assert.equal(isoSeconds(Date.parse('2026-11-28T21:00:00.789Z')), '2026-11-28T21:00:00Z');
});
