# The worklog

The factory can propose your Jira worklog for each working day: which tickets you worked on, for
how long, with a short comment, and how your meetings map to tickets. You look at the proposal,
change it if you like, and approve it; only then is anything written to Jira.

The feature is **off by default**. Choose **Worklog settings** (`#settings/worklog`) in Settings or
in the page select. Turn on "On: propose a worklog for each working day" and press **Save**.
The Worklog link appears in the top bar while the feature is on.

## How it works

For each working day the factory runs a **proposal command** with the day as its only argument,
`YYYY-MM-DD`. The command prints one JSON proposal (the [contract](#the-proposal-json) below), and
the factory stores it and shows it on the Worklog page. The default command is
`<factory root>/scripts/worklog/propose.sh`, which:

1. reads your **rules file** (your daily hours, which meetings go to which ticket, what is never
   logged);
2. measures your **activity** of the day on this machine with `scripts/worklog/activity.mjs`: the
   factory's jobs, your own commits and the reflog in the checkouts of your registered workspaces,
   and what you typed in interactive Claude Code sessions;
3. runs `claude -p` with `scripts/worklog/prompts/propose.md`, the day, the rules, the activity
   and, for the comments, what each ticket's signals say (commit messages, what you typed, job
   state changes and reflog entries, each on one line and cut past 300 characters with a mark);
   that session reads your worklogs already in Jira for the day and your calendar;
4. checks the model's answer against the contract and prints it.

`propose.sh` only reads. Its `claude` session loads none of your Claude Code settings (no allow
rules, no hooks of yours apply), runs in `dontAsk` mode, and may use only five kinds of tool: your
calendar's list tool, the Atlassian server's `searchJiraIssuesUsingJql` and `executeRead`, and
`Read`, `Grep` and `Glob`. Everything else is refused, and `Bash`, `Write`, `Edit`,
`NotebookEdit`, `WebFetch`, `WebSearch`, `Task` and the Atlassian server's `executeWrite` and
`executeDestructive` are denied by name as well.

When it fails (no rules file, `claude` missing, an answer that is not valid JSON), it exits
non-zero with one line saying what is missing and how to fix it; the Worklog page shows that line.
It also fails before using any answer when its session has the Atlassian server or the calendar's
server not connected; the line names the server.

### Failed days

The Worklog page shows a failed day with one card: why it failed, what to do, and what the log says,
folded. Days that failed for the same reason, with the same log, share the card. When a server needs
a sign-in, the card says which one and how to sign in.

- **Run all 5 again** runs these days one after the other, also when you leave the page. In the list
  the day at work says "generating" and the others "waits its turn". No other run starts meanwhile.
  A day that you dismiss while it waits is left alone, and so is one of more than 60 days ago.
- **Dismiss all…** asks once for the reason and dismisses these days with it.
- **Run it again** and **Dismiss it…** do the same with the chosen day alone.

A day that ran waits for your approval, or it failed again and shows its new cause. If `sf serve`
stops, or the worklog is turned off, while days wait, they stay failed: run them again.

## What to connect first

On the machine where the factory runs:

1. **Node.js 20 or later** and **Claude Code** (`claude`), signed in. The factory already needs
   both.
2. **The Atlassian MCP server** in Claude Code, signed in. The proposal and Approve pass it to
   their sessions themselves, as the server `atlassian` at `https://mcp.atlassian.com/v2/mcp`,
   and use your sign-in to it. Add it under that name and URL,
   `claude mcp add --scope user --transport http atlassian https://mcp.atlassian.com/v2/mcp`.
   Then run `/mcp` in an interactive `claude` session and sign in to your Atlassian site.
3. **A calendar connector** in Claude Code, for example Google Calendar from claude.ai's
   connectors. Its list tool (for Google Calendar from claude.ai,
   `mcp__claude_ai_Google_Calendar__list_events`) or its search tool (for example
   `mcp__m365__outlook_calendar_search`) is what the front matter calls `calendar_tool`.

Check both in an interactive session: ask Claude to list your meetings of yesterday and to search
Jira for `worklogAuthor = currentUser() AND worklogDate = startOfDay(-1d)`. If either asks you to
sign in, do it there; the proposal's headless session cannot.

## The guard hook for worklog writes

`scripts/worklog/jira-worklog-hook.py` is a Claude Code `PreToolUse` hook (Python 3.10 or later,
standard library only). It **only ever denies**: it looks at the Atlassian server's
`executeWrite` and `executeDestructive` calls whose operation is about worklogs, and refuses a
malformed one with the reason. It lets through only a well-formed new worklog
(`addOrEditJiraIssueWorklog` without a `worklogId`, with only `cloudId`, `issueIdOrKey`,
`timeSpent`, `started` and `comment`, and a `timeSpent` such as `1h`, `45m` or `1h 30m` of at
most 12 hours) and a well-formed update of a worklog's time and comment
(`addOrEditJiraIssueWorklog` with a `worklogId` of digits, with only `cloudId`, `issueIdOrKey`,
`worklogId`, `timeSpent` and `comment`). It also lets through a delete, the edit of a worklog to
0h (`addOrEditJiraIssueWorklog` with only `issueIdOrKey`, a `worklogId` of digits, `timeSpent`
`"0h"` and `cloudId`): no worklog delete operation is documented, so Approve deletes this way. It
refuses `0h` anywhere else (without a `worklogId`, or beside a `comment`, a `started` or any
other input), as it refuses `0m` and `0h 0m`, changing a worklog's start (`started` with a
`worklogId`) and every worklog operation other than `addOrEditJiraIssueWorklog` (such as
`deleteJiraIssueWorklog`), whichever of the two execute tools calls it. Every other call passes
untouched: it never grants a permission, so your other Jira and Confluence tools work exactly as
before, in every session.

