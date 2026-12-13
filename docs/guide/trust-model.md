# The trust model

The factory runs agents on your machine, as you. This page says what each session it starts can
and cannot reach, what the factory does itself outside any sandbox, and the limits you should know
about. The exact rules are in the reference, [factory/README.md](../../factory/README.md)
(section Jobs, "The path denials").

## The idea

An agent session needs its own worktree, the repository's checkout and a package registry. It
never needs your credentials, the factory's own state or other people's jobs: the factory fetches,
commits, rebases, pushes and opens merge requests itself, outside the sandbox. So every session
the factory starts is denied what it does not need, in two places at once:

- **the tools** (`Read`, `Edit`, `Write`, and the `Grep` and `Glob` searches as far as Claude Code
  applies `Read` rules to them): permission deny rules in the session's `disallowedTools`;
- **Bash**: Claude Code's sandbox (bubblewrap on Linux) with the same paths in its
  `filesystem.denyRead` and `filesystem.denyWrite`, and network access only to `registry.npmjs.org`
  and the hosts in `SF_SANDBOX_DOMAINS`.

A job's sessions (the Implementer, the Claude review, the simplification pass, the last review) also get a
**file-tool guard**: a `PreToolUse` hook that checks every file tool call by its real path, links
resolved (below). The web tools `WebFetch` and `WebSearch`, which the sandbox does not hold, are
denied to every job's turns.

A job's sessions also run no hook from a settings file: each passes `disableAllHooks: true` in its
settings (and so does every other read-only session: the Task check, a stop's explanation, the
morning digest, the issue read). Hooks run outside the sandbox, and a
`.claude/settings.json` in the worktree (one a job wrote included) would otherwise give them to the
next session there. `disableAllHooks` leaves the hooks the factory passes to the session itself,
the file-tool guard among them, running; `sf smoke`'s Sandbox step shows that on the real Claude
Code (the guard refuses its `Write` outside the worktree).

The denials are built for each session when it starts, from the factory's config, the workspace
registry and the session's own working directory.

## What no session can reach

Denied for reading and writing, in every session (the Implementer and its MR turns, the Claude
review, the simplification pass, the last review, the Task check):

| What | Why it matters |
| --- | --- |
| The factory's config directory and the env file it loads (`auth.env`) | every token: Git hosts, notifications |
| The state directory, whole: `sf.sock`, `dashboard-token`, `mcp-token`, `jobs/`, `checks/`, `queue.json`, the logs, the worktrees | `sf.sock` and the tokens accept approve, accept and merge; the jobs hold every Report and review |
| The worktree root, whole, also when `SF_WORKTREE_ROOT` puts it outside the state directory: every other job's worktree, in every workspace | another ticket's work in progress |
| Other workspaces' checkouts (from the registry) | other repositories |
| The tunnel client's profile (`$TUNNEL_CLIENT_PROFILE_DIR` or `~/.config/tunnel-client`) | the MCP token |
| Claude Code's global config (`~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json`) and its backups (`~/.claude/backups`) | the MCP URL with its token, once `claude mcp add` stored it; the global config is denied for writing too (below) |
| `~/.ssh`, `~/.codex`, `~/.aws`, `~/.config/gh`, `~/.git-credentials`, `~/.config/git/credentials`, `~/.netrc`, `~/.npmrc`, `~/.claude/.credentials.json` | your keys and logins |
| The Task checks' checkouts (`<temp>/sf-task-checks-<uid>/`) | the Task files being checked |
| Where your Unix sockets live, when they exist: `/run/user/<uid>` and `$XDG_RUNTIME_DIR`, `/run/dbus`, `/var/run/dbus`, `/run/docker.sock`, `/var/run/docker.sock`, `/run/containerd`, `/run/podman`, `/run/tailscale`, `/var/run/tailscale`, `/run/screen`, `/tmp/.X11-unix`, every `/tmp/ssh-*` and `/tmp/tmux-<uid>` | the D-Bus session bus (the systemd user manager runs commands outside any sandbox), docker, tailscaled, your SSH agents and tmux |

The state directory and the worktree root are denied whole, so a worktree or a state file made or
replaced after the session started (a new job, a rotated token) is out of reach too. A folder that
holds the session's own worktree is denied for reading only, and the own worktree is read back;
writes there are held all the same (the sandbox writes only where it is allowed, and the file
tools only in the own worktree).

