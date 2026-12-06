// --status: is the daily log or the nightly mirror overdue? A fake clock (NOW) and temporary
// folders only; the GitHub side is the usual fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runDaily, EXIT } from '../lib/run.mjs';
import { validateConfig } from '../lib/config.mjs';
import { readDailyRecord, readMirrorRecord, jobState, formatAge } from '../lib/overdue.mjs';
import { NOW, TOKEN, quietWorld, fakeGitHub, capture, tempRepo, hoursAgo, snapshot } from './helpers.mjs';

const H = 3_600_000;
const NO_TASK = async () => ({ supported: true, installed: false });

const dailyLine = (hours, { exitCode = 0, outcome = 'quiet-skip' } = {}) => JSON.stringify({ at: hoursAgo(hours), mode: 'run', force: false, outcome, exitCode });
const mirrorState = (hours, outcome = 'ok') => JSON.stringify({ lastRun: { at: hoursAgo(hours + 0.1), finishedAt: hoursAgo(hours), dir: 'D:\\m', repos: 2, ok: outcome === 'ok' ? 2 : 1, failed: outcome === 'ok' ? [] : ['js-spec-x'], outcome } });

// A temporary app folder with the given records in data/ (null: no file at all).
async function app(t, { runs = null, mirrors = null, config } = {}) {
  const dir = await tempRepo(t, { config });
  await fs.mkdir(path.join(dir, 'data'));
  if (runs !== null) await fs.writeFile(path.join(dir, 'data', 'runs.jsonl'), runs);
  if (mirrors !== null) await fs.writeFile(path.join(dir, 'data', 'mirrors.json'), mirrors);
  return dir;
}

async function status(dir, { now = NOW, readToken = async () => ({ token: TOKEN }) } = {}) {
  const cap = capture();
  const result = await runDaily({ mode: 'status', appDir: dir, now: () => now, fetchImpl: fakeGitHub(quietWorld()).fetchImpl, readToken, queryTaskImpl: NO_TASK, out: cap.out });
  return { result, text: cap.text() };
}

async function tempFile(t, name, content) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'js-spec-log-overdue-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  if (content !== null) await fs.writeFile(file, content);
  return file;
}

// ---------------------------------------------------------------- reading the records

test('overdue: the daily record is the newest readable line of data/runs.jsonl', async (t) => {
  assert.deepEqual(await readDailyRecord(await tempFile(t, 'runs.jsonl', null)), { status: 'none' });
  assert.deepEqual(await readDailyRecord(await tempFile(t, 'runs.jsonl', '\n\n')), { status: 'none' });
  assert.deepEqual(await readDailyRecord(await tempFile(t, 'runs.jsonl', 'not json\n{"at":"garbage"}\n42\n')), { status: 'damaged' });
  const r = await readDailyRecord(await tempFile(t, 'runs.jsonl', `${dailyLine(50)}\n${dailyLine(3, { exitCode: 3, outcome: 'no-gh' })}\n{broken\n`));
  assert.deepEqual(r, { status: 'ok', at: NOW - 3 * H, ok: false, result: 'no-gh, exit 3' });
  const noCode = await readDailyRecord(await tempFile(t, 'runs.jsonl', JSON.stringify({ at: hoursAgo(1) })));
  assert.equal(noCode.ok, null);
  assert.equal((await readDailyRecord(await tempFile(t, 'runs.jsonl', dailyLine(1)))).ok, true);
});

test('overdue: the mirror record is "lastRun" in data/mirrors.json', async (t) => {
  assert.deepEqual(await readMirrorRecord(await tempFile(t, 'mirrors.json', null)), { status: 'none' });
  assert.deepEqual(await readMirrorRecord(await tempFile(t, 'mirrors.json', '{"repos":{}}')), { status: 'none' });
  for (const bad of ['{oops', '[]', 'null', '{"lastRun":5}', '{"lastRun":{"at":"garbage","outcome":"ok"}}']) {
    assert.deepEqual(await readMirrorRecord(await tempFile(t, 'mirrors.json', bad)), { status: 'damaged' }, bad);
  }
  const ok = await readMirrorRecord(await tempFile(t, 'mirrors.json', mirrorState(2)));
  assert.deepEqual(ok, { status: 'ok', at: NOW - 2 * H, ok: true, result: 'ok' });
  const partly = await readMirrorRecord(await tempFile(t, 'mirrors.json', mirrorState(2, 'failures')));
  assert.equal(partly.ok, false);
  assert.equal(partly.result, 'some repos not done');
  // A run that stopped early only has "at".
  const stopped = await readMirrorRecord(await tempFile(t, 'mirrors.json', JSON.stringify({ lastRun: { at: hoursAgo(5), outcome: 'no-gh' } })));
  assert.deepEqual(stopped, { status: 'ok', at: NOW - 5 * H, ok: false, result: 'no-gh' });
});

