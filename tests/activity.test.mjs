// "Already active today?" including ignoring the tool's own commits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessActivity, isToolCommitMessage, isActivityEvent, realCommitsInPush } from '../lib/activity.mjs';
import { dayBounds } from '../lib/time.mjs';
import { LOGIN, LOG_REPO, TODAY, TZ, PUBLIC_OWN, PRIVATE, emptyContributions, event, push, commit, hoursAgo } from './helpers.mjs';

const { start, end } = dayBounds(TODAY, TZ);
const base = { login: LOGIN, logRepo: LOG_REPO, start, end };
const check = (extra) => assessActivity({ ...base, contributions: emptyContributions(), ...extra });

test('nothing today -> not active', () => {
  const r = check({});
  assert.equal(r.active, false);
  assert.deepEqual(r.reasons, []);
});

test('calendar contributions of every kind count', () => {
  const kinds = [
    { commitContributionsByRepository: [{ repository: PUBLIC_OWN, contributions: { totalCount: 2 } }] },
    { commitContributionsByRepository: [{ repository: PRIVATE[0], contributions: { totalCount: 1 } }] },
    { totalPullRequestContributions: 1 },
    { totalPullRequestReviewContributions: 1 },
    { totalIssueContributions: 1 },
    { restrictedContributionsCount: 3 },
  ];
  for (const k of kinds) assert.equal(check({ contributions: { ...emptyContributions(), ...k } }).active, true, JSON.stringify(k));
});

test('calendar commits in the log repo are ignored (they are the tool\'s own)', () => {
  const contributions = { ...emptyContributions(), commitContributionsByRepository: [{ repository: { nameWithOwner: LOG_REPO.toUpperCase(), isPrivate: false }, contributions: { totalCount: 1 } }] };
  assert.equal(check({ contributions }).active, false);
});

test('events today count: pushes, PRs, reviews, issues and comments', () => {
  const at = hoursAgo(2);
  const r = PUBLIC_OWN.nameWithOwner;
  const counted = [
    push(r, { at }),
    event('PullRequestEvent', { repoName: r, at, payload: { action: 'opened', number: 1 } }),
    event('PullRequestEvent', { repoName: r, at, payload: { action: 'merged', number: 1 } }),
    event('PullRequestReviewEvent', { repoName: r, at, payload: { action: 'created' } }),
    event('PullRequestReviewCommentEvent', { repoName: r, at, payload: { action: 'created' } }),
    event('IssuesEvent', { repoName: r, at, payload: { action: 'closed' } }),
    event('IssueCommentEvent', { repoName: r, at, payload: { action: 'created' } }),
    event('CommitCommentEvent', { repoName: r, at, payload: {} }),
  ];
  for (const e of counted) assert.equal(check({ events: [e] }).active, true, `${e.type} ${e.payload.action ?? ''}`);
});

test('events that are not real work, or not today, or not yours, do not count', () => {
  const r = PUBLIC_OWN.nameWithOwner;
  const ignored = [
    event('WatchEvent', { repoName: r, at: hoursAgo(1), payload: { action: 'started' } }),
    event('CreateEvent', { repoName: r, at: hoursAgo(1), payload: { ref_type: 'branch' } }),
    event('MemberEvent', { repoName: r, at: hoursAgo(1), payload: { action: 'added' } }),
    event('IssuesEvent', { repoName: r, at: hoursAgo(1), payload: { action: 'labeled' } }),
    push(r, { at: hoursAgo(22) }),                                   // 23:00 yesterday
    push(r, { at: new Date(end).toISOString() }),                    // midnight tonight = tomorrow
    { ...push(r, { at: hoursAgo(1) }), actor: { login: 'someone-else' } },
  ];
  for (const e of ignored) assert.equal(check({ events: [e] }).active, false, `${e.type} ${e.created_at}`);
});

test('a push to the log repo containing only the tool\'s commits does not count', () => {
  const p = push(LOG_REPO, { at: hoursAgo(1) });
  const pushCommits = new Map([[p.id, [commit(1, { message: 'Daily log 2026-11-28: 2 PRs in progress' })]]]);
  assert.equal(check({ events: [p], pushCommits }).active, false);
});