Install it once:

```sh
mkdir -p ~/.claude/hooks
cp scripts/worklog/jira-worklog-hook.py ~/.claude/hooks/
chmod 755 ~/.claude/hooks/jira-worklog-hook.py
```

After updating the factory, copy the template over the installed hook again: an older copy
refuses what the new factory sends.

Then add it to `PreToolUse` in `~/.claude/settings.json` (merge it into the `hooks` you may
already have):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "mcp__.*atlassian.*__execute(Write|Destructive)",
        "hooks": [
          { "type": "command", "command": "python3 ~/.claude/hooks/jira-worklog-hook.py" }
        ]
      }
    ]
  }
}
```

The matcher is case-sensitive. If your Atlassian server's name is spelled with a capital A (as
claude.ai's connector, `claude_ai_Atlassian`), use `mcp__.*[Aa]tlassian.*__execute(Write|Destructive)`.

## The rules file

Your rules live in `worklog-rules.md` in the factory's config directory: `$SF_CONFIG_DIR`, else
`$XDG_CONFIG_HOME/software-factory`, else `~/.config/software-factory`. It is plain Markdown that
you own and edit; the scripts only read it, and it is never part of the repository.

Start from the template. From the factory's checkout, this resolves the config directory the same
way the scripts do, creates it if needed, and copies the template there unless you already have
a rules file:

```sh
dir="${SF_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/software-factory}"
mkdir -p "$dir"
cp -n scripts/worklog/worklog-rules.example.md "$dir/worklog-rules.md"
```

Run it in the shell that starts the factory, so that it sees the same `SF_CONFIG_DIR` and
`XDG_CONFIG_HOME`.

Then open the copy and replace its examples (`ABC-1` for meetings, "Team daily" to `ABC-2`, 8h days) with your own.
Write rules the way you would explain them to a colleague: the daily target, how a half day off
counts, which meeting goes to which ticket, what is never logged, how test runs count.

### The front matter

The file may start with a short front matter, `key: value` lines between two `---` lines. It is
optional; it names your connectors, because their tool names depend on how you connected them.

| Key | Meaning | Default | Allowed values | Example |
| --- | --- | --- | --- | --- |
| `atlassian_server` | The name of the Atlassian MCP server the proposal uses: the tools are `mcp__<atlassian_server>__…`. The default, `atlassian`, is passed to the session by the script; another name must be a claude.ai connector's, such as `claude_ai_Atlassian`, because the session loads none of your own MCP servers. | `atlassian` | letters, digits, `_` and `-` | `atlassian_server: atlassian` |
| `calendar_tool` | The full name of your calendar's tool that lists or searches events | `mcp__claude_ai_Google_Calendar__list_events` | `mcp__<server>__<tool>`: any server (letters, digits, `_` and `-`) other than `atlassian_server`, and a `<tool>` whose name says it reads and does not say it writes. The `<tool>` is split into words at `_`, at letter/digit boundaries and at camelCase boundaries, case ignored. At least one word must be `list`, `search`, `get`, `find`, `fetch`, `read`, `query`, `lookup`, `view` or `show`. No word may be `create`, `add`, `insert`, `new`, `update`, `edit`, `patch`, `modify`, `change`, `set`, `put`, `post`, `upsert`, `save`, `write`, `delete`, `remove`, `purge`, `clear`, `cancel`, `respond`, `reply`, `accept`, `decline`, `rsvp`, `send`, `invite`, `forward`, `share`, `move`, `copy`, `import`, `book`, `schedule`, `subscribe`, `unsubscribe`, `mark`, `execute`, `run` or `quick`, nor `and`, `or` or `then`. The scripts judge only the name, so name a tool that only reads. The name check is enough because the proposal's session allows this one tool and no other tool of its server. | `calendar_tool: mcp__claude_ai_Google_Calendar__list_events` or `calendar_tool: mcp__m365__outlook_calendar_search` |
| `projects` | The Jira project prefixes that count as tickets in your activity | every key such as `ABC-12`, except `UTF`, `SHA`, `ISO`, `RFC`, `CVE`, `GHSA`, `TLS`, `HTTP`, `ES` and `ECMA` | a list of prefixes, each an upper-case letter and up to 19 of `A-Z`, `0-9`, `_` | `projects: [ABC, XYZ]` |

An unknown key or an invalid value stops the scripts with one line naming the key and the form
it expects.

### Learn my rules

Instead of writing the file by hand, use **Learn my rules** in the Worklog settings. It runs
`scripts/worklog/learn.sh [--weeks N]` (8 weeks by default, any whole number of weeks from 1 up), which reads your own Jira
worklogs of those weeks (`worklogAuthor = currentUser()`), your calendar and your activity, and
drafts a rules file in the template's structure, with the evidence for each rule (for example
"Team daily → ABC-2, 15m: in 18 of 20 weeks"). It runs `claude` with the same tool settings as
`propose.sh` and writes nothing: the factory shows the draft as a difference to your current file
and saves it only when you say yes.

`learn.sh` prints one JSON document:

```json
{
  "rules_markdown": "---\nprojects: [ABC]\n---\n# Worklog rules\n…",
  "evidence": [{ "rule": "Team daily → ABC-2, 15m", "support": "in 18 of 20 weeks" }]
}
```

## The activity

`scripts/worklog/activity.mjs <from> [<to>] [--json]` shows what the proposal is based on, for
the days from `<from>` to `<to>` (both `YYYY-MM-DD`, both included; `<to>` defaults to `<from>`),
in your local time zone. It reads only, and resolves the factory's directories as the factory
does (`SF_STATE_DIR`, `SF_CONFIG_DIR`, the XDG defaults).

- **The factory's jobs**: each state change of a job, from the state directory's job records.
- **Git**: your own commits (author e-mail equal to the checkout's `user.email`) and the `HEAD`
  reflog, in the checkout of each workspace in `workspaces.json`.
- **Claude Code chats**: only what you typed in interactive sessions, from
  `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/**/*.jsonl`. Subagents, tool results, the factory's
  jobs and every `claude -p` run (the worklog scripts' own included) do not count.

The records of the chats and of the jobs are read line by line, so their size does not matter. A single line that
is longer than a string can be in Node (about 512 MB) is left out without a message, with what it holds; the lines
before and after it count.

A signal counts for each ticket key in its branch name, commit message, job or message. A commit
keeps the key of the branch it was made on after that branch is merged, whatever other branches
reach it; the commits a branch started from are not its own. This holds for remote branches too:
when a branch was merged by a fast-forward, so that it and the branch it was merged into point at
the same commit, the reflogs show which of the two was there first. A ticket's
weight is 3 × your commits + 1 × your typed messages + 1 × job state changes + 0.5 × reflog
entries; the proposal splits the task time of the day by these weights.

```sh
$ scripts/worklog/activity.mjs 2026-03-02 2026-03-03
2026-03-02  09:12-18:05  ABC-12 14, XYZ-3 2.5
2026-03-03  no activity
```

With `--json` it prints `{from, to, tz, days: [{date, first, last, tickets: [{key, weight,
signals: {commits, messages, jobs, reflog}}]}]}`; `first` and `last` are the local `HH:MM` of the
day's first and last signal, or `null` on a day without one.

## The proposal JSON

A proposal command prints exactly one JSON document on stdout and nothing else, and exits 0. The
factory refuses a document with any key not listed here, at any level.

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | the number `1` | The contract's version. |
| `date` | `YYYY-MM-DD` | The day; equal to the command's argument. |
| `rows` | list | The worklogs to have in Jira for the day. |
| `rows[].issue` | issue key, `^[A-Z][A-Z0-9_]+-\d+$` | The ticket, such as `ABC-12`. |
| `rows[].minutes` | integer, 1 to 720 | The time. |
| `rows[].comment` | string, up to 500 characters | What was done, in a few English words. |
| `rows[].kind` | `task` or `meeting` | Work on the ticket, or a meeting logged to it. |
| `rows[].started` | optional, local `HH:MM` | When it started. |
| `rows[].worklog_id` | optional, string | Set on a worklog already in Jira; absent on a new one. |
| `left_out` | list | What was found but not proposed, and why. |
| `left_out[].label` | string, up to 200 characters | What it is, such as "Lunch". |
| `left_out[].reason` | string, up to 200 characters | Why it is left out, such as "never logged". |
| `left_out[].issue`, `.minutes`, `.comment`, `.kind` | optional, as in `rows` | The row it would have been. |
| `meetings` | list | The day's calendar events. |
| `meetings[].start`, `.end` | local `HH:MM` | When it ran. |
| `meetings[].title` | string, up to 200 characters | Its title. |
| `meetings[].issue` | optional, issue key | The ticket it maps to. |
| `meetings[].status` | optional, `logged`, `declined` or `not_logged` | Whether a row holds it. |
| `note` | optional, string, up to 2,000 characters | Anything you should know about the day. |

`rows`, `left_out` and `meetings` are always present (an empty list is `[]`).

```json
{
  "version": 1,
  "date": "2026-03-03",
  "rows": [
    { "issue": "ABC-12", "minutes": 405, "comment": "Fixed the login form validation", "kind": "task", "started": "09:00" },
    { "issue": "ABC-2", "minutes": 15, "comment": "Team daily", "kind": "meeting", "started": "10:00", "worklog_id": "10001" },
    { "issue": "ABC-1", "minutes": 60, "comment": "Sprint planning", "kind": "meeting", "started": "14:00" }
  ],
  "left_out": [
    { "label": "Lunch", "reason": "never logged by the rules", "minutes": 30, "kind": "meeting" },
    { "label": "XYZ-3", "reason": "under 15 minutes of activity", "issue": "XYZ-3", "minutes": 10, "kind": "task" }
  ],
  "meetings": [
    { "start": "10:00", "end": "10:15", "title": "Team daily", "issue": "ABC-2", "status": "logged" },
    { "start": "12:00", "end": "12:30", "title": "Lunch", "status": "not_logged" },
    { "start": "14:00", "end": "15:00", "title": "Sprint planning", "issue": "ABC-1", "status": "logged" }
  ],
  "note": "The team daily was already logged."
}
```

## Your own proposal command

You can replace `propose.sh` with any program of your own. Set **Proposal command** on **Worklog
settings** to its absolute path. The factory runs it directly (not through a shell) with the day
`YYYY-MM-DD` as its only argument and `SF_CONFIG_DIR` and `SF_STATE_DIR` in its environment.
It must be executable, print one proposal as above on stdout, and exit 0; anything else is a failed
proposal. On a failure, print one line on stderr that says what went wrong. Your command may reuse
`activity.mjs` for the signals and your rules file for the rules, or ignore both. Leave out a
worklog of 0 seconds that Jira shows for the day: Approve deletes a worklog by setting it to 0h,
and a row of 0 minutes is refused.

## Approve

A proposal waits on the Worklog page until you act on it. Nothing is written to Jira without your
**Approve** (`POST api/worklog/<date>/approve`, or `sf worklog approve <date>`).

Approve writes every row that is not in Jira yet (its action is `add`) as a new worklog on its
ticket, updates every row already in Jira whose time or comment changed (its action is
`update`), deletes the worklog of every row already in Jira that you deleted (`delete`), moves
the worklog of every row already in Jira that you moved to another ticket (`move`), and answers
once the writes end. It updates, deletes or moves only your own worklogs: a worklog whose author
is not your `jira_account_id` (below), or whose author Jira does not show, is never changed, and
its row ends failed with `the worklog belongs to someone else` or `could not verify worklog
ownership because Jira returned no readable author accountId`. The factory holds no Jira token:
it runs one short Claude Code session with your Atlassian MCP server alone (the server named
`atlassian`, signed in with `/mcp`), no other tool and none of your settings, and that session
may only:

1. read each ticket's worklogs of that day (`listJiraIssueWorklogs`, at most 100),
2. add each row once (`addOrEditJiraIssueWorklog` without a `worklogId`), with exactly the row's
   ticket, its time as `timeSpent` (such as `15m`, `1h` or `1h 30m`), its computed start as
   `started` (such as `2026-03-03T09:00:00.000+0100`, in the time zone of the machine that runs
   the factory) and its comment,
3. update each changed row once (`addOrEditJiraIssueWorklog` with a `worklogId`), with exactly
   the worklog's ticket and id, the row's time and its comment. An update never changes the
   start: the worklog keeps the start Jira has,
4. delete each deleted row's worklog once, by the edit to 0h (`addOrEditJiraIssueWorklog` with
   only the worklog's ticket and id and `timeSpent` `"0h"`: no worklog delete is documented), and
   read its ticket again when Jira's answer does not show the worklog at 0 seconds, and
5. move each moved row: first delete its worklog on the old ticket as above, then, once the
   delete is confirmed, add the row on its new ticket as in step 2, with the start the day shows
   for it. The delete is sent only once the worklogs of both tickets were read, so the add can
   be checked.

Every call goes through two checks first: the factory's own, which refuses any call that is not
one of these exactly, and then your guard hook (the `hook` setting below), which refuses on any
denial, failure or unclear answer. The factory, not the model, decides each row's result from
Jira's answers:

- **written**: the row is now in Jira, with the new worklog's id.
- **updated**: the worklog in Jira now has the row's time and comment. An update whose worklog
  is no longer in Jira that day fails and sends nothing; one that is yours and that Jira already
  matches sends nothing and counts as updated. One that is not yours fails and sends nothing, even
  when Jira already matches it.
- **deleted**: the deleted row's worklog is gone, and the row leaves the day. Jira may keep a
  deleted worklog at 0h or remove it; the factory counts a worklog of yours at 0 seconds as
  deleted (it is never a duplicate, and never updated), so either way one approve removes the row.
  A delete whose worklog is already gone sends nothing. A delete or a move whose worklog is not
  yours (also at 0 seconds) fails and sends nothing, a move's add included. If Jira refuses the
  0h edit, the row ends failed `unconfirmed` with Jira's message: approve again, and if Jira
  refuses again, delete the worklog in Jira by hand and approve once more; the retry reads Jira
  first and removes the row.
- A moved row ends **written** (or already in Jira) on its new ticket once its old worklog is
  deleted and its add is done. When the old worklog is gone but the add failed, the row stays as
  a row to add on its new ticket, with the add's reason. When the old worklog could not be
  deleted, nothing is added, and the row stays to move with the delete's reason.
- **already in Jira**: the ticket already has a worklog of yours that starts at the same minute
  with the same time; it is not written again (a colleague's worklog, or one whose author Jira
  does not show, never counts, so on a shared meetings ticket your row is still written), and
  the row takes that worklog's id and the comment Jira has for it, with any secret in it (a key
  or a token) replaced by `[redacted]`. When that comment
  differs from the row's, the row stays to update, and the next approve writes the row's comment
  over Jira's. When the factory
  cannot read that comment, or it differs from the row's only by the secret, the row ends failed.
  When another row of the day already holds that worklog, or two rows of the day are the same
  worklog (the same ticket, start and time), only one of them is written; the other ends failed
  with `held by another row`, until you delete it or change its start or time.
- **failed**: the row keeps the reason (Jira's message, the hook's refusal, the factory's refusal,
  or why the session failed). `unconfirmed` means the write was sent but no answer with a worklog
  id came back; `too many worklogs that day to check for duplicates` means the ticket has more
  than 100 worklogs that day, and nothing is written for it.

While the writes run, the day is `logging`, and every other action on it is refused (`day_busy`).
The day then ends `logged` when every row is in Jira, else `partly_logged`. A `partly_logged` day
stays open: change its rows, approve it again (the retry writes only the rows still to write, and
checks Jira for each first, so nothing is logged twice), or dismiss it. If `sf serve` stops during
the writes, the day becomes `partly_logged` at the next start, its unwritten rows marked
`interrupted`. A row marked `unconfirmed` or `interrupted`, or whose write failed inside the
factory, may already be in Jira: until an approve reads Jira for it, its ticket, time and start
stay as they are, so the row cannot be
removed or deleted, and a change to the rows before it that would move its start is refused too.
Its comment can still change. A moved row whose delete was not confirmed, or was interrupted,
keeps its new ticket, time and start the same way, until an approve reads both tickets for it:
while the old worklog is there, the retry deletes it again, then adds the row; once it is gone,
the retry adds the row only when the new ticket does not have it already. A changed, deleted or
moved row already in Jira whose write was not confirmed, or was interrupted, keeps its action
until an approve reads Jira for it, even if you change it back. Until the Worklog page shows
them, `sf worklog show <date>` lists each row's result and reason.

A day with no row to write closes without a session.

Approve needs three settings when the day has a row to write; without any of them it is refused
with `worklog_jira_unset` before the day changes or a session starts. Set them in the `worklog`
block of `workspaces.json`, or through `POST api/worklog/settings`:

| Key | Meaning | Default | Allowed values | Example |
| --- | --- | --- | --- | --- |
| `site` | Your Jira site's host, passed as the `cloudId` of every call | none: Approve cannot write | a lower-case host name | `"site": "example.atlassian.net"` |
| `hook` | Your guard hook, run before every call of the session as Claude Code runs a `PreToolUse` command hook | none: Approve cannot write | the absolute path of an executable file; settable only from this machine's dashboard, not from another device (`command_local_only`) | `"hook": "/home/user/.claude/hooks/jira-worklog-hook.py"` |
| `jira_account_id` | Your Jira accountId: Approve takes as already in Jira, updates, deletes and moves only the worklogs whose author has exactly this id | none: Approve cannot write | a non-empty string, kept exactly as Jira gives it (a colon included) | `"jira_account_id": "712020:0f1e2d3c-4b5a-6789-abcd-ef0123456789"` |

To find your `jira_account_id`, open your own profile in Jira and copy the full id after
`/jira/people/` in its address. You can also read `accountId` from an authenticated
`GET /rest/api/3/myself` on your site.

The [guard hook](#the-guard-hook-for-worklog-writes) above is made for `hook`: it accepts exactly
the writes Approve makes and lets the reads pass.
