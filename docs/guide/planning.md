# Planning a ticket

This page shows the four ways to write a Task file, what makes a good one, and the Task check that
reads it before anything is built.

Whatever way you choose, the result is the same file: `.software-factory/APP-12.md` in the
workspace's checkout (`~/work/my-app/.software-factory/APP-12.md`), ignored by Git. The factory
starts a job only from that file.

## The planning tools (MCP)

`sf serve` serves the planning tools on `http://127.0.0.1:8787/mcp/<token>` (the port is
`SF_PORT`; loopback only; Host and Origin are checked). Every request needs the factory's MCP
token, in the path or as `Authorization: Bearer <token>` on `/mcp`; without it the answer is
`401`. `sf mcp-url` prints the URL with the token (`sf mcp-url --header` the bearer form); every
other output shows `<token>`. The first `sf serve` makes the token (`mcp-token` in the state
directory, mode 0600); `sf mcp-url --rotate` makes a new one, which a running `sf serve` takes at
once ([Configuration](configuration.md#the-mcp-token-mcp-token)). Any MCP client with the URL can
use the tools. The server's instructions are the Handbook's Quick start followed by a
`## Planning method` section: two lines on how to plan (look facts up yourself, write the Task file
only after the user confirms), then the planner's skills (the factory's own list is your
installed `grilling` and `prototype`, in that order), each skill's `SKILL.md` without its front matter,
as `sf serve` read it at its start (an update of a skill reaches planning at the next start). `SF_PLAN_SKILL` names another skill
file, and an empty value turns the section off. A skill that is missing is left out, with one warning
in the log of `sf serve`; with none left it is the Quick start alone. A list in the settings all workspaces share wins over both
([Skills for the plan check, the revision and the planner](#skills-for-the-plan-check-the-revision-and-the-planner)).

| Tool | What it does |
| --- | --- |
| `guide` | Returns the whole [Handbook](../../factory/HANDBOOK.md): the cycle, the tools, the Task file format, the templates, the rules; it ends with the same Planning method. |
| `read_file(workspace, path, …)` | Reads a file of the workspace's checkout (paged; credential-like paths refused). |
| `search(workspace, query, mode, …)` | Finds files by path (`mode: "path"`) or lines by content (`mode: "content"`). |
| `write_task(workspace, ticket, content)` | Creates or replaces the Task file. Refused while a job of the ticket runs (a paused one aside). Schedules the automatic Task check. |
| `task_check(workspace, ticket)` | Reads the Task check that still counts. |
| `read_attachment(workspace, ticket, name)` | Returns one image of the ticket. |
| `queue_list()` | Reads the run queue. |
| `queue_add(workspace, ticket, at?)` | Adds a written ticket to the queue. |
| `read_job(workspace, ticket, iteration?)` | Reads a job's state, its stop, and one iteration's Report and reviews, with the real paths replaced by `<worktree>` and `<checkout>`. |

None of them starts, reviews, approves or pushes a job: those stay yours. None of them gives the
Implementer a message either: the planner cannot change a running job through the dashboard.

## Back to the planner

When a job waits for you (`needs_human`, `ready_for_human_review`, `handed_over`), you can talk its
result over with the planner, then send the Implementer the change you agree on yourself, with the
job page's message box.

- **Discuss the result ↗** on the job's page (in **Job ▾** of a stopped or a ready job,
  else in the composer) and on its card opens a new ChatGPT
  conversation prefilled with a message that has the planner read the Task file and the job's
  latest Report and reviews (`read_job`), sum them up and discuss what should change with you.
  When the link would be too long, the page offers the message
  to copy instead. When the Claude planner plans the ticket, the planner reads the job with
  `read_job` too: while the ticket's planner session runs,
  *Discuss the result ↗* on the job's page opens it, the message copied for you to paste unless
  the session was started on this result; else *Discuss the result* starts one in the planning
  copy with the message as its first message, and its link shows once it first waits for you.
  The card's *Discuss the result* opens the job's page where it stands.
- **The planning chat link**: paste the link of the conversation the ticket was planned in into the
  field *Planning chat link* (the ticket's page, under Planning's folded *First message*; or the
  job's page) and Save. For a job that works, has stopped or is ready, **Planning chat link…** in **Job ▾** opens
  the field beside the menu. There you also change the link or remove it. Escape closes the field, and so
  does leaving the job's page; both keep what you typed. Two kinds of link are kept: a `https://chatgpt.com/` conversation, and a
  Claude planner session `https://claude.ai/code/<session>` (the one its notification carries).
  Then *Open the conversation ↗* on the ticket's page (the running planner session's link first,
  else this one), and *Open the planning chat ↗* on the job's card and its page (in the same menu for a
  job that works or has stopped), take you back to it.

## 1. With ChatGPT, through the tunnel

ChatGPT runs in the browser, so it reaches your local factory through OpenAI's Secure MCP Tunnel:
a `tunnel-client` on your machine connects out to OpenAI and forwards ChatGPT's tool calls to
`127.0.0.1:8787`. There is no inbound port. ChatGPT's connector holds no secret: the tunnel
client's profile holds the MCP token in its MCP `url`, which `scripts/sf-tunnel.sh` sets on every
`run` (and `init`) through `sf mcp-url --write-profile`; the script itself never reads the token,
and the tunnel client's output passes through a filter that shows it as `<token>`.

Once, set it up as the [connection runbook](../runbooks/chatgpt-connection.md) describes:

1. Install `tunnel-client` v0.0.18.
2. In the OpenAI Platform: the Tunnels permission, a tunnel, its `tunnel_id`, and a runtime key.
3. Start `sf serve` (or `npm start`) once, so the MCP token exists. In the repository root:
   `scripts/sf-tunnel.sh init tunnel_<your id>` and
   `scripts/sf-tunnel.sh set-key` (a hidden prompt; the key goes to
   `~/.config/software-factory/tunnel-runtime.key`, mode 0600).
4. `scripts/sf-tunnel.sh check`: exit 0 means the client, the profile, the key file and the
   factory are fine.
5. In ChatGPT: a custom MCP connector "Software Factory", connection **Tunnel**, authentication
   **No authentication** (the token is in the tunnel's profile, not in ChatGPT); check that it
   lists the eight tools above.

After `sf mcp-url --rotate`, restart the tunnel (`npm run tunnel` again, or `sf up`): its `run`
writes the new token into the profile.

Then, for every ticket:

1. Start the factory with `npm start` (`sf up`): it runs the tunnel too. Its lines start with
   `tunnel | `.
2. On the dashboard press **New ticket**. The form is on the left and **What happens next** is on
   the right. Choose the workspace (`my-app`; the form starts on the one you last created a ticket
   in), then choose **Workflow**. The workspace's default is selected when available. The text below
   the choices says what the chosen workflow does and why another one is off. For
   this walkthrough choose one with an Implementer, such as **Classic**. **Key** is required
   (`APP-12` in this example). The factory fills in the workspace's next free key, and the hint says
   "This is the next free one." as long as that key stands there. A key you type stays, and the hint
   then says how a key looks. A key any Task file, archived Task file or job of the workspace still
   holds is refused under the key ("APP-12 exists: choose another key."), and your draft stays.
   Then a one-line **Title**; **What you want** in your words
   is optional and opens the conversation. Paste screenshots anywhere in the form if they help
   (Ctrl+V), drop them, or press **Choose files**: PNG, JPEG, WebP or GIF, up to 5 MB each, 10 at
   most. In a workspace whose `issue_import` is on ([Configuration](configuration.md)), the form
   shows **Jira issue** too: a typed issue is the ticket's key (Key hides), and clearing it shows an
   empty, required Key. **Fill from Jira** reads the issue through Claude Code and your Atlassian
   allowlist hook ("Reading the issue…", up to two minutes): an empty title gets the issue's title,
   and the issue's description and the comments that matter go after your words, marked as the
   issue's own text, with its Jira estimate for the create. The issue's images are listed by name
   with their links: paste them into the form yourself. An issue your hook or the workspace does not
   allow is refused with the reason. **Who plans it**: ChatGPT (in your browser) or Claude (a
   planner session on the factory, see section 2). The buttons stay at the lower edge of the form
   while the fields scroll, with a line beside them that says what they do and with the status of
   what you sent. **Create and plan** (Ctrl+Enter) creates the
   ticket (step 3) and does step 4 for you: a new tab opens the ChatGPT conversation with the first
   message filled in, and the dashboard shows the ticket's page once it is listed. (When the message
   is too long for a link, or the browser blocks the tab, the dashboard says so: open the
   conversation on the ticket's page, as in step 4.) **Create only** saves the ticket and goes back
   where you came from: then steps 3 and 4. **Cancel** goes back too; leaving the page with a draft
   asks "Discard this ticket?" first.

   If the workspace takes its plans from Jira, a workflow with an Implementer needs the Jira
   issue key. **Create and check** saves the issue as the plan, asks for a check and opens the
   ticket's page (see [A Jira issue as the plan](#a-jira-issue-as-the-plan)).

   For a workflow without an Implementer, fill in **Title**, **What you want** and **How you will
   see that it is done**. Use **Key** even in a workspace that takes its plans from Jira.
   **Create and start** (Ctrl+Enter) saves the Task and adds the ticket to the queue. The workspace's
   rules for checks, approval and holds decide when it can start. New ticket returns to the Board
   when it succeeds.
3. When you choose a planner, the factory writes a **skeleton** in `.software-factory/APP-12.md`
   with the front matter (`ticket`, `title`, `base`: the branch `origin/HEAD` points at, else
   `main`), a heading and `## Status: waiting for the Context owner`. Your words are kept apart
   (in the state directory) for the conversation. Its row appears in the board's Waiting column,
   under Drafts. If you choose a workflow other than the workspace's default, the skeleton names
   it in `workflow:`. That choice carries into the finished Task unless the planner writes a
   different one.
4. Open Drafts and click its row: the planned ticket's page opens and says "The plan has no text
   yet." Press **Plan ↗** beside it: a new tab opens ChatGPT with the first message filled in (the connector,
   `guide`, the ticket, the workspace, your words, the names of the images, and what to do). Press
   Enter if it is not sent by itself. (When the message is too long for a link, **Plan** copies it
   instead: paste it into a new ChatGPT conversation of the project.)
5. ChatGPT grills you on the ticket, by your installed grilling skill (the server's
   instructions carry it). It looks facts up itself in the repository (`read_file`, `search`) and
   the images (`read_attachment`), and asks you in rounds: numbered questions, each with its
   recommended answer ("yes" accepts it), only the decisions only you can make. When you confirm
   you agree, it writes the Task file over the skeleton with `write_task`. To skip the questions,
   say "just write it": it writes at once and lists the decisions it took without asking under
   "Decisions taken without asking" in the Task file. 60 seconds after its last write the factory
   runs the Task check by itself; ChatGPT reads it with `task_check`, fixes the blockers and
   majors, brings a `decision` finding back to you as one more round, and writes again (at most two
   automatic rounds, then it hands the open findings to you).
6. When ChatGPT says the Task file is ready, read it on the ticket's page (*Preview*, or *Edit* to
   change it; *Save* or Ctrl+S) and start it ([Running jobs](running-jobs.md)), or ask ChatGPT to
   add it to the queue.