test('overdue: fresh, overdue, never and unreadable, with the threshold as given', () => {
  const at = (hours) => ({ status: 'ok', at: NOW - hours * H, ok: true });
  const opts = { now: NOW, overdueHours: 26 };
  assert.equal(jobState(at(1), opts), 'fresh');
  assert.equal(jobState(at(26), opts), 'fresh', 'exactly the threshold is still on time');
  assert.equal(jobState(at(26.01), opts), 'overdue');
  assert.equal(jobState(at(30), { now: NOW, overdueHours: 48 }), 'fresh');
  assert.equal(jobState({ status: 'none' }, opts), 'never');
  assert.equal(jobState({ status: 'damaged' }, opts), 'unreadable');
  assert.equal(jobState(at(-0.5), opts), 'fresh', 'a little clock drift is fine');
  assert.equal(jobState(at(-2), opts), 'unreadable', 'a time well in the future could hide a stopped job');
  assert.equal(formatAge(25 * 60_000), '25 min');
  assert.equal(formatAge(30 * H), '30 h');
  assert.equal(formatAge(4 * 24 * H + 3 * H), '4 days');
});

test('overdue: overdueHours and mirrors.overdueHours are settings, checked like the others', () => {
  assert.equal(validateConfig({}).config.overdueHours, 26);
  assert.equal(validateConfig({}).config.mirrors.overdueHours, 26);
  const ok = validateConfig({ overdueHours: 48, mirrors: { overdueHours: 72 } });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.config.overdueHours, 48);
  assert.equal(ok.config.mirrors.overdueHours, 72);
  for (const bad of [0, 721, 1.5, '26', null]) {
    assert.match(validateConfig({ overdueHours: bad }).errors.join(), /"overdueHours" must be/);
    assert.match(validateConfig({ mirrors: { overdueHours: bad } }).errors.join(), /"mirrors\.overdueHours" must be/);
  }
});

// ---------------------------------------------------------------- --status

test('--status: both jobs ran recently, so exit 0 and no warning', async (t) => {
  const dir = await app(t, { runs: `${dailyLine(24)}\n`, mirrors: mirrorState(23.9) });
  const before = await snapshot(dir);
  const { result, text } = await status(dir);
  assert.equal(result.exitCode, EXIT.OK);
  assert.match(text, /Overdue\? {3}daily log: on time\. Last ran 24 h ago \(Fri, 27 Nov 2026, 21:00\)\. It succeeded\./);
  assert.match(text, / {11}mirrors: on time\. Last ran 23 h ago .* It succeeded\./);
  assert.doesNotMatch(text, /ATTENTION|OVERDUE/);
  assert.deepEqual(await snapshot(dir), before, '--status writes nothing');
});

test('--status: a job that has not run for longer than overdueHours is OVERDUE, exit 6', async (t) => {
  const dir = await app(t, { runs: `${dailyLine(4 * 24 + 1)}\n`, mirrors: mirrorState(2) });
  const { result, text } = await status(dir);
  assert.equal(result.exitCode, EXIT.OVERDUE);
  assert.equal(EXIT.OVERDUE, 6);
  assert.match(text, /daily log: OVERDUE\. Last ran 4 days ago \(Tue, 24 Nov 2026, 20:00\), but it should run at least every 26 h\. It succeeded\./);
  assert.match(text, /mirrors: on time/);
  assert.match(text, /ATTENTION: the daily log may have stopped running\. See "If --status says overdue" in README\.md\./);

  // The same records with a longer limit are fine.
  const relaxed = await app(t, { runs: `${dailyLine(4 * 24 + 1)}\n`, mirrors: mirrorState(2), config: { overdueHours: 120 } });
  assert.equal((await status(relaxed)).result.exitCode, EXIT.OK);

  // Each job has its own limit: the log's doesn't apply to the mirrors, and the other way round.
  const mirrorsRelaxed = await app(t, { runs: `${dailyLine(1)}\n`, mirrors: mirrorState(48), config: { mirrors: { overdueHours: 72 } } });
  assert.equal((await status(mirrorsRelaxed)).result.exitCode, EXIT.OK);
  const logRelaxed = await app(t, { runs: `${dailyLine(1)}\n`, mirrors: mirrorState(48), config: { overdueHours: 72 } });
  const strict = await status(logRelaxed);
  assert.equal(strict.result.exitCode, EXIT.OVERDUE);
  assert.match(strict.text, /mirrors: OVERDUE\. Last ran 2 days ago .*every 26 h\./);
});