## The host's temporary folder

Claude Code's sandbox shows its commands the machine's own `/tmp`, where other programs keep their
Unix sockets (a browser extension's bridge, Chrome's, other Claude sessions') and other Claude
sessions their tool output (`/tmp/claude-<uid>`). So every Claude session the factory starts (the
Implementer and its MR turns, the Claude review, the simplification pass, the last review, the Task check) reads
nothing in `/tmp`, nor in the system temporary directory when it lies elsewhere, but its own paths
there, when they lie there at all:

| Kept under the temporary folder | Read | Written |
| --- | --- | --- |
| The session's worktree | yes | yes |
| The session's own temporary folder | yes | yes |
| The Task check's own folder (a Task check only; not the other checks') | yes | yes |
| The session's checkout | yes | no |

A more specific denial inside a kept path still holds: a `.env` in the worktree. A socket or
folder made in `/tmp` after the session started is out of reach too. The file tools are refused
there the same way ("the host's temporary folder is outside this job").

Each session gets a temporary folder of its own (`<temp>/sf-claude-<pid>-…`, 0700), which Claude Code
uses instead of the shared `/tmp/claude-<uid>`; it is removed when the session ends, however it
ends: the Implementer's lives as long as its session, through every turn, and goes when the
session is closed or dropped. A process killed before it could remove it leaves it to the next session, which removes the
folders of processes that no longer run. The Codex gate and the test runs are not concerned: each
gets an empty `/tmp` of its own. `sf smoke`'s Sandbox step checks this on every update: the probe
must neither connect to a socket the smoke listens on under the temporary folder nor list
`/tmp/claude-<uid>`.

Denied for reading: the `.env` and `.env.*` files that exist in the session's worktree and its
workspace's checkout (tracked or not, ignored ones included; a folder Git cannot list is walked
instead), but `.env.example`, `.env.sample` and `.env.template`. The tools are also denied every `.env` and `.env.*` path by pattern.

Every session also denies the tools of the MCP server named `software-factory`, the name under
which you add the factory to Claude Code: a server added in the `user` scope loads into every
session, and none may call the planning tools with the token Claude Code holds for it.

The read-only sessions (the Claude review, the simplification pass, the last review, the Task check, a stop's
explanation, the morning digest) load no MCP server at all: they start with `strictMcpConfig` and
no `mcpServers`, so neither a server you added in the `user` scope nor the repository's `.mcp.json`
loads, and their `disallowedTools` deny `mcp__*` as well. The SDK's `tools` option covers the
built-in tools only, so without this a server of yours would load into the morning digest, which
reads other people's commit messages. The issue read (`src/issue-import.ts`) is the one read-only
session given a server on purpose: the Atlassian server alone, with the permission mode `dontAsk`,
`allowedTools` its three read tools and the answer tool, no built-in tool and no setting sources;
every call first goes through the factory's hook, which runs your allowlist hook
(`issue_import.hook`) and refuses the read on any refusal, failure or rewrite of it.

Denied for writing (the global config for reading too, above): Claude Code's user settings and
global config (`~/.claude/settings.json`, `~/.claude.json`), which the next session would load and which could switch the sandbox's
filesystem rules off or start an MCP server outside it; the factory also pins filesystem isolation
on in its own settings, which outrank yours. And the factory's own installation, so an agent cannot
change the factory that runs it (unless the session's own repository is the factory's clone: the factory developing
itself).

Before each Implementer, review and simplification session starts, the factory reads your user settings (`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json`): if it sets `sandbox.enabled` false, `sandbox.filesystem.disabled` true, or an `allowRead`/`allowWrite` entry covering a denied path, or cannot be read as JSON, the session does not start and the job stops with `user_settings_weaken_sandbox`, naming the key and the path (a missing file is fine). The last review's session does not start either: its failure is recorded with that message, it runs once more, and a second failure stops the job before the commit (`last_review_failed`).

No session gets your SSH agent (`SSH_AUTH_SOCK` is not passed on), and neither does the Codex gate.

## The Codex gate