ChatGPT is not involved after planning: the factory's own reviewers review the job.

## 2. With Claude Code (or another MCP client) on the local server

A local MCP client reaches the factory directly with the URL from `sf mcp-url`; no tunnel is
needed. For Claude Code, register the server once, from the repository root, with `sf serve`
started once before (it makes the token):

```sh
claude mcp add --transport http software-factory "$(factory/bin/sf mcp-url)"
```

or, with the token in a header instead of the path:

```sh
factory/bin/sf mcp-url --header        # prints the URL without the token, then the Authorization line
claude mcp add --transport http software-factory http://127.0.0.1:8787/mcp --header "Authorization: Bearer <the token it printed>"
```

Claude Code keeps the URL (or the header) in its own MCP settings: after `sf mcp-url --rotate`,
remove the server (`claude mcp remove software-factory`) and add it again with the new URL. Those
settings are `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when that is set, and its copies
in `backups/`) for the default (`local`) and the `user` scope, which every session the factory
starts may neither read nor write. Keep the name `software-factory`: every session the factory
starts denies the tools of the server of that name, so a server added in the `user` scope (which
loads into those sessions too) gives a job no way to the planning tools. Do not use
`--scope project`: it writes the URL with the token into `.mcp.json` of the current directory,
where a job working in that repository can read it. Run `sf mcp-url` and `claude mcp add` in your
own terminal, not through an agent's session, whose transcript would keep the URL.

`sf planner setup <workspace>` does this for a planning copy: a clone of the workspace's repository
in `~/planning/<workspace>` (`SF_PLANNING_DIR`), with the server registered for that folder only,
the factory's planning skill and `.claude/planning-copy.md` (README, The planning copy). Run
`sf planner trust <workspace>` once and accept Claude Code's trust dialog there. With
`SF_PLANNER_TRUST=auto` in the factory's configuration ([Configuration](configuration.md)), `sf
planner setup` accepts it for you. The copy is
read-only to the planner: its shell commands run in Claude Code's sandbox, and the factory's
secrets are denied to every tool. The planner writes only its prototypes, into
`<planning folder>/prototypes/<workspace>/<ticket>/`, and publishes none: Claude Code's artifacts
are off in the copy.
Your phone hears when the planner waits for you, or for a permission; a tap opens the session.
The board shows it too: while the planner of a ticket waits for your answer, its plan moves to
Answer, under Needs you, with "The planner asks" and **Answer**; your next message to the
planner takes it back. Both come from the copy's hooks: after an update of the factory, run `sf
planner setup <workspace>` again (it adds the hooks the update brings and keeps your own), then end
and reopen the planner sessions that are open, so they load them.

Then, with `sf serve` running, start from the dashboard:

1. In **New ticket** (section 1, step 2), choose a workflow with an Implementer, select **Claude**
   under **Who plans it**, then press **Create and plan**. The factory starts the planner session as
   `sf planner start my-app APP-12` does (The planning skill, below), and the dashboard shows the
   ticket's page. The workspace's planning copy must be set up and trusted first (`sf planner
   setup my-app`, then `sf planner trust my-app`); it plans on the base of its last `sf planner
   setup`, so run that again for a newer one. A ticket made with ChatGPT switches on its page:
   *Plan with: ChatGPT · Claude Code* in the Planning block (you can switch back the
   same way, even after the Task file is written). In a workspace switched on with `sf workspace
   auto-planner my-app on`, *Create only* with **Claude** does the same, so you can create the
   ticket from your phone and wait for its "planner waits for you" notification. Keep the page
   open until the toast says the planner started.
2. The Planning block shows the session: "Starting the planner in the planning copy of my-app…",
   then since when it runs, with **End**. Once the planner first waits for you, **Open the
   conversation ↗** in the block opens it on claude.ai; until then find it as "Planner my-app
   APP-12" in the Claude app. A refused start says why in the message at the top of the page, with
   the command to run, for example `sf planner trust my-app`. **Plan** starts it for a
   ticket made with *Create only*, after a refusal or after the session ended (a running
   session is kept, not started twice); it stands in the card at the top while the plan has no text,
   and in the block afterwards. While the planner of a draft waits for your answer, the card at the
   top has **Answer ↗**, which opens the session. **End** asks first, then ends it. The block also says
   what happens next: the planner's new version replaces the plan, and the factory checks it
   automatically when a check is due (with the workspace's automatic checks off: use **Check
   again**).
3. Or plan in a Claude Code session of your own: open the block's folded **First message**, which
   says "Or paste it into a Claude Code session that has the software-factory MCP server (see the
   planning guide)." under the message and its **Copy**. Paste it into a session (any directory). The message starts "Use the
   software-factory MCP server. Call guide." and names the ticket, the workspace and your words,
   as ChatGPT's does; it also lets Claude Code build a throwaway prototype (the prototype skill)
   outside the factory's worktrees when a design question is best settled by seeing it. The
   Implementer cannot read that prototype, so what you chose (structure, names, states) goes into
   the Task file.
4. It grills you on the plan, as in section 1 step 5: it looks facts up itself with `read_file`
   and `search` (or with its own tools, if the session runs in your checkout), asks in rounds of
   numbered questions with its recommended answers, and writes the Task file with `write_task`
   once you confirm you agree, or at once, with "Decisions taken without asking", when you say
   "just write it".
5. It waits for the automatic Task check with `task_check`, fixes what it finds, and tells you the
   Task file is ready.
6. You start the job, or let it `queue_add` the ticket. The Task check, Start and the jobs are the
   same whoever planned the ticket. In a workspace with `"auto_queue": true`
   ([Configuration](configuration.md)) a Task whose check ends ready, or that needs no check, joins
   the run queue by itself (the parts of one ticket in the order of their numbers), and the session
   tells you it is queued.

Without the dashboard, ask a session yourself to call `guide` first and to plan ticket `APP-12` in
workspace `my-app` with you: "Use the software-factory MCP server. Call guide, then plan APP-12 in
workspace my-app with me: …".

A Claude Code session that runs in the workspace's checkout may also simply write
`.software-factory/APP-12.md` itself with its file tools: that is the same as writing it by hand
(below). This is how a coordinating session works ([Ways of working](ways-of-working.md#3-with-a-coordinating-claude-code-session)).

### The planning skill

The factory ships its planning method as a Claude Code skill, `factory/skills/planning-tasks`: it
grills you; for what you will see, or a state model you reason about, it builds a throwaway
prototype, an HTML file you open from the ticket's page and try before anything is cut, and turns
your reactions into decisions;
then it cuts the work into slices by the slicing rules, has a sub-agent trace each slice through
the code before the slice's Task file is written, and fixes what the Task check finds until the
check is ready. It builds the prototypes with your installed `prototype` skill (`npx skills add`
installs it); without it, or for a ticket with nothing to see or reason about, it says why there
is none. To use it by hand:

1. Run `sf planner setup my-app`: it clones the repository into `~/planning/my-app`, registers the
   software-factory MCP server for that folder and installs the skill. The copy holds the
   repository's code and its `CLAUDE.md` files, never its Claude Code configuration: what it tracks
   under `.claude/` folders, and its `.mcp.json`, stay out, so none of its hooks, skills, agents or
   MCP servers run. Then run `sf planner trust my-app` once and accept Claude Code's trust dialog
   there. (With `SF_PLANNER_TRUST=auto`, the setup has accepted it for you.)
2. Start Claude Code there and send `/planning-tasks workspace my-app, ticket APP-12`, followed by
   your words, or the first message the ticket's page offers.

Or let the factory start that session: `sf planner start my-app APP-12` starts Claude Code in the
copy with Remote Control, as "Planner my-app APP-12", and sends it `/planning-tasks workspace
my-app, ticket APP-12`; open it in the Claude app or on claude.ai/code. One session runs per ticket,
it keeps running when `sf serve` restarts, and `sf planner stop my-app APP-12` ends it. The copy
must be trusted first (step 1; with `SF_PLANNER_TRUST=auto`, start accepts the dialog itself), and
its planning tools need `sf serve`.

## 3. New ticket on the dashboard, then plan on its page

New ticket writes a skeleton when you choose a planner. It writes the plan at creation when you
take it from Jira or supply the goal and outcome for a workflow without an Implementer. The
ticket's page shows its state once, at the top right (Draft, Answer while the planner waits for
you, Waiting or Not in the queue), and four steps, Draft, Checked, Waiting and Working: when the plan
was written, what the check said, its place in the global queue, and what it lands after. A draft
begins with a card that says what moves it on. From the page you can:

- **open a conversation**: on a draft without text, **Plan** in the card at the top (**Plan ↗** for
  ChatGPT); afterwards **Plan** in the Planning block. **Go on in ChatGPT ↗** in the card opens the
  conversation whose link you saved as the *Planning chat link*;
- **add screenshots**: the Screenshots card has one place for them, "Paste with Ctrl+V, drop one
  here, or choose a file". Ctrl+V works anywhere on the page, and **choose a file** opens the file
  picker: PNG, JPEG, WebP or GIF, at most 5 MB each and 10 for a ticket, named `1.png`, `2.png`, …
  A thumbnail opens the screenshot whole (Close or Esc closes it). They live in
  `.software-factory/APP-12/`. `sf attach my-app APP-12 shot.png` does the same from a terminal
  (`--remove 1.png` removes one);
- **write the plan yourself**: *Write it here* on a draft without text, or *Edit*: replace the
  skeleton with the whole Task file (front matter included), *Save* (Ctrl+S). Keep the `workflow:`
  line to keep that choice. A save that would overwrite a newer version (ChatGPT wrote meanwhile) is
  refused and your text is kept; *Reload* loads the plan as it is;
- **finish a draft**: when the plan has text and is still a draft, **It is ready: check it** saves it
  without its draft mark and asks for the plan check. Save or undo your changes in *Edit* first. If
  the draft waits for screenshots, or `sf serve` runs without plan checks, the card says so and
  offers *Edit*: remove the draft mark there and save;
- **check the plan**: **Check again** on the Plan check card (the Task check, below), also before
  the first check, once the plan is no draft;
- **start it**: **Start now…** in the header of a plan that is no draft asks first, then starts a job
  at once, in the queue or not. If the workspace requires your approval of a plan, an unapproved
  one is still refused;
- **queue it**: the step Waiting has **Add to queue** (no question asked; not for a draft) or
  **Remove from queue…** (asks first);
- **archive it**: the header's **Ticket ▾** menu has only **Archive…**, which asks first;
- **open the planner's prototypes**: the Planning block lists them, newest first; each opens
  full-screen in a new tab, on the phone too. A prototype runs in a sandbox: it can use nothing of
  the dashboard and loads nothing from the network;
- **look at the details**: the folded **Details** has the size, kind and points, the branch it
  starts from, the files it will change and the files the check expects (both by folder), what it
  lands after and what needs it, its History and the plan checks with their cost.

Refer to an image the Task needs with plain Markdown, the path relative to the Task file:
`![the export dialog after the error](APP-12/1.png)`. The Task check and the job get the images
the Task file refers to. A step that runs with skills before the first change sees them too.

### A Jira issue as the plan

A workspace can take its plans from Jira instead of a planner session. Opt in with the workspace's
workflow overlay (`workflows/<workspace>.yaml` in the settings folder) and an `issue_import` that is
on in `workspaces.json` ([Configuration](configuration.md)):

```yaml
schema_version: 1
extends: classic
planning:
  request:
    planning_source: jira   # planner, the default, when omitted
