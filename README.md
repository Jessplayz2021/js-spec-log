# JS SPEC // DAILY LOG

> Honest squares only.

This is my daily log. On days when I haven't touched GitHub, a small script on my PC writes a short, true summary of what I've been working on and commits it here: what got merged and pushed recently, and what's still in progress. On days I *have* been active, it does nothing at all. Every entry below is written automatically from real GitHub data, and work in private projects is counted but never named.

Part of **JS Spec**, a family of small local apps by [Jessplayz2021](https://github.com/Jessplayz2021).

## Recent days

<!-- recent-days:start -->

_No logs in the last 14 days. That usually means every day had real activity elsewhere._

<!-- recent-days:end -->

Older entries are in [`logs/`](logs/), one file per day (`logs/YYYY/MM/YYYY-MM-DD.md`).

## What it does

Once a day (21:00 by default) Windows Task Scheduler runs `node daily.mjs`, which:

1. **Checks whether you've already been active on GitHub today** (your local day, Europe/London by default, DST included). If you have, it prints `Already active today — nothing to do` and stops.
2. Otherwise **builds a summary**:
   - **Done** (the last 24 hours, or since the last log if that was more recent): PRs merged, PRs opened, commits pushed per repo, reviews given, issues closed.
   - **In progress**: your open PRs (with "draft", "in review", "changes requested" or "approved") and branches on your own repos that have recent commits not merged yet.
   - Optionally, notes from two of my local apps (off unless switched on).
3. **Writes** `logs/YYYY/MM/YYYY-MM-DD.md`, updates the **Recent days** list above, commits just those two files as `Daily log YYYY-MM-DD: <one-line summary>` and pushes, if this repo has a remote.

If nothing happened and nothing is open, it commits nothing (or a one-line "quiet day" note, if you prefer: see `quietDays`).

## Why it's honest

Plenty of tools paint a GitHub contribution graph with fake commits. This one is built so it can't:

- **No fake activity.** Each commit is a real summary of real work, made at the real time. It never sets `GIT_AUTHOR_DATE` or `GIT_COMMITTER_DATE` (it actively removes them), never invents numbers and never commits empty or filler changes.
- **No backfilling.** It only ever writes a log for *today*. There's no option to pick a date: `--date` is refused unless it's today, a log for another day is refused in code, and if midnight passes during a run it stops instead of writing.
- **Skips active days.** If you did anything real today (commits, PRs, reviews, issues, comments), it stays out of the way. It exists for the days in between, not to inflate busy ones.
- **Labelled as automatic.** Every log says it was written automatically, when, and which time window it covers. Commits use your normal git identity with a plain message: no trailers, no AI attribution.
- **One log a day, at most.** If today's log already exists, it does nothing, even with `--force`.
- **Its own commits don't count as activity.** They're recognised by two marks together: they're in this log repo *and* their message matches `Daily log YYYY-MM-DD: `. Anything else you commit here, like editing this README, is real activity and counts.

## Privacy

This repo can be public while much of my work isn't, so the rule is strict and decided fresh on every run from what the GitHub API says:

| Repo | In the log |
|---|---|
| Your own, and the API says it's **public** | Named: counts and links (`repo#12`), never titles |
| In `extraPublicRepos`, and the API says it's **public** | Named: counts and links (`repo#12`), never titles |
| **Private** (anyone's) | Counted only: "3 commits in a private project" |
| Public but **owned by someone else** | Counted only: "1 PR merged in a project owned by someone else" |
| Visibility **unknown** or contradictory | Treated as private |

- Visibility comes from what the API says at run time: `isPrivate` in GraphQL, or a live `GET /repos/{owner}/{name}` for a repo only the events feed mentions. An event's own `public` flag is the visibility *when the event happened*, so it can only hide a repo, never reveal one, and a repo that has been renamed or transferred since stays anonymous under its old name. There's no hard-coded list of repos, so making a repo private hides it from the next log onwards.
- Anonymous items are reduced to a count as they're read, so the summary that gets turned into Markdown holds **no repo name, title, branch name or URL** for them at all. The tests check that private names and titles never reach the log, the README, the commit message or the console.
- `extraPublicRepos` can only add public repos you don't own. It can never unmask a private one.
- **Counts and links only, even for public repos.** PR and issue titles and branch names are dropped as they're read, so whatever a title says never ends up in this public log. A public PR shows as a link like `js-spec-tune#2`, and a branch as "a branch with 3 commits not merged yet". The one-line summary (commit message and README) is counts only.
- The little outside text that's left (notes from local apps, like car names) is Markdown-escaped, so it can't turn into a link, an image, HTML, a table or a mention.
- The GitHub token comes from the GitHub CLI (`gh auth token --user <ghUser>`: only that account's token, never whichever account is active in `gh`), stays in memory, and is never logged, saved or put in an error message.
- **Read-only on GitHub:** REST `GET`s to `api.github.com` and GraphQL *queries* only. A guard refuses any GraphQL text containing `mutation` or `subscription` before it's sent. The only thing it changes is this repo, through `git`.

## Set it up

You need [Node.js](https://nodejs.org/) **22 or newer**, [Git](https://git-scm.com/) and the [GitHub CLI](https://cli.github.com/). There's nothing to `npm install`.

1. Sign in to the GitHub CLI once as **Jessplayz2021**: `gh auth login`. Check with `gh auth status`. The log reads that account's token only (`gh auth token --user Jessplayz2021`; another account is `ghUser` in `config.json`), never whichever account is active in `gh`, so an agent's bot account signed in to `gh` can't become the log. If `gh` isn't signed in as that account, or GitHub says the token is someone else's, the run stops with exit code `3` and writes nothing: it never falls back to another account.
2. Make sure git knows who you are in this repo (`git config user.name` and `git config user.email`). Commits use that identity.
3. Optional: copy `config.example.json` to `config.json` and change settings (see below).
4. Try it without changing anything:

   ```text
   node daily.mjs --dry-run
   ```

5. Optional: create a GitHub repo for the log and add it as a remote (`git remote add origin ...`). Without a remote it still commits locally and just doesn't push.

### Commands

```text
node daily.mjs             run normally (what the schedule runs)
node daily.mjs --dry-run   print the log, the README change and the commit message; write nothing
node daily.mjs --force     write today's log even if you've been active today (still today only)
node daily.mjs --status    last run, commits not pushed yet, next scheduled run, last mirror run, anything overdue, and whether today counts as active
node mirror.mjs            clone or update the local mirrors of every JS Spec repo (see "Nightly mirrors")
node mirror.mjs --dry-run  list the repos and what would happen to each mirror; change nothing
npm test                   run the tests (no network)
```

`--dry-run` touches nothing: no files, no commit, no push, not even the run log. Combine it with `--force` to preview a log on a day you've already been active. `--force` also skips the `notBefore` time check, since you're running it by hand.

Exit codes: `0` done (including "nothing to do"), `1` error, `2` setup problem (bad config, not a git repo, no git identity, uncommitted changes in README.md, a date other than today), `3` GitHub CLI missing or not logged in as `ghUser` (or GitHub says the token is someone else's), `4` committed but the push failed, `6` (`--status` only) the log or the mirrors are overdue, never ran, or can't be checked. After a `4`, the commit is kept, and the next run that writes a log pushes it too (or run `git push` yourself); until then `--status` lists it under **Unpushed**. If a commit fails, the log file and README are put back as they were.

Every real run adds a line to `data/runs.jsonl` (git-ignored, last 200 runs kept). The scheduled run's console output is saved in `data/last-output.txt`.

### `--status`

`node daily.mjs --status` only reads; it writes nothing, not even the run log. It shows:

- **Last run** of the daily log (from `data/runs.jsonl`), the **schedule** (the Task Scheduler entry, if there is one) and the **last mirror run** (from `data/mirrors.json`).
- **Unpushed**: commits on this repo's current branch that are kept here but not pushed yet, which is what a failed push (exit `4`) leaves behind: how many, and the newest 5 with their short sha and subject. It compares with the branch on the remote a run pushes to (`origin`, or else the first remote), or else the branch's upstream, as this copy last saw it; it never fetches. With no remote, no remote branch to compare with yet, a detached HEAD or a folder that isn't its own git repository, it says so. It only runs read-only git commands, and it doesn't change the exit code.
- **Overdue?** For the daily log and for the mirrors: when each last ran, how long ago, whether that run succeeded, and one of:
  - `on time`: it ran within the last `overdueHours` (26 by default, so a nightly job that runs a little late isn't flagged);
  - `OVERDUE`: it last ran longer ago than that;
  - `NEVER RAN`: there's no record of it at all;
  - `CAN'T TELL`: the record is damaged (or says it ran in the future), so there's no way to know.

  A job switched off in `config.json` isn't checked. The limits are `overdueHours` and `mirrors.overdueHours` (see [Configuration](#configuration)).
- **Today**: whether today already counts as active on GitHub.

If anything is overdue, never ran or can't be told, it ends with an `ATTENTION:` line and exits with **`6`**, so another tool can check `node daily.mjs --status` and act on a non-zero exit. When it couldn't check GitHub it keeps that exit code (`3`, or `1`) instead, and still prints the overdue check.

### If `--status` says overdue

It means the nightly run hasn't happened (or hasn't been recorded) for over a day. Most often the scheduled task is missing, disabled, or can't start. Check, in this order:

1. **Is the task there?** Open Task Scheduler (Start, type `Task Scheduler`), click **Task Scheduler Library** and look for **JS SPEC Daily Log**. Or in PowerShell:

   ```text
   Get-ScheduledTask -TaskName 'JS SPEC Daily Log' | Get-ScheduledTaskInfo
   ```

   If it isn't there, it was never installed (or was removed). Installing it is your call: see [The daily schedule](#the-daily-schedule-windows).
2. **Is it enabled, and when did it last run?** In Task Scheduler the task's **Status** should be `Ready`, and **Last Run Time**, **Last Run Result** and **Next Run Time** say what happened. `0x0` is success; `0x5` means the log was fine but a mirror wasn't; other numbers are the exit codes above. The **History** tab (if history is turned on) shows each start. The task only runs while you're logged on, so a PC that was off or logged out all evening misses that night.
3. **What did it say?** `data/last-output.txt` has the last scheduled run's output.
4. **Run it once by hand** to check everything works. Preview first (writes nothing), then do one real run, exactly as the task would:

   ```text
   node daily.mjs --dry-run
   run-daily.cmd
   ```

   `run-daily.cmd` runs the log and then the mirrors. It's a real run: on a day you haven't been active, after `notBefore`, it commits and pushes today's log. To run only one part: `node daily.mjs` or `node mirror.mjs`.
5. Run `node daily.mjs --status` again. It should now say `on time`.

`CAN'T TELL` means `data/runs.jsonl` or `data/mirrors.json` can't be read. Look at the file; if it's garbled, move it somewhere else and the next run starts a fresh one.

### The daily schedule (Windows)

Open PowerShell in this folder and run:

```text
powershell -ExecutionPolicy Bypass -File .\install-schedule.ps1
```

That creates a Task Scheduler task called **JS SPEC Daily Log** that:

- runs every day at **21:00** (`-At "20:30"` picks another time),
- is **per user**: it runs as you, only while you're logged on, with normal rights, so **no admin** is needed and no password is stored,
- has **"run as soon as possible after a scheduled start is missed"** on, so if the PC was asleep at 21:00 it runs when it wakes. If that's after midnight, the `notBefore` time (18:00) means it does nothing rather than log the new day too early,
- runs `run-daily.cmd`, which finds Node on `PATH` or at `C:\Program Files\nodejs\node.exe` (`%ProgramFiles%\nodejs\node.exe`), so it works even if Node isn't on `PATH`,
- then, in the same run, `node mirror.mjs` (see [Nightly mirrors](#nightly-mirrors)). Its output goes into `data/last-output.txt` after the log's. The task's result is the log's exit code, or `5` if the log was fine but a mirror wasn't.

A console window shows briefly while it runs. To remove it:

```text
powershell -ExecutionPolicy Bypass -File .\uninstall-schedule.ps1
```

## Configuration

Settings live in `config.json` next to `daily.mjs`. It's git-ignored; copy `config.example.json` to start. With no `config.json` the defaults below apply. Unknown keys are ignored and bad values stop the run with a clear message.

| Key | Default | What it does |
|---|---|---|
| `enabled` | `true` | `false` turns the tool off without removing the schedule. |
| `ghUser` | `"Jessplayz2021"` | The GitHub account to log for. Its token is read with `gh auth token --user`, and a token whose GitHub login is anyone else's stops the run (exit `3`). |
| `timeZone` | `"Europe/London"` | Your local day. Any IANA zone name works. |
| `quietDays` | `"skip"` | On a day with nothing done and nothing in progress: `"skip"` commits nothing, `"log"` commits a short "Quiet day" note. |
| `notBefore` | `"18:00"` | Never write a log earlier than this local time (stops a catch-up run just after midnight). `--force` ignores it. |
| `extraPublicRepos` | `[]` | `"owner/name"` of public repos you don't own that may be named. Private repos are never named, whatever's here. |
| `logRepo` | `""` | `"owner/name"` of this log repo on GitHub. Empty: read from the `origin` remote, or `<you>/js-spec-log`. |
| `inProgressDays` | `14` | How recent a branch's last commit must be to count as in progress. |
| `overdueHours` | `26` | `--status` calls the daily log overdue when it hasn't run for longer than this many hours (1 to 720). |
| `localSources.garage` | off | **JS SPEC // GARAGE** at `http://127.0.0.1:4185/api/summary`: its headline, when you've finished a draft since the last log. |
| `localSources.matsumi` | off | **MATSUMI** at `http://127.0.0.1:4174/api/runs`: runs added since the last log, with car, class and time only, never notes. |

Local sources are `{ "enabled": true, "url": "http://127.0.0.1:..." }`. Only loopback addresses are accepted. Each one is a single GET with a 1.5-second timeout, and if the app isn't running it's skipped silently.

The `mirrors` settings are under [Nightly mirrors](#nightly-mirrors).

## Nightly mirrors

So a GitHub outage or an account problem never means losing code or history, the nightly run also keeps a local **`git clone --mirror`** of every JS Spec repo: all branches and tags, updated with `git fetch --prune origin`. (Issues, PRs and comments aren't in git, so they aren't in a mirror.)

- **Where:** `Documents\JSspec-mirrors\<repo>.git` in your home folder (worked out when it runs, never written into the code), or `mirrors.dir`. Keep it out of anything that syncs somewhere public.
- **Which repos:** every repo `ghUser` owns whose name starts with `js-spec-` (read from GitHub's API each night, so a new repo is picked up by itself), plus `JSspec-portfolio`, `garden-ios-lab` and `Darlings_corner`. If GitHub can't list them, the repos already mirrored are still updated and the report says so.
- **The same account as the log, failing closed:** the token is `gh auth token --user <ghUser>`, and `GET /user` must say it's `ghUser`'s, or nothing is cloned or fetched (exit `3`).
- **The token never touches the disk.** git gets it in its environment, for that one process: an `Authorization` header for `https://github.com/` only (through `GIT_CONFIG_COUNT`), with credential helpers switched off. It's never on a command line, in a remote URL, in a mirror's config, in `data/` or in the output (the tests check all of these).
- **Read-only.** A guard refuses every git command except `clone --mirror`, `fetch --prune origin` (origin only, never every remote), `rev-parse`, `for-each-ref`, listing remotes, reading config, and the safety settings below. There's no push anywhere in it.
- **Only its own mirrors.** Before touching `<repo>.git` it checks that it's a folder (not a link), a **bare** repository, with `remote.origin.mirror = true`, an origin of exactly `https://github.com/<ghUser>/<repo>.git` and the mirror fetch setting `+refs/*:refs/*`, no remote other than `origin`, and none of its own `url.*`, `http.*` or `include.*` settings (which could send the fetch, with the token header, somewhere else). Anything else (a checkout, a plain bare repo, a mirror of something else, a mirror with an extra remote or a redirect, an ordinary folder) is reported as `REFUSED` and left exactly as it was. It also refuses a mirrors folder inside a `.git` folder or inside a checkout that has a remote, so the mirrors can't be swept into some repo's commit. A new clone is made under a temporary name and only renamed into place once it's complete.
- **`--prune` never loses history.** It only removes branches and tags GitHub deleted. Each mirror has automatic garbage collection turned off (`gc.auto 0`, `maintenance.auto false`, `gc.pruneExpire never`, reflogs kept), so old commits stay, and every time a mirror's refs change the new state is saved as `<repo>.git\jsspec-snapshots\<UTC time>.refs` (the newest `keepSnapshots`, default 7, are kept). To undo a force-push, find the old commit in a snapshot, then `git --git-dir="<mirror>" branch rescue <sha>` and `git clone --branch rescue "<mirror>" <somewhere>`. Copy it out before the next nightly run, which prunes the `rescue` branch again.
- **One repo failing doesn't stop the others.** Each repo's result (`cloned`, `updated`, `REFUSED`, `FAILED`, or `SKIPPED` when the run is out of time) is printed and saved in `data/mirrors.json` with its last good mirror time, and `node daily.mjs --status` shows it. Each night stops starting new repos after `budgetMinutes`, and the rest are done the next night. In the scheduled run, `run-daily.cmd` hands over the time it started (`JSSPEC_RUN_STARTED`), so the budget counts from the start of the whole run, log included; no clone or fetch is allowed to run past the budget, or past a minute before the task's 15-minute limit, and a repo isn't started with less than 30 seconds left. Run by hand, the budget counts from when `mirror.mjs` started.

| `mirrors.` key | Default | What it does |
|---|---|---|
| `enabled` | `true` | `false` turns the mirrors off (the log still runs; `enabled` at the top level only turns the log off). |
| `dir` | `""` | Full path of the mirrors folder. Empty: `Documents\JSspec-mirrors` in your home folder. |
| `discover` | `true` | Also mirror every repo `ghUser` owns whose name starts with `prefix`. |
| `prefix` | `"js-spec-"` | The name start `discover` looks for. |
| `repos` | `["JSspec-portfolio", "garden-ios-lab", "Darlings_corner"]` | More of `ghUser`'s repos to mirror, by name (no owner). |
| `exclude` | `[]` | Repo names never to mirror. |
| `keepSnapshots` | `7` | How many earlier states of each mirror's refs to keep (1 to 365). |
| `budgetMinutes` | `10` | Stop starting new repos after this many minutes (from the start of the nightly run; never past 14 minutes into it). |
| `overdueHours` | `26` | `--status` calls the mirrors overdue when they haven't run for longer than this many hours (1 to 720). |

Exit codes for `node mirror.mjs`: `0` every mirror up to date (or mirrors off), `1` at least one repo failed, was refused or was skipped, or GitHub couldn't list the repos, `2` setup problem (bad config, mirrors folder inside a repo, git not found), `3` GitHub CLI missing or not signed in as `ghUser` (or the token is someone else's).

## How "already active today" works

Two sources, because each one misses things:

1. **GraphQL `contributionsCollection`** for today's local-day window: commits, PRs opened, reviews, issues and private contributions, exactly as the contribution calendar counts them. It can lag behind by a while.
2. **Your events feed** (public and private) for the same window: pushes to any branch, PRs opened or merged, reviews, issues, comments on issues, PRs and commits, published releases and wiki edits. Stars, forks, branch creation and similar don't count.

Either one finding real activity means "active". In this log repo the calendar can't show commit messages, so pushes here are looked up commit by commit and the tool's own `Daily log` commits are left out. If a lookup fails, the push counts as activity: when unsure, it does nothing.

## Development

```text
daily.mjs              the command line: options, exit codes
lib/run.mjs            one run, start to finish (everything with side effects is passed in)
lib/time.mjs           local days in a time zone, DST-safe, using Intl only
lib/token.mjs          gh auth token (execFile, no shell), redaction
lib/github.mjs         read-only client: GET-only REST, query-only GraphQL with the mutation guard
lib/collect.mjs        the GraphQL queries and REST calls
lib/activity.mjs       "already active today?" (pure)
lib/privacy.mjs        who may be named (pure)
lib/summary.mjs        data -> summary -> Markdown and the commit message (pure)
lib/markdown.mjs       escaping and safe links
lib/readme.mjs         the Recent days section
lib/local.mjs          the optional local-app notes
lib/git.mjs            add, commit, push: execFile, no shell, own repo only; unpushed commits for --status (read-only)
lib/runlog.mjs         data/runs.jsonl and data/state.json
lib/schedule.mjs       reads the Task Scheduler entry for --status
lib/overdue.mjs        --status: are the log and the mirrors overdue? (reads their records only)
mirror.mjs             the nightly mirrors' command line
lib/mirror.mjs         the mirrors: pinned account, read-only git guard, mirror checks, snapshots, report
run-daily.cmd          what the scheduled task runs (the log, then the mirrors)
install-schedule.ps1   adds the task; uninstall-schedule.ps1 removes it
tests/                 node:test suite with made-up GitHub responses and a fake fetch
```

`npm test` (or `node --test tests/`) runs everything without the network: day boundaries and DST, the activity check (including ignoring the tool's own commits), summary building, privacy, Markdown escaping, quiet days, no backfilling, dry runs writing nothing, the mutation guard, the token never leaking, the README update, the real git steps in a temporary repo, `--status`'s list of commits not pushed yet (against a bare repo in a temporary folder, read-only git only), and `--status`'s overdue check against a fake clock (on time, overdue, never ran, damaged records, switched off, and the exit codes). The mirror tests run real git against fake remotes (bare repos in a temporary folder, reached by `file://` URLs): set-up and update, prune, force-push recovery, snapshot rotation, failure reporting, the time budget, a missing git, refusing anything that isn't its own mirror (extra remotes and local redirects included), and the token staying out of every command line, file and message.

## Licence

[MIT](LICENSE) © 2026 Jess Bradford