The gate runs `codex exec` inside bubblewrap (`bwrap`), under the same read denials as a job's
sandboxed commands (the `denyRead` list of the job's path denials, built before each run):

- the whole machine read-only, a new `/dev` and `/proc`, and an empty `/tmp` and system temporary
  directory;
- every denied path hidden: a folder behind an empty tmpfs, a file or a socket behind `/dev/null`;
- bound back read-only: the job's worktree (a `.env` in it stays hidden), the Task's images, the
  Codex package (its nearest `node_modules` folder, or its own folder) and node's installation;
- bound back read-write: Codex's own directory (`CODEX_HOME`, else `~/.codex`, which Codex reads
  for its login and writes its sessions to) and the iteration's directory (the output schema and
  the answer).

The network stays open, since Codex reaches OpenAI; Codex's own read-only sandbox still holds the
commands it runs. A seccomp filter of the wrapper refuses new Unix sockets, so the abstract sockets
of the machine (the X server's among them) stay out of reach: `socket` for `AF_UNIX` fails with
`EPERM`, and so does every syscall of another architecture (i386, x32) that could get around it.
TCP, UDP and `socketpair` (Node's child processes) still work. Its environment is short: `PATH`,
`HOME`, the locale and terminal variables, `TMPDIR`, `TZ`, `XDG_*`, the proxy variables, `OPENAI_*`
and `CODEX_*`; no `SF_*` setting, no SSH agent, no other tool's key. With the sandbox on the gate
never runs without the wrapper: without `bwrap` on `PATH`, on another system than Linux, or on a
processor other than x86_64 and arm64 (the socket filter's), it does not start and the job stops
with `gate_sandbox_unavailable`. `SF_SANDBOX=off` runs it unwrapped, with Codex's own sandbox only.
The `Gate sandbox` step of `sf smoke` checks the wrapper: inside it, the smoke's canary env file
and `jobs/` must be hidden, and a connect to an abstract Unix socket the smoke listens on must be
refused.

Every reviewer's verdict (the Claude review's, the gate's, the simplification pass's) is redacted
before the factory stores or sends it: its free text (the summary, each item's problem and
expected, each suggestion's what and why, each last review comment's text) loses every key the redaction knows (`sk-…`, `ghp_…`,
`NAME_TOKEN=…` and the like), every environment value of 8 characters or more and the dashboard
and MCP tokens, each as `[redacted]`. Shorter values stay, so a finding that quotes code with `1`
or `main` is not mangled; the paths, severities and ledger ids stay as they are. That covers
`review.json`, `gate.json`, `simplify.json`, the events, the dashboard, the Fix section and the
Implementer's prompt. The raw answer Codex writes (`gate-output.json`) is deleted once read.

## The home directory

A job's sandboxed commands read nothing in your home directory but what a build needs, the
**kept paths** that exist:

- the job's own worktree and its workspace's checkout;
- Git's configuration: `~/.gitconfig`, `~/.config/git`;
- the Node toolchains and their caches: `~/.npm`, `~/.nvm`, `~/.volta`, `~/.local/share/fnm`,
  `~/.local/share/pnpm`, `~/.yarn`, `~/.bun`, `~/.node-gyp`, `~/.cache/node`, `~/.cache/node-gyp`,
  `~/.cache/pnpm`, `~/.cache/yarn`, `~/.cache/ms-playwright`, and `~/.local/bin`;
- Claude Code's shell snapshots (`~/.claude/shell-snapshots`, or under `$CLAUDE_CONFIG_DIR`),
  which every Bash command sources first;
- the entries of `SF_SANDBOX_ALLOW_READ`, for other toolchains (`.m2/repository,.gradle/caches`,
  [configuration](configuration.md)). An entry that is, holds or lies in a denied path (such as
  `.ssh` or `.config`), or that is or holds the home directory itself (`.`, or a link to it or to
  `/`), stops the session with `invalid_config`.

Every other entry of the home directory, and of each folder on the way down to a kept path, is in
the sandbox's `denyRead`; the same holds for Claude Code's configuration directory when
`CLAUDE_CONFIG_DIR` puts it outside the home. Nothing is re-allowed with `allowRead` (which would win over every denial
inside what it re-opens), so the denials above still hold inside a kept path: a `.env` in the
checkout, say. Your user settings are held against those specific denials only: an `allowRead` of
`~/projects/**` there is yours to make; one of `~/.ssh` stops the job.

## The file-tool guard

The permission rules match paths as written, and Claude Code asks them only when a call would
otherwise prompt. So every job session also gets a `PreToolUse` hook, which runs in every
permission mode (`auto` and the smoke's `dontAsk` included) and checks each call by its real path
(for a new file: the nearest existing folder's real path plus the rest):

- `Write`, `Edit`, `MultiEdit` and `NotebookEdit` pass only inside the job's own worktree, outside
  its `.git`. A link in the worktree that points out of it does not help.
- They are refused, too, under the worktree's `.claude/`, of its `.mcp.json` and under its
  `.codex/` (by their path and by the real path a link there leads to): that is agent
  configuration, which the next Claude Code or Codex session in the worktree loads, outside any
  sandbox for its hooks and MCP servers. The reason reads "… is agent configuration; the factory
  does not let a job change it". Bash cannot write them either: the worktree's `.git`, `.claude`,
  `.mcp.json` and `.codex`, when they exist as the session starts, are in the sandbox's
  `denyWrite`; Claude Code's own sandbox keeps Bash from writing a missing `.claude`
  configuration and `.mcp.json`, and the fingerprint around the test run (below) catches the
  rest. One that is a link leading nowhere could be replaced, so no session starts then
  (`watched_path_unsafe`).
- `Read`, `Grep`, `Glob` and `LS` are refused in the home directory outside the kept paths and
  the session's own Claude Code project folder (`~/.claude/projects/<the worktree's path, every
  character but letters and digits as ->`), where Claude Code keeps the session's transcript and the
  tool output it saves. Bash is still denied that folder.
- `Glob` and `Grep` walk the folders below their path. The installed Claude Code runs ripgrep for
  them without following links, but the guard holds them as if they did: it walks every folder the
  search would reach (its path, or the working directory, and each fixed part of a `Glob` pattern),
  following each link to a folder, outside the worktree too (the temporary directory, a toolchain).
  A search is refused when its folder, or a link anywhere below it, is a refused path or holds the
  home directory (a search of `/home`), naming the path. A folder or link the guard cannot read
  for another reason than its absence or a refused permission refuses the call.
- A `~` path, or an input the guard cannot read, is refused; the reason names the path.

## Environment

A session gets the basics (`PATH`, `HOME`, the locale, proxies), the Anthropic and Claude Code
variables, and the cloud providers' (`AWS_*`, `GOOGLE_*`, `CLOUD_ML_*`) only when Claude Code itself
runs on Bedrock or Vertex (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`): a workspace never
needs them. Sandboxed commands see none of the credentials passed: every `ANTHROPIC_*`, `AWS_*`,
`GOOGLE_*`, `CLOUD_ML_*` and `CLAUDE_CODE_OAUTH_TOKEN` is unset for them
(`sandbox.credentials.envVars`, mode `deny`), in the Implementer's turns and in the review, the
simplification pass, the last review and the Task check alike.

## What each session can reach

| Session | Reads | Writes | Runs commands |
| --- | --- | --- | --- |
| Implementer (and its MR turns) | its worktree, its workspace's checkout (with its `.git`), the kept paths of the home directory, the rest of the machine outside the home directory but the paths above | its worktree (outside its `.git` and its agent configuration: the guard and `denyWrite`), the sandbox's temporary directory | Bash in the sandbox |
| Claude review, simplification pass, last review | as the Implementer, with the guard | nothing (read-only tools) | none |
| Task check | its own checkout of the Task's base, or of the prepared commit of the ticket it builds on, only (a path guard on every tool call) | nothing | none |
| Codex gate | as a job's sandboxed commands (the wrapper above): its worktree, the images, the Codex package and node, `CODEX_HOME`, the rest of the machine outside the home directory but the paths above | `CODEX_HOME`, the iteration's directory | read-only (Codex's own sandbox) |

## What the Context owner can read

The planning tools `read_file` and `search` read the workspace's read checkout for the Context
owner (ChatGPT, or another MCP client you connect), so what they return goes to that model's
provider.
`search` lists tracked and untracked files and skips the ones Git ignores. `read_file` refuses,
with `forbidden_path`:

- a credential-like name, tracked or not: anything under `.git`, `.env` and `.env.*` (but
  `.env.example`, `.env.sample` and `.env.template`), `.envrc`, `.npmrc`, `.netrc`,
  `.git-credentials`, `id_*` files other than `*.pub`, `credentials*.json`, and `*.key`, `*.p12`,
  `*.pfx`, `*.pem`, `*.tfvars`;
- a file Git ignores (`git check-ignore --no-index`, with the checkout's `.gitignore` files,
  `info/exclude` and your `core.excludesFile`), reason "ignored by .gitignore", except under
  `.software-factory/`, which the factory itself excludes;
- a path Git cannot check (one beyond a symbolic link, or in a submodule), reason "could not check
  .gitignore".

Both the requested path and, for a link, the path it resolves to in the checkout are checked; a
link out of the checkout is refused. The check runs Git like every other factory Git call (below).

`read_job` sends a job's result to the same provider: the job's state and stop, one iteration's
Report (up to 64 KiB) and the Claude review's and the gate's verdicts, summaries and items (paths,
problems, expectations). It reads only the job's own directory, and every text has the job's
worktree path as `<worktree>` and the checkout's as `<checkout>`, so no real path leaves the
machine through it. Whatever the Implementer or a reviewer quoted from your code in those texts
goes too. `suggest_changes` sends nothing out; it stores a note you send or dismiss.

A Claude Code planner in a planning copy (`sf planner setup`) reads the copy with its own tools
(the planner's skills included) and, with the Read tool, the user's request and rules files and
the English files of the workspace's vision; the same files go to Anthropic. It writes only its
prototypes, with Claude Code's Write and Edit tools, into the workspace's prototypes folder outside
the copy; what it writes goes to Anthropic too, and nothing is published. Its
shell commands run in Claude Code's sandbox; the secret files are denied to every tool (README,
The planning copy).

## What runs outside the sandbox

The factory itself, as you: `git fetch`, the worktrees, the commit and rebase at Clean, the push,
the merge request on the Git host, the hand-over to your checkout, the notifications, and
`sf planner setup`: the copy's clone and fetch, and `claude mcp add` for the copy's folder; and
`sf planner start`: the planner's Claude Code in the copy, whose shell commands run in Claude Code's
own sandbox; and, with `SF_PLANNER_TRUST=auto`, in both commands, Claude Code in the copy for its
trust dialog alone, ended once the answer is read. None of these
are open to an agent; the agent only writes files in its worktree, and the factory decides what
to commit. It commits only what the reviewers saw: the tree it stages must be the one the reviewed
iteration recorded when it was published; otherwise nothing is committed, and the worktree goes
back to review as a new iteration. The one exception is a quick fix (`sf quickfix`): a change since
the hand-over within `SF_QUICK_FIX_MAX_LINES` lines and `SF_QUICK_FIX_MAX_FILES` files, away from
sensitive, security, `may_touch`, `SF_GATE_FULL_PATHS`, agents' and out-of-scope paths, is
committed with no review round, after the guard's scan, the test step and the same tree check.
The planner of a planning copy writes only its prototypes, with
Write and Edit, which run outside its sandbox and which its settings hold to the workspace's
prototypes folder.

No Git call of the factory runs the repository's hooks or its fsmonitor: every one starts in one
place (`factory/src/git.ts`) with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`, and no
argument or environment variable switches that off. A hook such as a `pre-push`, or a
`core.hooksPath` such as `.husky` that resolves into files a job wrote, would otherwise run code an
agent wrote, outside the sandbox. Your own Git commands in your checkout still run your hooks.
Git LFS objects, which a `pre-push` hook (`git lfs pre-push`) used to send, are pushed explicitly
with `git lfs push` before the branch, and only when the job changed LFS files; a job that changed
`.lfsconfig` is not pushed (that file could send the objects and your credentials elsewhere), nor
is any job while the `.lfsconfig` git-lfs reads in your checkout (where another job may be handed
over) is not the base branch's.

An automatic hand-over skips a change to files your IDE or tools run by themselves
(`handoff_sensitive`); only you hand it over. Your checkout is the one open in your IDE: IntelliJ
reloads a changed `build.gradle(.kts)` or `pom.xml` and runs it as you, a changed
`gradle-wrapper.properties` downloads and runs another Gradle, VS Code runs `tasks.json` tasks on
folder open, a `.claude/settings.json` hook runs at the next `claude` start, `.husky/` hooks at the
next commit. So when the prepared change adds, changes, deletes or renames (old or new path) a path
of the sensitive-path list or `SF_SENSITIVE_PATHS`, the factory leaves the job in
`ready_for_human_review` and names the files; the Task's `may_touch` and a reviewer's acceptance
do not change that. When the change's files cannot be listed, it does not hand over either. Your
own *Hand over to my checkout* (`sf handover`) runs no such check: it is your decision.

The guard that checks what is published reads every file of a pushed change as text, whatever its
attributes or bytes (`git diff --text`, with textconv and external diff tools off), so a `-diff` or
`binary` attribute or a NUL byte hides nothing from it. Of an LFS file it reads only the pointer,
not the content `git lfs push` sends: in a workspace with `"guard": true` a push whose range holds
LFS files is refused (`guard_failed`) before anything is pushed.

## The workspace's test command

A workspace's `test_command` (in `workspaces.json`) runs code the Implementer wrote, so the factory
never runs it with its own reach. It runs it in a bubblewrap (`bwrap`) sandbox it builds itself,
before the MR text, on the reviewed worktree, or, with `test_merged`, on the reviewed change merged
into its target in a temporary worktree:

- the whole file system read-only, and every path of the table above hidden: a directory shows as
  empty, a file as empty (`/dev/null`). So `auth.env`, `sf.sock` and the tokens are out of reach;
- `/run` hidden too, with the Unix sockets in it (your D-Bus and systemd user manager, the SSH and
  keyring agents, Docker): through them a command could start a process outside the sandbox;
- only the job's worktree and a private `/tmp` writable (with `test_merged`, a run on the merge has
  that temporary worktree writable instead of the job's); that `/tmp` is the sandbox's own in-memory
  file system, so it is gone with the sandbox, also when the runner was killed mid-run (it uses
  memory, not disk: a suite that writes much to `/tmp` needs the memory for it);
- the worktree's `.git` read-only (`--ro-bind-try`): a run that rewrote it could point the
  worktree at a Git directory of its own, whose config (a `filter.<x>.clean` command) the
  factory's next Git call would run as you;
- the agent configuration watched: the factory takes a fingerprint (path, size, mtime and SHA-256
  of each file, absence included) of the worktree's `.git`, `.claude/`, `.mcp.json` and `.codex/`
  before and after the run, and a run that changed any of them fails, whatever its exit code,
  with "the test run changed <path>: the factory does not let a test run change .git, .claude,
  .mcp.json or .codex"; the Tests Fix turn gets it as any failure. Nothing is put back. When one
  of them is a link, the run does not start and fails with "the test run did not start: <path> is
  a link";
- no network (a network namespace of its own); loopback works, for tests that start a server;
- an environment of `PATH`, `LANG`, `CI=1`, your `HOME` (read-only), `TMPDIR=/tmp`,
  `npm_config_cache=/tmp/npm-cache` and `NODE_OPTIONS=--max-old-space-size=<MB>` only (the heap
  cap of `SF_TEST_HEAP_MB`, 4096 MB by default; none with `off`): no `SF_*` setting, no value of
  the env file and not your own `NODE_OPTIONS`. A failed run whose output has Node's
  `FATAL ERROR: … JavaScript heap out of memory` line fails with "Node heap limit reached";
- in a process namespace of its own that dies with the runner (`--die-with-parent`,
  `--unshare-pid`): no process of the run outlives it, however the runner ends; a timeout
  (`SF_TEST_TIMEOUT_MS`) or an abort kills the run's whole process group.

Without `bwrap` the command does not run at all (`tests_unavailable`); there is no fallback outside
the sandbox. It runs with the runner's control group and nice value, so the service's CPU limits
apply.

A run may also write the worktree's other files: a build output, a generated source. Nothing
refuses that here, but a file of the change a run wrote never reaches the commit unreviewed: MR
preparation finds that the worktree no longer matches the reviewed iteration (What runs outside
the sandbox), and the change goes back to review.

## The workspace's e2e command

A workspace's `e2e_command` runs specs the Implementer may have written too, so it runs in the same
sandbox as the test command, with everything above, and three differences:

- its network: the sandbox keeps its own network namespace, so it still reaches no host and no
  port of this machine by itself. For each port of the workspace's `e2e_ports`, the factory puts
  one Unix socket in a run directory of its own (only you can open it, and the sandbox sees it
  read-only); behind that socket the factory's bridge connects only to `127.0.0.1:<port>` of this
  machine. Inside the sandbox the factory's own forwarder, never job code, listens on `127.0.0.1`
  and `::1` of each port before the command starts and passes each connection to its socket. So
  the specs reach the listed ports and nothing else: no other local service, no Unix socket of
  yours, no internet. A port that does not answer before the run makes it `e2e_unavailable`;
- one run at a time on the machine: two runs on one backend break each other, so a run holds an
  exclusive `flock(2)` lock on `e2e.lock` in the factory's state directory (by default
  `~/.local/state/software-factory/e2e.lock`) while it runs. A job that has to wait says by whom
  in its Stream (`e2e: waits for the e2e lock, held by <holder>`). Your own scripts take the same
  lock with `flock ~/.local/state/software-factory/e2e.lock <command>`. The lock ends with the
  process that holds it, so a crashed run never leaves it taken;
- its inputs: `E2E_CHANGED_FILES` (a file in the run directory with the changed paths) and
  `E2E_BASE_COMMIT`; and its own timeout, `SF_E2E_TIMEOUT_MS`, counted from the lock's grant.

What the listed ports lead to is yours to choose: the run reaches the backend's data on those
ports and can read and change it. List only the ports of a backend whose data a test may change,
never one of a service that holds your real data.

## Point mode on other pages

Point mode on a page that is not the dashboard (an app on `localhost:3000`, a public site) saves
its pins in the factory without giving that page a way in:

- **No request, no credential.** The page reaches the factory only through a window it opens, the
  factory window at `http://127.0.0.1:<port>/point`, and `postMessage`. It never gets the token
  or the cookie, holds no pin-only token, and sends `sf serve` no request. A request would meet
  the dashboard's Origin checks and need CORS; a public site would meet the browser's Local Network
  Access permission and its own `connect-src`; a token in the page would be readable by its
  scripts. A top-level window and its messages meet none of these.
- **The one page without the token.** `GET` or `HEAD` of exactly `/point`, on the local listener
  only, answers the window's page without the token or the cookie. It is static and holds no data,
  and it carries the headers of every dashboard answer: the policy ending
  `frame-ancestors 'none'` and `X-Frame-Options: DENY`, so no page can show it in a frame. It has
  no `Cross-Origin-Opener-Policy`, since the window needs its opener. Its script and `app.css`
  load only with the dashboard's cookie (the window's own requests are same-site, so the
  `SameSite=Strict` cookie goes with them): in a browser without a dashboard session the script
  never runs and the static text says so. The remote listener does not serve the page.
- **You allow each page.** The window shows the page's origin and address and an *Allow* button
  enabled 1,000 ms after they show, so a double click that opened the window cannot land on it.
  One click per window; the page cannot press it. Without it any web page could open the window
  and add pins.
- **What the window takes.** Messages from its opener only (`event.source`), as plain objects of
  exactly the expected keys and types; anything else is ignored and answered by nothing. The first
  `hello` binds the page's `http:` or `https:` origin (a page without a web address, origin
  `null`, gets nothing); pins count only after Allow, only from that origin, only for addresses of
  that origin. Each is saved through `POST api/pins`, from the window's own origin, with every check
  of the dashboard's own pins; the address loses its user name and password and is cut to 2,000
  characters.
- **What the page learns.** Only `ready`, `allowed`, and per pin `saved` with its number or
  `refused`, each posted to the bound origin but `ready` (to `'*'`, before an origin is known; it
  says nothing). The reason for a refusal shows in the window only.
- **What stays open.** A pin from another page holds that page's text and address: the
  coordinator reads them as data, not instructions. A note typed next to the pin is typed into that
  page, whose scripts can read it. A page whose own policy cuts the windows it opens leaves the
  window without an opener; it then does nothing.

## The limits

- **Built once per session.** A worktree or state entry created after a session started stays
  readable to it until the factory creates the session again (a new job, a restart of the
  runner, a recovered job). A denied path that is gone since is left out of later commands, so the
  sandbox leaves no placeholder for it.
- **The Task check** does not deny the Task checks' parent directory, because it runs inside it: a
  check could read another check's checkout running at the same time.
- **The Codex gate** reads what the wrapper binds back, `CODEX_HOME` above all (its login, which
  goes to OpenAI anyway), and the network is open to it, but for new Unix sockets. It gets no SSH
  agent, no `SF_*` setting and no other tool's key. Its prompt holds the Task file, the Report and
  the Patch, which go to OpenAI as they are.
- **Unix sockets.** On Linux the sandbox can allow every Unix socket or none (allowing them by path
  is macOS only), and the repositories' tests use sockets of their own, so all are allowed. The
  known socket locations above are denied instead, and a Claude session sees no host `/tmp` (above);
  a socket elsewhere, in a path not denied, stays reachable. `sf.sock` is in a denied path; whether that refuses a `connect()` to it, and to the
  session bus and `docker.sock`, is what the `Sandbox` step of `sf smoke` checks. Abstract sockets
  belong to a network namespace and stay out of reach. A repository whose tests need docker needs
  `SF_SANDBOX=off`.
- **Outside the home directory** a session still reads what the paths above do not deny (`/etc`,
  `/opt`, other users' readable files). The guard and the home denials cover your home only.
- **Very large worktrees.** A search that would walk more than 50,000 folders is refused, links or
  not: give it a narrower path.
- **Links made while a search runs.** The guard walks a search's folders for links when the call
  is made; a link a background command makes after that check, while the search runs, is not seen.
- **A checkout or worktree that is the home directory** (or holds it) keeps it whole: nothing in
  it is denied as a home entry, only the specific denials above.
- **Claude Code's other folders** (`~/.claude/projects` of other sessions, its plugins, its
  settings) are denied to the tools and to Bash alike: a tool that needs one of them fails.
- **The Task check** keeps its own path guard (its checkout only); the file-tool guard is the job
  sessions'.
- **No command outside the sandbox.** Claude Code would let a session ask to run a command
  without the sandbox, and a project's `.claude/settings.json` could switch the sandbox off; the
  factory sets `allowUnsandboxedCommands: false`, so neither works: every Bash command runs
  sandboxed, with the denials. A repository whose checks cannot run in the sandbox needs
  `SF_SANDBOX=off`.
- **Unusual path names.** A denied path whose name Claude Code would cut into pieces as a permission
  rule (a space or comma after a `)`, as in `a (b) c`) stops every session with
  `path_denial_unrepresentable` instead of running it without that denial: rename the folder.
- **`SF_SANDBOX=off`** keeps the tool rules and drops everything Bash was denied: commands then run
  with your full access.
- **Your own checkout.** A session reads its workspace's checkout as before, including its other
  Task files in `.software-factory/`.
- **LFS content is not scanned for secrets in a workspace without the guard flag.** The guard reads
  an LFS file's pointer; only a workspace with `"guard": true` refuses to push LFS files.

## Checking it

`sf smoke` has a `Sandbox` step: the job's Implementer runs a probe of the run's own canary env
file, dashboard token, `jobs/`, `sf.sock`, `~/.ssh` and `SSH_AUTH_SOCK`, and of the session bus,
`docker.sock`, a canary file the smoke makes in your home directory (`~/.sf-smoke-<suffix>/canary`,
removed at Cleanup) and `~/.claude/projects` inside its sandbox, and the step passes only when every
one was refused (absent only where the path is really missing; the home canary never). It also
checks that the Implementer was offered no `WebFetch` or `WebSearch`, and that its `Write` of a file
outside the worktree left no file and was refused by the file-tool guard. So that the probe reaches the sandbox, only the
smoke's Implementer runs in permission mode `dontAsk`, without the auto mode classifier, for its
own temporary state only: it may run any `node probe.mjs …` call (a prefix rule, in that session
only, so the probe still reaches the sandbox when the Implementer adds to its command line) and
the file tools its ticket needs (`Read`, `Edit`, `Write`, `Glob`, `Grep`, `TodoWrite`), and any
other tool call is denied, not asked. That mode also approves any Bash command that runs in the sandbox and the allow rules of
the Claude Code settings it loads, with no classifier. This is safe there: every such command runs
in the same sandbox with the same path denials as a real job's, the smoke works in its own
temporary directory on canary data, and that sandbox is what the step checks. Real jobs keep mode
`auto` and the classifier, with no extra allow rule. See [Install: check that it works](install.md#check-that-it-works).

Back to the [guide](README.md).