```

Workflow settings shows the source in the Request stage's details. If the overlay does not load,
the workspace plans with a planner session and the New ticket form says why.

In such a workspace, choose a workflow with an Implementer in **New ticket** and enter the Jira
issue key. **Create and check** reads the issue, saves it as the Task file, asks for a check and
opens the ticket's page. If you choose a workflow other than the workspace's default, the Task
names it in `workflow:`. The Task keeps the issue's text between two
`<!-- sf:jira-snapshot -->` lines and records its source, its revision and a hash of the copied
part, with the Jira estimate and its points. You may add notes after the copied part, other front
matter and images; a Save that changes the copied part, the title, the estimate or its points is
refused (`jira_plan_conflict`: restore the last imported Jira fields and try again).

To take the issue's changes, press **Refresh** on the ticket's Jira source card, or run
`sf plan refresh <workspace> <ticket>`. It prints `Jira plan refreshed.` or `Jira plan unchanged.`.
A change is a new revision: your notes, images and `workflow:` line stay, and the plan check and
your approval start over. Refresh refuses while a job of the ticket runs, when the workspace's
Jira site is no longer the saved one, and on a Task without a saved Jira source. With unsaved
edits on the page, Refresh keeps your text and shows the refreshed file in Preview. Save waits
for Reload, so copy your edits before reloading.

In **Settings** › **Workflows**, open the workspace's **default** workflow: choose its name under **Your
own**, or the workspace in its line under **Comes with the factory**. Its Workflow settings open, called
after both, "Classic in garden-app" for example. They have three views for planning and job settings. **Steps**
shows how a ticket reaches main in one workspace: a click on a step or on a value opens a form that
changes the model and the effort, whether an optional step, the plan check or the plan revision runs,
who checks a plan, in how many rounds it is revised, and what becomes of what a step of your own
finds. **Compare workspaces**, with two or more workspaces, has these values side by side; a click on
one opens the same form for its workspace. **YAML** has the workspace's file as text, for everything
else: the limits, the skills, who reviews. A change in any of the three goes into the file of the
workspace that it is made for, and nothing is written before **Save**.

### Settings all workspaces share

To set the plan check, the plan revision, the approval, the plan source, the budget of the rule files
([`rules_max_bytes`](configuration.md#coding-rules)), a step's model or a limit once for all
workspaces, choose **Shared settings** above the list on **Workflows**. The buttons, **YAML** view and **Save** work as for one workspace. The page says
before Save which workspaces a value reaches, and refuses a value that would break one of them.

The page writes `workflows/_shared.yaml` in the settings folder (`~/.config/software-factory`), which
you can also change by hand with any editor. The file extends a template and takes the fields of a
workspace's own file, except `limits.calibrated_budget`, a step's `preview`, `run_on` ([the tests on
GitHub's machines](tests-on-github.md)) and [a message after the merge](#a-message-after-the-merge),
which each workspace sets itself:

```yaml
schema_version: 1
extends: classic
planning:
  task_check:
    executor: both