test('a push to the log repo with a hand-written commit does count', () => {
  const p = push(LOG_REPO, { at: hoursAgo(1) });
  const pushCommits = new Map([[p.id, [commit(1, { message: 'Daily log 2026-11-28: quiet day' }), commit(2, { message: 'Fix README typo' })]]]);
  const r = check({ events: [p], pushCommits });
  assert.equal(r.active, true);
  assert.match(r.reasons.join(), /push/);
});

test('if a log-repo push cannot be looked up, it counts (when unsure, do nothing)', () => {
  const p = push(LOG_REPO, { at: hoursAgo(1) });
  assert.equal(check({ events: [p], pushCommits: new Map([[p.id, null]]) }).active, true);
  assert.equal(check({ events: [p] }).active, true);
});

test('the tool-commit mark is strict: repo AND message prefix', () => {
  assert.equal(isToolCommitMessage('Daily log 2026-11-28: quiet day, no changes since the last log'), true);
  for (const m of ['daily log 2026-11-28: x', 'Daily log: x', 'Daily log 2026-11-28 x', 'Fix: Daily log 2026-11-28: x', '', null]) assert.equal(isToolCommitMessage(m), false, String(m));
  // Same message in another repo is real work.
  const other = push(PUBLIC_OWN.nameWithOwner, { at: hoursAgo(1) });
  const commits = [commit(1, { message: 'Daily log 2026-11-28: copied message' })];
  assert.deepEqual(realCommitsInPush(other, commits, LOG_REPO), commits);
  assert.equal(check({ events: [other], pushCommits: new Map([[other.id, commits]]) }).active, true);
});

test('reasons are counts and kinds only, never repo names', () => {
  const r = check({
    contributions: { ...emptyContributions(), commitContributionsByRepository: [{ repository: PRIVATE[0], contributions: { totalCount: 3 } }] },
    events: [push(PRIVATE[1].nameWithOwner, { at: hoursAgo(1), isPublic: false })],
  });
  const text = r.reasons.join(' ');
  assert.match(text, /3 commits on the contribution calendar/);
  assert.doesNotMatch(text, /example-studio|other-owner|closed-tuning/i);
});

test('DST: on the 23-hour spring day, 23:30 UTC is already tomorrow in London', () => {
  const b = dayBounds('2026-03-29', TZ);
  const late = push(PUBLIC_OWN.nameWithOwner, { at: '2026-03-29T23:30:00Z' });
  const early = push(PUBLIC_OWN.nameWithOwner, { at: '2026-03-29T00:30:00Z' });
  const ctx = { login: LOGIN, logRepo: LOG_REPO, start: b.start, end: b.end, contributions: emptyContributions() };
  assert.equal(assessActivity({ ...ctx, events: [late] }).active, false);
  assert.equal(assessActivity({ ...ctx, events: [early] }).active, true);
});

test('isActivityEvent matches the actor case-insensitively', () => {
  const e = push(PUBLIC_OWN.nameWithOwner, { at: hoursAgo(1) });
  assert.equal(isActivityEvent({ ...e, actor: { login: LOGIN.toUpperCase() } }, LOGIN), true);
});

test('publishing a release or editing a wiki counts as activity (when unsure, do nothing)', () => {
  const r = PUBLIC_OWN.nameWithOwner;
  const release = event('ReleaseEvent', { repoName: r, at: hoursAgo(1), payload: { action: 'published' } });
  const wiki = event('GollumEvent', { repoName: r, at: hoursAgo(1), payload: { pages: [{ action: 'edited' }] } });
  assert.match(check({ events: [release] }).reasons.join(), /1 release in the events feed/);
  assert.match(check({ events: [wiki] }).reasons.join(), /1 wiki edit in the events feed/);
});

test('reasons are pluralised properly', () => {
  const r = PUBLIC_OWN.nameWithOwner;
  const reasons = check({ events: [push(r, { at: hoursAgo(1) }), push(r, { at: hoursAgo(2) })] }).reasons;
  assert.deepEqual(reasons, ['2 pushes in the events feed']);
});
