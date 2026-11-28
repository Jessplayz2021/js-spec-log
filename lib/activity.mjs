// "Has Jess already been active on GitHub today?" Pure functions, no network.
//
// Two sources, because each has gaps:
//   1. GraphQL contributionsCollection for today: what the contribution calendar counts
//      (commits on default branches, PRs and issues opened, reviews). It can lag behind.
//   2. The events feed (public + private): near real time and also sees pushes to any branch,
//      merges and comments, which the calendar doesn't count.
// Any real activity in either one means "active", and the tool does nothing that day.
//
// The tool's own commits must not count, or its first log would make every later check say
// "active". Its commits are recognised by BOTH marks: they're in the log repo AND their message
// matches TOOL_MESSAGE. In the log repo the calendar can't show commit messages, so calendar commits
// there are ignored and the events feed decides instead (it can: we look the pushed commits up).

export const TOOL_MESSAGE = /^Daily log \d{4}-\d{2}-\d{2}: /;
export const isToolCommitMessage = (msg) => TOOL_MESSAGE.test(String(msg ?? ''));

// Event types that count as real activity, and for some, which actions.
export const ACTIVE_EVENTS = {
  PushEvent: null, // any push (log-repo pushes are checked commit by commit)
  PullRequestEvent: new Set(['opened', 'merged', 'closed', 'reopened']),
  PullRequestReviewEvent: null,
  PullRequestReviewCommentEvent: null,
  IssuesEvent: new Set(['opened', 'closed', 'reopened']),
  IssueCommentEvent: null,
  CommitCommentEvent: null,
  DiscussionEvent: null,
  DiscussionCommentEvent: null,
  ReleaseEvent: new Set(['published']),
  GollumEvent: null, // wiki pages created or edited
};

const KIND = {
  PushEvent: 'push',
  PullRequestEvent: 'pull request',
  PullRequestReviewEvent: 'review',
  PullRequestReviewCommentEvent: 'review comment',
  IssuesEvent: 'issue',
  IssueCommentEvent: 'comment',
  CommitCommentEvent: 'comment',
  DiscussionEvent: 'discussion',
  DiscussionCommentEvent: 'comment',
  ReleaseEvent: 'release',
  GollumEvent: 'wiki edit',
};
const PLURAL = { push: 'pushes' };

const sameRepo = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase() && !!a;
const inRange = (iso, start, end) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= start && t < end;
};

// Was this event done by `login`, and does it count as activity?
export function isActivityEvent(event, login) {
  if (!event || String(event.actor?.login ?? '').toLowerCase() !== String(login ?? '').toLowerCase()) return false;
  if (!(event.type in ACTIVE_EVENTS)) return false;
  const actions = ACTIVE_EVENTS[event.type];
  return actions === null || actions.has(event.payload?.action);
}

// Of the commits in one push, the ones that are real work (i.e. not the tool's own log commits).
// `commits` is the looked-up list (or null when the lookup failed).
export function realCommitsInPush(event, commits, logRepo) {
  if (!sameRepo(event.repo?.name, logRepo)) return commits ?? null;
  if (commits == null) return null;
  return commits.filter((c) => !isToolCommitMessage(c?.commit?.message ?? c?.message));
}

// -> { active, reasons: [string] }   Reasons are counts and kinds only, never repo names, so they're
// safe to print and to keep in data/runs.jsonl.
export function assessActivity({ login, contributions, events = [], pushCommits = new Map(), logRepo, start, end }) {
  const reasons = [];
  const cc = contributions ?? {};

  const calendarCommits = (cc.commitContributionsByRepository ?? [])
    .filter((r) => !sameRepo(r?.repository?.nameWithOwner, logRepo))
    .reduce((n, r) => n + (r?.contributions?.totalCount ?? 0), 0);
  if (calendarCommits) reasons.push(`${calendarCommits} commit${calendarCommits === 1 ? '' : 's'} on the contribution calendar`);
  if (cc.totalPullRequestContributions) reasons.push(`${cc.totalPullRequestContributions} PR${cc.totalPullRequestContributions === 1 ? '' : 's'} opened`);
  if (cc.totalPullRequestReviewContributions) reasons.push(`${cc.totalPullRequestReviewContributions} review${cc.totalPullRequestReviewContributions === 1 ? '' : 's'}`);
  if (cc.totalIssueContributions) reasons.push(`${cc.totalIssueContributions} issue${cc.totalIssueContributions === 1 ? '' : 's'} opened`);
  if (cc.restrictedContributionsCount) reasons.push(`${cc.restrictedContributionsCount} private contribution${cc.restrictedContributionsCount === 1 ? '' : 's'}`);

  const counts = new Map();
  for (const e of events) {
    if (!inRange(e?.created_at, start, end) || !isActivityEvent(e, login)) continue;
    if (e.type === 'PushEvent' && sameRepo(e.repo?.name, logRepo)) {
      const real = realCommitsInPush(e, pushCommits.get(String(e.id)) ?? null, logRepo);
      // If we couldn't look the push up, we can't prove it was only the tool: count it as activity.
      if (real !== null && real.length === 0) continue;
    }
    const kind = KIND[e.type];
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  for (const [kind, n] of counts) reasons.push(`${n} ${n === 1 ? kind : PLURAL[kind] ?? `${kind}s`} in the events feed`);

  return { active: reasons.length > 0, reasons };
}