steps:
  implement:
    model: claude-opus-5-5
```

- A workspace **without a settings file of its own** inherits the shared file as it is.
- To **change a field** for one workspace, give it `workflows/<workspace>.yaml` with
  `extends: shared` and only the fields that differ. Workflow settings starts such a file for you in
  its **YAML** view; it is written with your first change and **Save**.
- To **leave the shared file** for the default workflow, write `extends: classic` in the workspace's file.

A change takes effect without a restart: the planning settings the next time they are read (the
planner's skills in a planning copy at its next `sf planner setup`), the steps and the limits with the
next job started. A running job keeps the ones it started with. Workflow settings
names the file each value comes from. A mistake in the shared file stops
every workspace that uses it, so Save checks the default workflow of each. After a change by hand,
check them with `sf workflow validate <workspace>`. It checks the file as the start of a job does, with
the settings of your environment file. A file that passes can still give warnings, each on a line of
stderr that begins `warning: `: a workspace without a `test_command`, for example.

### A workflow of your own

A workspace can have several workflows. Each is a file, `workflows/<workspace>/<id>.yaml` in the
settings folder. Make it with **New workflow** on the page Workflows, or by hand. **New ticket** offers
them all.

For a second workflow with code, write only what is different. This one, `quick.yaml`, gives the
Implementer a low effort and leaves the Claude review out:

```yaml
schema_version: 1
extends: classic
steps:
  implement:
    effort: low
  claude_review: {enabled: false}
```

`extends` names a workflow that comes with the factory, `shared` for the settings of all
workspaces, or `default` for what a Task of this workspace gets when it names no workflow. The rest is
written as in the workspace's settings file. Only `planning` and `landing` stay there, because they are
the same for every workflow of the workspace.

With `extends: default` the workspace's own settings hold too: its limits, its models and the steps it
added. When you change them, the file follows at its next start. This is the first choice of **New
workflow**. Such a file cannot become the default, because it would then start from itself.

For work without code, write all the steps yourself: each reads with your skills, runs a command or
asks you, and nothing is changed or committed. Save this one as `quick-look.yaml`. The name of the file
is the `id` in it; `classic`, `shared` and `default` are taken. Both skills must be installed, and the second step
runs only when the first passes.

```yaml
schema_version: 1
id: quick-look
description: Read the repository and report what needs attention.
flow:
  id: readers
  kind: sequential
  children:
    - {id: first, action: skill, skills: [code-review]}
    - {id: second, action: skill, skills: [tdd], when: {result: first, status: pass}}
```

The optional `description:` is one line of up to 160 characters. **New ticket** shows it below
the choices while the workflow is chosen. If you leave it out, the form shows the enabled steps in
order, separated by commas. It uses their titles or IDs and shortens the list to 160 characters with
an ellipsis if needed. The same text says why a workflow that you cannot choose is off.

A step can run a command instead, whose text stands in `shell`:

```yaml
    - {id: links, action: run, shell: ./scripts/check-links.sh, timeout_ms: 120000}
```

- **Where it runs.** In the job's own copy of the repository, which it can read but not change, without
  network and without your keys. It ends after `timeout_ms`, or after 10 minutes without it.
- **What its end means.** Exit code 0 is a pass. Any other code is a failure, except those of a killed
  command (129 to 192): the workflow follows the step's failure transition, or the job waits for you.
  The step's last 40 lines stand on the job's page.
- **When nobody knows how it ended.** A command that was killed or reached its limit, or that a
  pause or a restart of the machine cut off, has no result. The job waits for you, also where the
  step has a failure transition. The factory never runs a command again by itself. **Retry** runs it
  again; when you know how it ended, **It passed** or **It failed** goes on from there instead.

A step can also ask you something, and the job waits for your answer:

```yaml
    - {id: enough, action: ask, text: "Is the first report enough to go on?"}
```

- **Answer** with **Yes** or **No** on the job's page, with words of your own if you like, or with
  `sf answer <workspace> <ticket> yes|no [text...]`. Nobody else answers for you.
- **What it means.** Yes is a pass. No is a failure: the workflow follows the step's failure
  transition, and without one the step asks again.

A question can offer what an earlier step proposed, for you to tick. Name that step in `choose`:

```yaml
    - {id: drafts, action: skill, skills: [code-review]}
    - {id: pick, action: ask, text: "Which drafts become tickets?", choose: drafts}
```

- **Which step.** One with `action: skill` that stands before the question in the same workflow. The
  file is refused when it names another one, or when another step than a question has `choose`.
- **What you can tick.** The comments of its last run that ask for a change, in their order. One that
  reads `D1. Keep one copy of the greeting · 3 points. The page and the card each hold their own.` shows
  its name, its title, its points and the sentence after them. Any other has its place in the list as its
  name. Without such a comment you get the question with **Yes** and **No**.
- **What the next step gets.** Your answer with the names of the ticked drafts on its first line, as in
  `D1, D3`, or `none`, and your words after it. [The three answers](when-a-job-stops.md#a-question-that-offers-drafts)
  are in the card of the question. What follows from them is up to your workflow.

It works the same in a question before or after Implement.

A completed workflow shows the last text that one of its steps left: a skill's summary, or the last
lines of a command, at most four. A failed step counts too, your answers do not.

Each step sees what the steps before it left: the latest result of each, with its summary and
comments, the exit code of a command, and your answer with your words. A skill reads it with the Task.
A command has it as JSON in `SF_STEP_RESULTS`, for example the summary of the step `route`:

```bash
printf %s "$SF_STEP_RESULTS" | jq -r '.[] | select(.step == "route") | .summary'
```

A command runs in `/bin/sh`. Its `echo` can change such a text, so print it with `printf`.

A command can leave files for the steps after it. Name them in `files`; the command writes them into
the folder `$SF_OUT`, and a later one reads them in `$SF_FILES`, in a folder with the step's name:

```yaml
    - {id: route, action: run, shell: './mission/route.sh > "$SF_OUT/route.txt"', files: [route.txt]}
    - {id: launch, action: run, shell: './mission/launch.sh "$SF_FILES/route/route.txt"'}
```

- **When they count.** After exit code 0 every file of the list must be there. Otherwise the step has
  failed, and the job's page says which file. What else the command writes there goes with the folder.
- **How many and how large.** Up to 20 files, each at most 10 MB, together at most 50 MB. A name may
  hold folders, as in `art/cover.png`; the factory makes them.
- **Where they stay.** In the job's own folder, as long as the job stands on the board or in the
  archive. When somebody changes one there, the next command does not start: the job waits for you,
  and Retry looks again.
- **How you see them.** The job's page shows a picture, a player for a sound (WAV, MP3 or Ogg) and the
  beginning of a text, each under its step, and **Download** beside every file. A click on the
  picture opens it in a new tab. After **Archive** the same stands in the results of the run: in
  **Stats**, under Tickets, a completed run has the link **View results**.

A step with skills can leave files too, for example a report. Name them in `files`, as for a command:

```yaml
    - {id: report, action: skill, skills: [code-review], files: [report.md]}