test('--status: an overdue mirror that also failed says both', async (t) => {
  const dir = await app(t, { runs: `${dailyLine(1)}\n`, mirrors: mirrorState(27, 'failures') });
  const { result, text } = await status(dir);
  assert.equal(result.exitCode, EXIT.OVERDUE);
  assert.match(text, /mirrors: OVERDUE\. Last ran 27 h ago .*It did NOT succeed \(some repos not done\)\./);
  assert.match(text, /ATTENTION: the mirrors may have stopped running/);
});

test('--status: never ran says so plainly, exit 6', async (t) => {
  const dir = await app(t);
  const { result, text } = await status(dir);
  assert.equal(result.exitCode, EXIT.OVERDUE);
  assert.match(text, /Last run: {2}none recorded yet/);
  assert.match(text, /daily log: NEVER RAN\. Nothing recorded in data\/runs\.jsonl/);
  assert.match(text, /mirrors: NEVER RAN\. Nothing recorded in data\/mirrors\.json/);
  assert.match(text, /ATTENTION: the daily log and the mirrors may have stopped running/);
});

test('--status: a damaged record doesn\'t stop it; it says it can\'t tell, exit 6', async (t) => {
  // Times nobody can read: before this change, these stopped --status with "Invalid time value".
  const dir = await app(t, { runs: '{"at":"garbage","outcome":"logged","exitCode":0}\n', mirrors: '{"lastRun":{"at":"garbage","outcome":"ok","ok":1,"repos":1,"failed":[]}}' });
  const { result, text } = await status(dir);
  assert.equal(result.exitCode, EXIT.OVERDUE);
  assert.match(text, /Last run: {2}at an unreadable time: logged/);
  assert.match(text, /Mirrors: {3}last run at an unreadable time/);
  assert.match(text, /daily log: CAN'T TELL\. data\/runs\.jsonl is damaged/);
  assert.match(text, /mirrors: CAN'T TELL\. data\/mirrors\.json is damaged/);

  const junk = await app(t, { runs: 'not json at all\n', mirrors: '{oops' });
  const again = await status(junk);
  assert.equal(again.result.exitCode, EXIT.OVERDUE);
  assert.match(again.text, /daily log: CAN'T TELL/);
  assert.match(again.text, /mirrors: CAN'T TELL/);
});

test('--status: a job switched off in config.json isn\'t checked', async (t) => {
  const dir = await app(t, { runs: `${dailyLine(1)}\n`, config: { mirrors: { enabled: false } } });
  const { result, text } = await status(dir);
  assert.equal(result.exitCode, EXIT.OK);
  assert.match(text, /mirrors: off in config\.json, so not checked\./);

  const logOff = await app(t, { mirrors: mirrorState(1), config: { enabled: false } });
  const off = await status(logOff);
  assert.equal(off.result.exitCode, EXIT.OK);
  assert.match(off.text, /daily log: off in config\.json, so not checked\./);
});

test('--status: when GitHub can\'t be checked, that exit code stays and the overdue warning still shows', async (t) => {
  const dir = await app(t);
  const noGh = await status(dir, { readToken: async () => ({ error: true, message: 'The GitHub CLI is not signed in.' }) });
  assert.equal(noGh.result.exitCode, EXIT.NO_GH);
  assert.match(noGh.text, /NEVER RAN/);
  assert.match(noGh.text, /ATTENTION/);

  // GitHub failing part-way used to stop --status before it printed anything else.
  const cap = capture();
  const broken = await runDaily({ mode: 'status', appDir: dir, now: () => NOW, fetchImpl: async () => { throw new Error('offline'); }, readToken: async () => ({ token: TOKEN }), queryTaskImpl: NO_TASK, out: cap.out });
  assert.equal(broken.exitCode, EXIT.ERROR);
  assert.match(cap.text(), /Today: {5}2026-11-28, can't check GitHub: /);
  assert.match(cap.text(), /daily log: NEVER RAN/);
  assert.equal(cap.text().includes(TOKEN), false);
});