```

- **How it writes them.** The factory tells the step where they go. The step has the tools Write and
  Edit for that folder alone; it has no command line and changes nothing in the repository.
- **What it reads.** It reads the files that the steps before it left, also when it writes none itself.
  A step that writes does not read the `CLAUDE.md` of the repository.
- **What it cannot leave.** A file called `.env`, or one whose name begins with `.env.`.
- **The rest is as for a command:** how many and how large, where they stay and how you see them. When
  one is missing, the step has failed.

A step with skills can also judge what stands before it and send the work back until it is good
enough. With `findings: fail` it fails when it asks for a change, and a transition leads back:

```yaml
    - {id: report, action: skill, skills: [code-review]}
    - {id: judge, action: skill, skills: [tdd], findings: fail}
transitions:
  - {id: once_more, from: {node: judge, status: fail}, to: report, cap: 3}
```

- **What counts.** Every comment of the judge that asks for a change. Its other comments are advice:
  they stand on the job's page and send nothing back.
- **What the next round gets.** The step that runs again reads the judge's comments, as it reads
  what every step before it left.
- **When it ends.** `cap` says how often the work may go back. After that the job asks you whether the
  result is good enough. **Yes** goes on as if the judge had passed it. **No** sends the work back once
  more, and the job asks again at the next failure. Your words with either answer reach the steps after
  it. In a workflow that also changes code the job stops there instead, and you restart or abort it.
  When no transition leads back, the job waits for you after the first judgement, and **Retry** lets
  the step judge again.
- **Where you see it.** The page of the workflow says at the step that a comment asking for a change
  fails it. The value stands in the file alone; the settings have no control for it.

For any workflow of your own:

- **Check it** with `sf workflow validate <workspace> quick-look`. Each error names its line and what
  to write there. When it passes, the command prints the whole workflow of the job, with what the file
  extends and the workspace's settings that extend the file. It warns of a step of yours whose failure
  nothing handles: the job then waits for you.
  Without `quick-look` it checks the workspace's settings and all of its workflows.
- **Use it for one Task** by choosing **Quick look** in **New ticket** and pressing **Create and
  start** after you fill in the goal and outcome. For a Task you write by hand, put
  `workflow: quick-look` in its header. The steps then run as the file says. What the settings
  files change in the workspace's default workflow does not reach it.
- **Use it for the whole workspace** with **Make default** on the page **Workflows**, or by hand with
  `extends: quick-look` in `workflows/<workspace>.yaml`. That file can then change its steps, as it
  changes those of the classic workflow.

The plan check, the plan's approval and the messages after a landing always follow the workspace's
settings, so while those have an error no job starts. A job keeps the workflow it started with; a
Restart reads the file again.

### Skills for the plan check, the revision and the planner

The work before a job takes lists of your installed skills too, in the shared file or in a
workspace's own:

```yaml
planning:
  task_check:
    claude:
      skills: [tdd]
    codex:
      skills: []               # no skill
  plan_revision:
    skills: [tdd]
  planner_session:
    skills: [grilling, prototype]
```

- Without a list of yours the planner has the factory's own, `grilling` and `prototype`; both checkers
  and the revision have no skill ([The agents' skills](configuration.md#the-agents-skills)). The shared
  list replaces the factory's own whole, and a workspace's list replaces the shared one whole.
- **The planner in Claude Code** gets the workspace's list at the next `sf planner setup <workspace>`.
  A skill of your list that is not installed, or a settings file with a mistake, stops the setup before it
  changes anything. A skill of the factory's own list that is not installed is a warning, and the copy
  goes without it.
- **ChatGPT** serves every workspace through one endpoint, so it reads the shared file's list, never a
  workspace's; without one it has the skill of `SF_PLAN_SKILL`, else the factory's own list. A change
  reaches its next connection without a restart. With a mistake in the shared
  file it plans as without a list, and `sf serve` logs a warning.
- **The plan check and the revision** read the list and the skills when they start: one that runs keeps
  its own, the next one has the new ones. If a listed skill is no longer installed, the check or the
  revision fails and names it: install it, or take it out of the list.

Workflow settings shows each of these lists and where it comes from.

### A step of your own

Claude or Codex can read by a skill of your choice at two places: every change right after Implement,
before the reviews, and the Task with the code
[before the Implementer begins](#before-the-implementer-begins). For either one choose "Add a step"
right before or right after Implement in **Steps** in Workflow settings and pick a skill. For all
workspaces that use the shared settings, choose "Shared settings" in the page's picker first.

Or add the step to a workspace's file, or to the shared file for all workspaces:

```yaml
schema_version: 1
extends: classic
insert_after:
  - after: implement
    step:
      id: human_review
      executor: claude
      action: skill
      skills: [human-review]
      model: claude-opus-5-5
      effort: high
      findings: fix
```

`id` is a name of your choice. `skills` lists one or more installed skills (`sf skills` shows them).
Without `model` and `effort` the step uses the settings `SF_REVIEW_MODEL` and `SF_REVIEW_EFFORT`. It
has 10 minutes; set `timeout_ms` for another limit.

With `executor: codex` Codex reads instead of Claude. Its model and effort are then the ones of Codex:
leave both out to use `SF_CODEX_MODEL` and `SF_CODEX_EFFORT`. The job's page shows its tokens and no
price, and Stats counts them in no total. In a workflow of own steps alone every step with skills can
have either reader, but only Claude can leave files.

The step reads the version Implement ended with, in a session of its own, and changes nothing. It
does not run again after a Fix. What happens with its comments, of which at most 30 are kept:

- With `findings: fix`, also when you leave the line out, everything it asks to change goes to the
  Implementer as one Fix, and the reviews then read the fixed change. This Fix does not count toward the
  limit of the review rounds. Questions and ideas for later stay on the job's page.
- With `findings: comments` every comment stays on the job's page, and the reviews begin at once.

With either, a workflow file that gives the step `fix` a condition of its own is refused when that
condition could skip a Fix that is due, or could start one although the step asks for no change. The
first matters with `findings: comments` too: your message after a failure of the step begins a Fix.

Several steps can stand there, each as an entry of its own with `after: implement`. They read the same
version one after the other, in the order of the file, and each sees what the ones before it said. What all
of them ask to change goes to the Implementer in **one** Fix after the last of them, and then the reviews
begin. So a second step costs its own reading and no second turn of the Implementer. When one of them
fails, **Retry review** runs it again and the rest follow. A message goes to the Implementer together with
what the steps before it asked for, and the reviews follow without the step and those after it. With
several of them no other step may stand between Implement and Fix. The form adds each one behind the last,
and offers no second one where such another step stands.

A step there can also run a command or ask you something, written as in
[a workflow of your own](#a-workflow-of-your-own):

```yaml
insert_after:
  - after: implement
    step: {id: no_debugger, action: run, shell: "! git grep --untracked -n 'debugger;' -- src"}
  - after: implement
    step: {id: looks_right, action: ask, text: "Does the new page look right?"}
```

They stand in one row with the steps that read, in the order of the file. The command reads the changed
code and writes nothing. Exit code 0 and your **Yes** go on. When the command fails, or you say **No**, the
rest of the row still runs, and the Implementer gets the end of the output, or your question with your
words, in the same one Fix. After that Fix neither comes again, so what has to pass at the end belongs in
the tests. When nobody knows how a command ended, the job waits for you at `own_command_unknown`: **Retry**
runs it again, **It passed** and **It failed** say how it ended. At that stop and at a question a message
has to wait. You write, change and remove both in the file.

A workspace that uses the shared file can change the step for itself:

```yaml
schema_version: 1
extends: shared
steps:
  human_review:
    findings: comments
```

The step runs while the reviews are on (`SF_REVIEW=off` skips it). It comes in addition to the
reviews and replaces none of them. If it fails, the job stops at
`review_failed` ([When a job stops](when-a-job-stops.md#errors-of-the-reviewers)).

Not possible yet: a step at another place than before or after Implement or, for the plan, with the plan check
([A step that reads the plan](#a-step-that-reads-the-plan)); one that changes the code or the plan; and
another step after the job than the message below. A file that asks for one is refused when it is checked, and the message says what to
write instead.

#### Before the Implementer begins

With `insert_before` a step reads the Task, its pictures and the code as they stand before the first
change:

```yaml
schema_version: 1
extends: classic
insert_before:
  - before: implement
    step:
      id: look_first
      executor: claude
      action: skill
      skills: [codebase-design]
```

`before` is always `implement`, and the step takes the fields of the example above. Several steps read
one after the other in the order of the file, and each sees what the ones before it found. What becomes
of its comments:

- With `findings: comments`, also when you leave the line out, its summary and its comments go to the
  Implementer with the first prompt. They stay on the job's page too.
- With `findings: fail` a comment that asks for a change stops the job before the first change.
  **Retry** lets the step read again. When the Task itself has to change, abort the job, change the
  Task and start it again.

The job shows these steps by their names until the Implementer begins. Until then you can pause, resume,
abort and restart it, and a message has to wait. When a step fails, the job stops at `own_step_failed`,
and **Retry** runs it again. These steps run with the reviews off too; `optional: true` with
`enabled: false` switches one off. Workflow settings adds a step that reads, as the last one before
Implement, and changes and removes it there. A command and a question you write and change in the file.

A step there can also run a command or ask you something, written as in
[a workflow of your own](#a-workflow-of-your-own):

```yaml
insert_before:
  - before: implement
    step: {id: old_theme, action: run, shell: "git grep -n legacyTheme -- src || true"}
  - before: implement
    step: {id: how_much, action: ask, text: "The step old_theme lists what is left. Change all of it in this ticket?"}
```

They run in the order of the file, together with the steps that read. The Implementer begins after exit
code 0 and after your **Yes**. Its first prompt has the end of what the command printed, the question and
your answer with your words. When a command fails, the job stops before the first change, and **Retry**
runs it again. After a **No** the job keeps waiting at the question: answer **Yes** when the work may
begin, or abort the job.

#### A message after the merge

A workspace can tell a chat of every change that is merged. Add the message to the workspace's own file;
the shared file cannot hold one:

```yaml
schema_version: 1
extends: shared
insert_after:
  - after: merge
    step:
      id: tell_team
      executor: builtin
      action: message
      to: SF_TEAM_SECRET
      text: "{ticket} is merged: {title} {link}"
```

Put the address in `secrets.env` under the name that `to` gives. The workflow file holds only the
name. The first of `secrets.env` and `machine.env` that has the name counts. When `SF_ENV_FILE`
names a file, only that one does.

```sh
SF_TEAM_SECRET=https://…
```

It is the `https` address that a chat such as Slack gives for incoming messages. Choose any name that
begins with `SF_` and ends with `_SECRET`, in capital letters, digits and `_`. The line counts at once,
without a restart. While it is missing, `sf workflow validate` and the Stream of each new job warn you.

`text` has 1 to 2,000 characters. The factory replaces three words in it: `{ticket}`, `{title}` (the
Task's) and `{link}` (the pull request's address; nothing when it knows none). Give each message an `id`
of its own to send several; they go out in the file's order.

A message goes out when the merged job goes to the archive:

- At once after an automatic landing and after **Merged — archive** (**Archive as merged…** on a job that is
  ready or pushed).
- At most ten minutes after any other merge, with the **Merge** button or at your Git host, because the
  factory looks for merged jobs every ten minutes. After a squash merge without a token for the Git host
  it finds the merge only when the commit names the ticket and changes a file of the job; otherwise
  choose **Archive as merged…**, or **Merged — archive** on a handed-over job.
- Not after an Archive, a Restart or a Reset without a merge, and not for what was in the archive before
  you added the message.

A message that does not get through is tried again after five minutes and once more fifteen minutes later.
Then you get a notification with the reason, as the workspace's `notify` setting has it. A message holds
nothing: the job is in the archive either way. In rare cases one arrives twice, for example when the chat
took it but did not answer within ten seconds.

#### A step that reads the plan

Claude or, with `executor: codex`, Codex can also read the plan itself by a skill of your choice, before
the job starts. Add the step to a workspace's file, or to the shared file for all workspaces:

```yaml
schema_version: 1
extends: shared
insert_after:
  - after: task_check
    step:
      id: plan_security
      executor: claude
      action: skill
      skills: [security-audit]
      findings: fix
```

Whenever the plan check runs, the step reads the same plan at the same time, in a session of its own that
changes nothing. Without `model` and `effort` it has those of its reader's plan check. It has 10 minutes; set
`timeout_ms` for another limit. At most 30 of its findings are kept. You can add several such steps, and a
workspace can change one of the shared file under `steps`, by its `id`.

What happens with its findings:

- With `findings: fix`, also when you leave the line out, they join the findings of the plan check, each with
  the step's name in front ("Plan security: …"). A blocker or a major holds the start as one of the plan check
  does, and the plan revision answers it where it is on.
- With `findings: comments` they stand only on the ticket's page and in the output of `sf check-task`. They
  hold nothing.

If a step with `findings: fix` fails, for example at its time limit, the whole plan check has failed: a ticket
in the queue waits and is checked again, up to three times. A plan that is not ready anyway stays not ready.
A step with `findings: comments` that fails holds nothing.

Three things to know:

- Every step is one more session at every check of every version of a plan.
- A plan that needs no plan check starts without the step. The ticket's page then says that the step has not
  read this plan. `check: required` in the plan's front matter makes the start from the queue wait for both.
- `sf queue force` and **Start now…** go past the step as they go past the plan check.

### The form of a merge request

A workspace can have its own title and its own headings for the text of its merge requests, which is also
the message of the commit. A whole file:

```yaml
schema_version: 1
extends: shared
steps:
  mr_text:
    title: "{ticket} | {summary}"
    template: |
      ## What changes
      One short paragraph for a colleague who does not know the ticket.

      ## How it was checked
      The checks by hand, if there were any.
      {checks}
```

- **`title`** is one line of at most 128 characters. `{summary}` stands in it once. `{ticket}` and
  `{type}` (`feat`, `fix`, `docs` and so on) may stand in it once each. Leave {ticket} in the title: the
  factory finds a merge that somebody squashed by hand only when the commit's message names the ticket.
- **`template`** is Markdown of at most 16 KiB with 1 to 16 different `##` headings. Say under each heading
  what belongs there: the Implementer reads it and writes the text.
- **`{checks}`** is the place where the factory lists the results of your `test_command` and your
  `e2e_command`, as a part `### Checks` at the end of that section. It stands once, on a line of its own
  under a `##` heading. Without that line the text has no such part, and the results stand only on the
  job's page.

Each of the two fields is taken from the workspace's file, else from the shared one, else from the factory
(its workflow `classic` states neither). A workspace without a `template` keeps the
[factory's headings](review-and-merge.md#editing-the-mr-text), with the results under `## Testing`.

A text must then have:

- a title of that form, with at most 72 characters and no period at the end;
- exactly the `##` headings of your template, in their order, and no other. Under a heading
  `## Testing` a line that claims a check by hand as done is refused, as in the factory's form.

The Merge request screen, Save and the push check the text against the same form. A job keeps the form it
started with, so a change of the file counts from the next job on.

## 4. Writing the Task file by hand

The Task file is a plain Markdown file; write it with any editor, in the checkout:

```sh
mkdir -p ~/work/my-app/.software-factory
$EDITOR ~/work/my-app/.software-factory/APP-12.md
```

The factory adds `.software-factory/` to the checkout's `.git/info/exclude` when it first writes
there (on `write_task` or New ticket); when you create the folder yourself, add the line
`.software-factory/` to `.git/info/exclude` (or your `.gitignore`) so the Task files never show up
as changes. A file written outside the factory is checked by the automatic Task check too (`sf
serve` watches the folder) and shows on the board at the next refresh.

A complete example:

```markdown
---
ticket: APP-12
title: Export the report as CSV
base: main
scope: [src/export/**, src/report/ReportPage.tsx, test/export.test.ts, README.md]
lands_after: [APP-11]
---

# APP-12: Export the report as CSV

Add an "Export CSV" button to the report page that downloads the visible rows as CSV.

- Columns in the order of the table; header row with the column titles.
- Dates as ISO 8601 (`YYYY-MM-DD`), numbers without thousands separators.
- Use the existing `downloadFile` helper in `src/export/download.ts`; no new dependency.
- Out of scope: Excel export, server-side export.

Acceptance: the button downloads `report-<date>.csv`; `npm test` passes with the new tests.

## Files

- Create `src/export/csv.ts`: the row-to-CSV conversion (quoting per RFC 4180).
- Modify `src/report/ReportPage.tsx`: the button.
- Create `test/export.test.ts`: quoting, dates, empty table.
- Modify `README.md`: one line under Features.

## Review brief

Check the quoting of commas, quotes and newlines in cells against RFC 4180, and that the dates use
the report's time zone, not the browser's. We reuse `downloadFile` because it already handles the
Safari case; a new dependency would need a security review.
```

## What makes a good Task file

The Task file is everything the Implementer and the reviewers know about the ticket. Nobody can
ask you a question between Start and your own review, so leave no decision open.

- **The front matter** (all keys: [Configuration](configuration.md#the-task-files-front-matter)):
  `ticket`, `title` and `base` are required; `scope`, `may_touch`, `lands_after` and `check` are
  optional but worth it. Add `important: true` only for a ticket you call important: none of the
  three loop limits (`SF_MAX_ITERATIONS`, `SF_GATE_MAX_ROUNDS`, the gate's token budget) then stops
  its job, so a reviewer that keeps finding new things costs rounds until churn, a dispute, the turn
  limit, failed tests, a failure, a usage limit or you stop it.
- **The task**: what to build, where, the decisions made in planning and why, the acceptance
  criteria, and what is out of scope. Reference the repository's standards by path instead of
  copying them; the coding rules reach the agents by themselves.
- **`## Files`**: each file the ticket creates, modifies or deletes, tests and docs included.
- **`scope:`**: the same files (or globs) in the front matter. A change outside it must be justified
  to a reviewer, or it becomes a fix item, so the job does not wander. Without `scope` nothing is
  checked.
- **`may_touch:`**: the sensitive files the ticket may change on purpose (`package.json`, a
  lockfile, CI configuration). Without it, a change to one must be accepted by a reviewer.
- **`## Review brief`**: what the reviewers must check and why the plan's decisions were made.
  You are not there when they review; the brief is your voice. The Implementer reads it too, so
  write checks and reasons, not instructions.
- **`lands_after:`**: the tickets this one needs done first (`APP-11`, or `my-api/API-7` in
  another workspace): merged, or completed by a workflow that changes nothing. The queue waits for them; when the ticket needs their code, give it
  `builds_on:` (a ticket of the same workspace) or wait for the merge.
- **Size**: cut a solution into slices by kind of change: mechanical, preparation, change (the
  thinnest working path, then one axis of widening per slice), the switch, cleanup. A change or
  switch slice aims at about 400 changed lines, tests included, and 10 files, and up to about 600
  lines needs no reason; one larger than that is cut again. The other kinds
  have no limit but hold only their kind. Prefer slices that start from the base branch and can
  merge in any order; use `builds_on:` and `lands_after` only when a slice needs another's code or
  must not merge first. Slices that need each other's code are built in a row, each with
  `builds_on:` naming the one before it, and submitted one at a time, each once the one before it
  is merged. The method is the Handbook's `## Slicing a solution`.
- **Lean**: about 800 words for a change under 300 lines, 1,200 words up to 1,000 lines; split
  anything larger. A lean Task holds the goal and agreed basis, the decisions, the behaviour as
  outcomes, what is out of scope, the tests as cases, the acceptance, `scope:` and a Review brief.
  No pseudo-code: name the files and the interfaces the plan decides on, never the statements.
  Product tickets carry `check: required`.
- **Never write a `## Fix N` section**: those are the factory's.

### A Task without code

A Task whose workflow changes no file ([A workflow of your own](#a-workflow-of-your-own)) needs three
things: the front matter, the goal, and the outcome, which is how you will see from the steps' answers
that the goal is reached. Every step of the workflow reads the whole Task.

**New ticket** writes this Task for you from the title, goal and outcome. If you add screenshots,
the Task stays a draft until the form uploads them all and saves their links. If an upload or
the save fails, add the missing screenshots and links on the ticket's page. Remove
`## Status: draft` and save before adding the ticket to the queue.

```markdown
---
ticket: APP-14
title: Say whether the README still fits the command line
base: main
workflow: quick-look
---

## Goal

A newcomer can follow README.md. Compare the commands it names with those in `src/cli.ts`.

## Outcome

The answer lists each command that README.md names and the program does not have, or says that there
is none.
```

## A follow-up to an open merge request

When a merge request is already open (review comments to address, a small extension) and the
follow-up belongs in it, not in a second merge request on top, set `base:` to the merge request's
target and `continues:` to its branch:

```markdown
---
ticket: APP-13
title: Address the review of the CSV export
base: main
continues: APP-12-export-the-report-as-csv
---
```

The job starts from `origin/APP-12-export-the-report-as-csv` on a branch of its own (your checkout
can keep that branch checked out). At Clean its commit is rebased onto the branch as origin has it
then, and Approve pushes it onto that branch, a fast-forward, never forced; the job's own branch is
not pushed. The same merge request shows the change, its title and description unchanged; `sf mr
create` reuses it. If someone pushed to the branch after the preparation, the push is refused
(`mr_push_failed`): Restart with *Keep the files* (`sf restart my-app APP-12 --keep-files`) prepares
the commit again on the new tip. `continues` must differ from `base` and must not be `main` or
`master`.

## The Task check

The Task check (`sf check-task`; on the dashboard *Check*, and *Check again* on the ticket page's
**Plan check** card) reads the Task file before Start with a fresh, read-only Claude session that sees only the
Task file, its images, the Task files of the tickets it builds on (`builds_on`) and the repository
at the Task's `base` (once the ticket it builds on has a prepared commit: at that commit, in place
of those Task files), in a temporary checkout of its own: never your conversation, the jobs or any
other Task file. It only advises: Start always works.

**What it checks.** It first paraphrases the Task in its own words (read it: a wrong paraphrase is a
finding of its own), then lists findings, each with a kind and a severity:

| Kind | Meaning |
| --- | --- |
| `decision` | a choice the Implementer would have to make, or a product decision no decision document covers (below) |
| `contradiction` | a claim about the code that the code contradicts, with its `path:line`, or a contradiction with a decision document, with its `<path>#<heading>` and the sentence quoted (always a blocker) |
| `missing` | a file, test or acceptance criterion the goal needs and the Task does not name |
| `overreach` | a part the goal does not need |
| `unclear` | a passage that can be read two ways |

and the files it expects to change. For a [Task without code](#a-task-without-code) it asks for no
files and no tests; it looks for the goal, for the outcome and for what a step would have to guess.
A Task whose workflow cannot be used fails the check at once, with the reason, because no job of it
could start.

With a `scope`, an expected file outside it is a `missing`
major finding, and a scope entry no expected file matches is an `overreach` nit.

**The size of a slice.** For a Task of `kind: change` (or no `kind`) or `kind: switch`, more
expected files than the workspace's `slice.change_max_files` in
[`norms.json`](configuration.md#norms-normsjson) (10 by default) is an `overreach` major at "slice
norm": cut the Task again along the next axis (the Handbook's *Slicing a solution*). When the
Task says under a `## Why whole` heading why it is only safe whole, it is a nit instead: get
your agreement to keep it whole. `mechanical`, `preparation` and `cleanup` Tasks have no limit.
A `part_of`, `slice` or `kind` value that is not valid is an `unclear` nit at "front matter".

**The decision documents.** What was decided about your product (its concepts, its domain rules,
its architecture) lives in documents the coding rules do not cover: the glossary, the decision
records (ADRs), the terminology and architecture pages. Which files those are is the
`decision_docs` list of `norms.json` in the configuration directory (`sf norms <workspace>` shows
it; [Configuration](configuration.md#norms-normsjson) describes the file). The rule is "cite or ask":

- The planner reads them with the project documentation and names in the Task the ones the plan
  relies on.
- The Task check gets their list (the tracked files that match, at the Task's base; paths and
  sizes, at most 60) and reads the glossary, the terminology pages and the records that bear on
  the Task. A Task that contradicts one is a `contradiction` blocker quoting the sentence; a Task
  that decides something of the product no document covers (a concept's name or meaning, a domain
  rule, what the user sees or may do) is a `decision` finding, which comes back to you.
- Both reviewers get the list as it is in the job's worktree. An item that conflicts with a
  document begins `Decision:` and quotes it; a product question no document answers is never a
  fix item: the verdict's summary carries it on a `For the user:` line, which you read in the
  review entry of the job page.

A workspace whose globs match no file gets none of this: its prompts are as they were.

**Verdicts.**

| Verdict | Meaning |
| --- | --- |
| `ready` | no blocker or major finding |
| `not_ready` | at least one blocker or major finding ("not ready: N blocker, M major") |
| `failed` | the check could not run or gave no valid answer; never counts as ready |
| `none` (MCP) / "not checked" | no check counts for the current inputs |
| "check not needed" | no check counts, and the Task needs none (below) |

A check belongs to the Task file, its images, the Task files it builds on and any prepared commit
it reads. A change to any of these makes the check **stale** ("· stale" on the card). So does a new
prepared commit to build on. If the Task runs a workspace's own workflow, the check also belongs to
that workflow file, any workspace settings that extend it and the shared settings if it extends `shared`.
One that extends `default` adds every file that makes the default: the workspace's settings, the
workflow they extend and the shared settings where they count.
Any edit to those files makes the check stale, even a comment. So does a missing or unreadable file. After a
workflow change, an automatic check reads the whole plan. Approval belongs to the saved Task text.

**Where it pays.** A small, well-scoped Task starts without a check. A Task needs one when its
front matter says `check: required` (any value but `skip` counts as required), when it has no
`scope`, more than 10 scope entries, a glob in `scope`, a `lands_after` ticket of another
workspace, or more than 1,200 words (the whole file, front matter included); `check: skip` never
needs one. Any other Task is not needed: `write_task` answers `not_needed` with the reason, the
card says "check not needed" (the reason on hover), the page "Plan check not needed: <reason>",
and the queue starts it without a check. Write lean Task files (above) and most tickets start this
way; product tickets carry `check: required`. Check by hand still runs, and its verdict counts.
The Plan check card shows the ticket's rounds and their cost ("N rounds · $X"), and Stats shows
them per job (the Plan column) and the rounds per ticket of the plan check.

**When it runs.** `sf serve` runs it by itself 60 seconds after the last change of a Task file
(written by `write_task`, saved on the page, or changed on disk), and when a ticket without a check
is added to the queue or, already queued, has nothing else left to wait for, unless
`SF_TASK_CHECK_AUTO=off`. A workflow edit alone sends no notice to an open page and schedules no
check. The next read sees whether the check counts. The next eligible queue pass asks for a check
with the usual delay. The check does not run for a draft, for a Task that needs no check (above),
for a Task whose check still counts, or while a job of the ticket runs. Two exceptions, for a ticket in
the queue (not forced): a failed check is tried again by itself every 15 minutes, up to 3 times, and
notified only after the last; a `not_ready` check is checked again when a commit on the base
changes a path in its `scope` or `may_touch` (any path
without either), and that re-check, if still not ready, is not notified again. Outside the queue,
press Check to run a failed one again. `SF_TASK_CHECK_PARALLEL` (default 1) checks run at once. You can always run it:

```sh
sf check-task my-app APP-12   # prints the paraphrase, the findings by severity, the files, the verdict
```

or press *Check* in the card's ⋯ menu or *Check again* on the page. A check that ends
`not_ready` or `failed` by itself is notified ("APP-12: plan not ready"). It uses
`SF_REVIEW_MODEL` and at most `SF_TASK_CHECK_MAX_TURNS` steps, or as many as
`planning.task_check.claude.max_turns` says in the workspace's or the shared workflow file; the page
says "About $0.50".
`sf check-task` exits 0 when the check ran (ready or not) and 1 when it failed.

**How it gates the queue.** The queue starts a queued ticket only when a check that counts is
`ready`, or when the Task needs no check and no check counts. A manual check that still counts can
hold the queue too. Otherwise the card says why ("plan not ready: 1 blocker, 2 major",
"plan check failed", "plan being checked", "plan not checked") and the queue tries the next entry.
To start it anyway:

```sh
sf queue force my-app APP-12
```

The entry then starts whatever its check says, for any later version of the Task file too, until
it leaves the queue. Start by hand (*Start now…* on its Waiting row, `sf start`) is never held by
the check; its confirmation only says "Task check: not ready …".

**How a returned plan is revised.** Where the plan revision is on (`planning.plan_revision` in a settings
file, or **Plan revision** in Workflow settings), a queued ticket whose check says `not_ready` is revised by
Codex, and the new text is checked again, for as many rounds as `rounds` says. A plan that you approved is
never revised. Blockers and majors left after the last round come to you as a question; with `force_majors` in
the workspace's `plan_revision` in `workspaces.json`, a plan that has only majors left starts anyway.

Codex returns the whole Task file. The lines of a decisions section then stay as they are, and so does each
list item or paragraph that holds a quotation or a word of approval. A workspace, or the shared settings, can
choose that Codex changes only what a finding names:

```yaml
planning:
  plan_revision:
    targeted: true
```

- Each change then names the findings it answers, and each finding gets an answer: fixed, dropped because it
  does not hold, or waiting for a person. All other lines stay as they are.
- A choice that is missing gets its answer from the first of these that settles it: a recorded rule (an ADR,
  the handbook, your rules and those of the repository, for the factory's dashboard its design rules), the
  picture of the Task, what the product does today. That holds also for what you see or do. The choice goes
  into the list "Decisions taken without asking", with its reason and the place that the answer comes from.
- While the last word on the text is the planner's, the items of that list can change. Another decision can
  change where it goes against a recorded rule, so far that it agrees with the rule. The list then gets an item
  that says what is decided now and which rule the old decision went against. An answer without that is refused.
- What you decided stays word for word: a decision that says that the user or the owner decided, said,
  answered, wanted, chose, agreed or confirmed it, or that names their yes. So does each list item or paragraph
  with a word of approval, waiver or grant, and each heading of a decisions section. A quotation alone
  protects nothing there. Nothing is added to such an item or paragraph either: an answer that puts a line into
  one is refused. A clarification gets an item or a paragraph of its own.
- After your own save on the ticket's page all lines of the decisions sections stay as they are, and each list
  item or paragraph with a quotation or a word of approval. A Task that no planner wrote with `write_task` only
  gets lines added. In both, nothing is added to an item or a paragraph of the decisions sections, or to one
  with a word of approval, waiver or grant: a clarification gets an item or a paragraph of its own. A missing
  choice can be added in both.
- A file that a finding names as missing goes into `scope`, when it is an exact path and not a sensitive one.
  An entry that a finding calls unneeded goes out, but never the last one from before. The list has to stand
  on one line, `scope: [a, b]`, and a Task that no planner wrote with `write_task` keeps its list.
- A finding waits when its answer can lose or delete data, touches security, permissions or money, changes the
  steps of a workflow or who reviews and decides, or splits the Task. It also waits when recorded rules
  contradict each other, when none of the three sources settles the question, and when it needs a change of a
  line that has to stay or of another line of the front matter. If it is a blocker or a major, the plan waits
  with it: no revision and no automatic check of that text starts. The queue says what is to decide ("plan
  needs you: [major] …"), and one question about it is asked.
- The plan goes on when its text changes, when you start it anyway (**Start now…** or `sf queue force`), or
  when a check that you start finds the same text ready. An answer to the question alone does not move it.
- The check after such a revision reads only the changes and the earlier findings, under the conditions of
  [`SF_TASK_CHECK_FOLLOW_UP`](configuration.md). It costs less, and a gap in a line that did not change can be
  seen later. After any other revision the whole plan is read again.

The details: [Task check](../../factory/README.md#task-check) and
[Ticket images](../../factory/README.md#ticket-images).

Next: [Running jobs](running-jobs.md).
