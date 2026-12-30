# Configuration

This page lists every setting you can change: the settings files, the workspace registry, the
norms, the rules files, the queue and the Task file's front matter, each with its meaning, default, allowed
values and an example, as the code of this version reads them.

## Where the settings live

| What | Where | Read |
| --- | --- | --- |
| Environment settings (`SF_*`, tokens) | the environment, or `secrets.env` and `machine.env` in `~/.config/software-factory` ([The settings files](#the-settings-files-secretsenv-machineenv)) | at the start of commands that load settings |
| The MCP token | `~/.local/state/software-factory/mcp-token` | by `sf serve` on every MCP request; printed with `sf mcp-url` |
| Workspaces | `~/.config/software-factory/workspaces.json` | at every use (an edit applies at once) |
| The norms (slice size, lead-time targets, decision documents) | `~/.config/software-factory/norms.json` | at every use; shown with `sf norms` ([Norms](#norms-normsjson)) |
| The rule checks (mechanical rules per workspace) | `~/.config/software-factory/checks.json` | at each iteration's publish; shown with `sf checks` ([Rule checks](#rule-checks-checksjson)) |
| Your own coding rules | `~/.config/software-factory/rules/<workspace>.md`, `rules/global.md` | at each job's Start |
| The guard's private list | `~/.config/software-factory/guard-terms.txt` | at every check of the guard ([The guard](#the-guard)) |
| The queue (order, limit, hold, limit rule) | `~/.local/state/software-factory/queue.json` | by `sf serve`; changed with `sf queue` or the board |
| A ticket's plan | `.software-factory/<ticket>.md` in the workspace's checkout | at Start, by the Task check and the queue |
| The agents' skills by role, of an earlier factory | `~/.local/state/software-factory/skill-roles.json` | never any more; `sf serve` warns at its start when it holds another choice than the factory's own ([The agents' skills](#the-agents-skills)) |

`~/.config/software-factory` is the **config directory**: `SF_CONFIG_DIR`, else
`$XDG_CONFIG_HOME/software-factory`, else `~/.config/software-factory`.
`~/.local/state/software-factory` is the **state directory**: `SF_STATE_DIR`, else
`$XDG_STATE_HOME/software-factory`, else `~/.local/state/software-factory`.
The state directory and every folder above it must be your own (or root's): `sf serve` makes a
missing one with mode 0700 and narrows a wider mode to 0700, but refuses to start
(`state_dir_unsafe`) when the state directory is a link, belongs to another account, or lies under
a folder or link of another account, as a path under `/tmp` that someone else made first may. Below
your home folder it also refuses a folder above the state directory that others, or a group other
than your own private one, may write without the sticky bit (`chmod go-w` or `chmod +t` fixes it).

## The settings files (secrets.env, machine.env)

An `sf` command that needs settings first reads them from two files in the config directory, each of
which may be missing. The factory writes neither of them.

| File | What goes there |
| --- | --- |
| `secrets.env` | Tokens, passwords and keys, `SF_NTFY_URL`, and the addresses of [messages after a merge](planning.md#a-message-after-the-merge) (`SF_…_SECRET`). |
| `machine.env` | The other settings of the factory on this machine. It holds no secret, so you can show or copy it. |

- **Order**: a name is looked for in the environment, then in `secrets.env` and in `machine.env`. The
  first place that has it counts, even when its value there is empty.
  The address of a message after a merge counts from the files alone, not from the environment.
- **Syntax**: one `KEY=VALUE` per line; blank lines and lines starting with `#` are skipped; an
  optional `export ` in front; spaces around `=` are allowed; one pair of matching `"…"` or `'…'`
  quotes around the value is removed. There are no escapes and no comments after a value
  (`A=b # c` is the value `b # c`). Within one file the last line of a name counts.
- **Another file**: when `SF_ENV_FILE` is set, only the file it names is read; when it is empty, none is.
  `sf info` shows the files and whether each is there.
- **An old `auth.env`** in the settings folder stops default loading when `SF_ENV_FILE` is unset.
  You can still name it explicitly with `SF_ENV_FILE`. To switch to the two files, close your planning sessions
  first. Move secrets, `SF_NTFY_URL` and message addresses to `secrets.env` and the other settings
  to `machine.env`. Delete the old file, run `sf planner setup <workspace>` for each copy and
  open its sessions again.
- **What stands in no file**: `SF_ENV_FILE`, `SF_CONFIG_DIR`, `XDG_CONFIG_HOME` and `HOME` say where the
  files are. Set them in the environment. A line with one of them, in any of the files, stops the command
  with `<file>: <NAME> says where the settings files are. Set it in the environment, not in a file.`
  Leave out of the files too, though nothing refuses them there: `SF_ACTOR`, which belongs to a shell,
  and the keys that this page gives [for tests only](#for-tests-only) or
  [for running the tests](#for-running-the-tests).
- **A file that fails**: one that cannot be read, or has a line that is not `KEY=VALUE`, stops the
  command. The message names the file, never the text of the line. The hooks of a planning copy print it
  and let the session go on.
- **An address that does not count**: a warning that there is no `https` address under a name can mean that
  the first file with the name has a value that cannot be used (empty, or no `https` address). Correct it
  there.
- **When it applies**: `sf serve` reads its settings once at start, and each job's runner keeps the
  settings it started with. Change a value, then restart `sf serve` (see
  [Operations: updating](operations.md#updating-the-factory)). `sf check-task`, `sf rules`,
  `sf info`, `sf notify-test` and `sf smoke` read the files in their own process.
- **Who sees the values**: the Implementer, the Claude review and the Task check get no `SF_*`
  variable; the Codex gate gets the environment without any `SF_*` variable; the Git host tokens
  never reach any child process and are never logged.
- **Invalid values**: a number out of range or an unknown value of a choice stops `sf serve` (and
  `sf run`, `sf check-task`) with `sf: <message>` (`invalid_config`); `sf info` shows `invalid: …`.
  The on/off switches are not checked: only exactly `off` turns off `SF_REVIEW`, `SF_SANDBOX`,
  `SF_DASHBOARD` and `SF_DESKTOP_NOTIFY` (so `Off` means on), and only exactly `on` turns on
  `SF_SIMPLIFY` and `SF_NOTIFY_ITERATIONS` (so `On` means off).
- **Numbers**: a "positive integer" is digits only (`5`, not `+5` or `5.0`), at least 1 and at most
  100000 unless the row says otherwise.

Keep the secrets private: `chmod 600 ~/.config/software-factory/secrets.env`. The agents can read neither
file. A planning copy gets the rules for this from `sf planner setup <workspace>`.

An example of each file:

```sh
# ~/.config/software-factory/machine.env
SF_MAX_TURNS=300
SF_REVIEW_MODEL=sonnet
SF_GATE_MAX_ROUNDS=3
```

```sh
# ~/.config/software-factory/secrets.env
SF_NTFY_URL=https://ntfy.sh/my-long-unguessable-topic
SF_GITHUB_TOKEN=<your fine-grained token>
```

`sf info` prints the settings in effect and says only whether each token is set.

### Limits

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SF_MAX_TURNS` | `150` | positive integer | Steps (tool calls and answers) of one Implementer turn. A big ticket may need more, for example `SF_MAX_TURNS=300`. |
| `SF_FIX_SESSION` | `resume` | `resume`, `fresh`, `alternate`, empty | The Implementer session of a job's fix rounds. `resume`: the job's one session goes on. `fresh`: each fix round (a reviewer's or the gate's Fix, yours, Must fix, Tests, Guard, Simplify) starts a new session, with the job's rules as its system prompt, given the fix command, the previous iteration's Report and its changed files; your messages, Resume and MR preparation go on in the current session. `alternate`: `fresh` or `resume` per ticket, the same ticket always the same. A Task file's `fix_session: fresh` or `fix_session: resume` wins over the setting; any other value is ignored. Decided once, at Start. |
| `SF_TURN_LIMIT_CONTINUES` | `1` | `0` to `10` | How many times the factory says "continue" by itself, per chain of turns, after a turn used all its steps while still changing files. `0` stops at the first limit (`max_turns`). |
| `SF_TOOL_STALL_MIN` | `10` | `0` to `60` | Minutes a Bash command of the Implementer may stay open with no process of it running (looked at once a minute) before the factory ends the turn and sends the turn's instruction again, with a note naming the hung command. A command that still runs is never cut before 65 minutes. A second hang in the same chain stops the job (`tool_stalled`). `0` turns the watch off. `limits.tool_stall_minutes` (`0` to `60`) in a settings file comes before this variable; a job keeps the number it started with. |
| `SF_MAX_ITERATIONS` | `3` | positive integer | Rounds without progress a job may have: review rounds that ask for a Fix while no fewer blocker and major findings are open than after any earlier round that asked for one, or that reopen a fixed or left finding. The first round with a Fix sets the low and does not count. The round that reaches the limit stops the job (`iteration_limit`) instead of its Fix; a round that lowers the open findings does not count, so a job that converges goes on. At the stop you may Accept the iteration as it is, whatever the last verdict, with its open findings listed on the Merge request screen, or Tell it to go on: your message starts the count again. Your messages do not count, nor the Tests Fix sections of the workspace's test command (at most two per job, then `tests_failed`), nor the E2E Fix sections of its e2e command (at most two per job, then `e2e_failed`). A ticket with `important: true` is never stopped by it. |
| `SF_QUICK_FIX_MAX_LINES` | `30` | positive integer | The added plus deleted lines a quick fix (`sf quickfix`) may change since the hand-over, your checkout's edits included, and still go to MR preparation without a review round; over it, the job goes through the full loop and says so. `limits.quick_fix_max_lines` (`1` to `100000`) in a settings file comes before this variable; a job keeps the number it started with. |
| `SF_QUICK_FIX_MAX_FILES` | `2` | positive integer | The files a quick fix may change since the hand-over and still skip the review round; over it, the full loop. `limits.quick_fix_max_files` (`1` to `100000`) in a settings file comes before this variable; a job keeps the number it started with. |
| `SF_TEST_TIMEOUT_MS` | `1800000` (30 min) | 1 to 14400000 (4 h) | How long one run of a workspace's `test_command` may take, counted from the moment the run gets the test lane (the wait for it does not count); then it is killed, and the run counts as a failure (a Tests Fix that says it timed out). A run [on GitHub's machines](tests-on-github.md) counts from the moment it appears there, its wait for a machine included; past the limit it counts as no result, and the tests run on this machine. |
| `SF_TEST_LANE` | `on` | `on` or `off` | `on`: one test suite at a time on this machine, and one at a time [on GitHub's machines](tests-on-github.md), each in a lane of its own. MR preparation's runs of `test_command` and the merge checks before `sf mr merge` take turns on this machine, and a waiting merge check goes first. The runs that go to GitHub take turns there, those of all workspaces together. In a workspace with `auto_land` and `test_merged`, a job also waits for another job that is about to land: at most ten minutes after that job passed its tests while its landing has not begun, and at most an hour after that job became ready while its automatic landing is under way. The waiting job then tests on the new target branch. A job that waits says so in its Stream (`tests: waits for the test lane, held by <holder>`, or `tests: waits for <holder>, which tests on GitHub first`). Your own scripts join the lane of this machine with `flock ~/.local/state/software-factory/test-lane.lock <command>`. `off`: every run starts at once, here and on GitHub. Without a usable `flock` (util-linux 2.38 or later) the runs go on without a lane and say so in the Stream. The e2e command keeps its own lock. |
| `SF_TEST_HEAP_MB` | `4096` | 1 to 100000 (MB), `off`, empty | The old-space heap of Node in each run of a workspace's `test_command` and `e2e_command`: the factory appends `--max-old-space-size=<MB>` to the run's `NODE_OPTIONS`, after any options the factory itself gives the run, so this cap wins. `off` adds nothing. Neither this setting nor the `NODE_OPTIONS` of your shell or the settings files reaches the run. A failed run whose output, stdout or stderr, has a line that begins `FATAL ERROR:` and names `JavaScript heap out of memory` says `Node heap limit reached` in its Tests or E2E Fix and on the job's page. An invalid value makes each run unavailable with its message. Read at each run from the environment of the process that runs it: restart `sf serve` after a change; a running job keeps the value its runner started with. |
| `SF_SERVICE_MEMORY_MAX` | `75%` | `off`; a whole percentage from `1%` to `100%`; or a positive number of bytes with an optional uppercase suffix `K`, `M`, `G` or `T` (powers of 1024), at most 9007199254740991 bytes; empty | `MemoryMax=` of the systemd service's control group (`sf serve`, the job runners and everything they run), written as given into the service's `memory.conf` drop-in next to `OOMPolicy=continue`, so systemd does not stop the whole service when the kernel kills one of its processes for memory; it sets no swap limit, and the kernel may still pick `sf serve` itself ([Operations](operations.md#the-memory-drop-in)). `off` writes no `MemoryMax=` line. Read by `sf service install` and by a normal `sf update`, not by `sf serve`; a value in your shell wins over the settings files. An invalid value (`0%`, `101%`, `48g`, `8192T`) stops `sf service install` before it writes anything, and `sf update` before it looks at the install, pauses a job or writes its marker; `sf service status`, `sf service uninstall`, `sf update --check` and `sf update --abandon` do not read it. A change takes effect at the next `sf service install`, or at the next `sf update` that restarts or starts the service. |
| `SF_PROCESS_MEMORY_MAX` | `15G` | `off`; or a number of bytes from `1G` up, with an optional uppercase suffix `K`, `M`, `G` or `T` (powers of 1024), at most 9007199254740991 bytes; empty | The memory that `sf serve`, and each process started under it (runners, agents, their commands, tests), may ask for. The limit is for each single process, not for a job: several processes of one job may each ask for that much. It counts the private memory a process asks for, not what it uses, so leave room: a Claude Code process alone asks for 5 to 6.5 GB. Below `15G`, Node takes the limit for the memory of the machine, and a Node program started without `--max-old-space-size` gets a heap of about 2.2 instead of 4.3 GB. A process that reaches the limit fails alone, and no crash dump is left. A Node process usually ends with exit 134 and `FATAL ERROR: ... JavaScript heap out of memory`: a test or e2e run then says `Node heap limit reached` in its Fix and on the job's page, and the job goes on with its next iteration; an agent sees its own command fail with that text. Node sometimes ends with other words, and other programs have their own: then it is an ordinary failed run, whose Fix shows its exit code and its last lines. `off` sets no limit and leaves crash dumps as they are. An invalid value (`15`, `50%`, `15GB`) stops the start of `sf serve` and `sf up`. Without `prlimit` (util-linux), `sf serve` prints one warning and goes on without the limit. Read by `sf serve` at its start: a change holds from the next start, for the runners started after it. |
| `SF_E2E_TIMEOUT_MS` | `1800000` (30 min) | 1 to 14400000 (4 h) | How long one run of a workspace's `e2e_command` may take, counted from the moment it gets the e2e lock (the wait for another run does not count); then it is killed, and the run counts as a failure (an E2E Fix that says it timed out). For example `SF_E2E_TIMEOUT_MS=3600000` for a suite that needs an hour. |
| `SF_CHECK_AFTER_START_MIN` | `15` | positive integer | `check_after_minutes` the job status reports during the first iteration (a hint for a polling client; the dashboard does not need it). |
| `SF_CHECK_AFTER_FIX_MIN` | `5` | positive integer | The same hint for later iterations. |

The memory drop-in arrives with the first `sf update` to a version that has it only from the next
update on: that first update still runs the old updater, which restarts the service without writing
the drop-in. Run `sf service install` right after it to write `memory.conf` at once; it replaces a
`memory.conf` you wrote by hand. `SF_TEST_HEAP_MB=off` stops the factory from adding the cap to its
runs; `npm test` of the factory's own package still caps its test files at 4096 MB unless your
`NODE_OPTIONS` sets a cap ([For running the tests](#for-running-the-tests)).

### Reviewers and the Task check

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SF_REVIEW` | on | `off` | `off` skips the regular review round. A normal published iteration waits in `awaiting_review`, where you can Pause or Abort. |
| `SF_CLAUDE_REVIEW` | `ticket` | `ticket`, `always`, empty | `ticket` (also the empty value) adds Claude only when the Task asks for it. `always` adds Claude unless the Task says `review: codex`. The Task's `review:` comes first, then the workflow's `reviews.claude_review`, then this variable. With the gate off, Claude reviews when enabled. With reviews on, Start refuses a workflow that leaves no reviewer. |
| `SF_REVIEW_MAX_TURNS` | `60` | positive integer | Default turn cap for Claude review, Simplify and last review. The job's workflow can set its own cap. |
| `SF_SIMPLIFY` | off | `on` | Runs the simplification pass after a clean verdict of a job with fix rounds. `steps.simplify.enabled` (`true` or `false`) takes precedence when the workspace settings, the workflow's own file or the shared settings set it, in that order. A job uses the settings it starts with. |
| `SF_FINDINGS_CHECKLIST` | `on` | `on`, `off`, empty | `on`: once a day `sf serve` groups each workspace's fixed blocker and major findings of the last 30 days again, when that is due, and saves two files in `~/.local/state/software-factory/findings/`: the checklist for the developer (`<workspace>.md`) and the recurring kinds for the page Recurring findings under Stats (`<workspace>.json`). It is due when the checklist is missing or older than 7 days, and also when the kinds are missing, cannot be read or do not belong to a checklist that is not newer than they are; at least 10 findings have to be newer than the last checklist that counts. Each check is backed by at least 3 findings from 2 tickets. A restarted ticket counts once, and what a rule of `checks.json` found does not count. The model is `SF_REVIEW_MODEL`; a failure keeps the old files. `off`: no refresh. `sf findings distill <workspace>` does it now (fewer than 10 findings, or no check kept, writes nothing and keeps the old files); `sf findings show <workspace>` prints the checklist and its age. |
| `SF_TASK_CHECK_AUTO` | `on` | `on`, `off`, empty | `on`: `sf serve` checks a written Task file 60 s after its last change. `off`: only Check on the board and `sf check-task`. |
| `SF_TASK_CHECK_PARALLEL` | `1` | `1` to `4` | Automatic Task checks that run at once over all workspaces. |
| `SF_TASK_CHECK_CODEX` | `off` | `auto`, `off`, empty | `auto`: a Task not written by ChatGPT's `write_task` (the Claude Code planner's, one you wrote, a file written by hand) is checked by Codex too, at the same time; the plan is ready only when both checks are; a Codex failure holds nothing. `off`: the Claude check alone. |
| `SF_TASK_CHECK_FOLLOW_UP` | `on` | `on`, `off`, empty | `on`: an automatic re-check of a Task file revised after its main reader, Claude or Codex, found it not ready, with the same main reader, at the same commit (or after base commits outside its scope), with an unchanged builds_on chain and at most 40% of its lines changed, starts from that check's findings and the Task file's diff; it verifies each earlier finding and the changes, and an earlier finding it does not resolve stays. A workspace's own step that reads the plan starts from its own findings in the same way. After two such re-checks in a row the next is full, and so is the one after a landing that the plan waited for and after the factory's own revision of the plan. While `planning.plan_revision.targeted` is on, the one after a targeted revision follows the rules above instead. Check on the board and `sf check-task` are always full. `off`: every check is full. |
| `SF_TASK_CHECK_MAX_TURNS` | `30` | positive integer | Steps of a Task check. |

### The Codex gate

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SF_GATE` | `codex` | `codex`, `off`, empty | `codex` runs the Codex CLI in the same round as the Claude review, at the same time, or alone on a job without the Claude review (`SF_CLAUDE_REVIEW`); `off` lets the Claude verdict decide, on every job. With `codex` and no Codex found, the gate is off and `sf serve` prints `gate: off (…); the Claude review decides`. |
| `SF_CODEX` | `codex` on `PATH` | absolute path | The Codex executable. A relative path is refused (`invalid_config`); a path that is not an executable file turns the gate off (`PATH` is then not searched). |
| `SF_GATE_MAX_ROUNDS` | `5` | positive integer | Rounds without progress (as for `SF_MAX_ITERATIONS`) whose Fix the gate asked for, its first fix never counted, per job on a job with the Claude review; the gate fix of the round that reaches the limit is not applied (`gate_rounds`), unless the Claude review of the same round gives a fix, which then applies alone. Your message at the stop starts the count again. On a job without the Claude review, `SF_MAX_ITERATIONS` limits the rounds instead. A ticket with `important: true` is never stopped by it. |
| `SF_GATE_MAX_TOKENS` | `5000000` | 1 to 1000000000 | The gate's token budget for every started 2,000 changed lines of the job's change (input plus output tokens of all its gate runs): a change of up to 2,000 lines gets this, one of 2,500 lines twice this. At the budget no gate starts (the Claude review runs alone) and a clean round stops the job (`gate_budget`); your message at the stop gives a new budget from the tokens used so far. A ticket with `important: true` is never stopped by it. |
| `SF_GATE_TIMEOUT_MS` | `900000` (15 min) | 1 to 86400000 | How long one gate run may take; then it is killed (`gate_failed`). |
| `SF_GATE_LEVEL` | `auto` | `auto`, `full`, empty | On a job with the Claude review, `auto` picks `full`, `light` (one round) or `none` (documentation only) from the risk of the change, and `full` runs the gate in every round. A job without the Claude review gets `full` on every iteration, whatever this says: the gate is its only reviewer. `reviews.gate_level` (`auto` or `full`) in a settings file comes before this variable, from the same files as `reviews.claude_review` (see `SF_CLAUDE_REVIEW`); a job keeps what the files said when it started. |
| `SF_GATE_FULL_PATHS` | empty | comma-separated globs | Changed paths that always make the gate level `full`, for example `src/billing/**,migrations/**`. A settings file's list `reviews.gate_full_paths`, for example `["src/billing/**", "migrations/**"]`, replaces this one whole (`[]`: none); a job keeps what the files said when it started. |

### Models

| Key | Default | Meaning |
| --- | --- | --- |
| `SF_MODEL` | Claude Code's default | Model of every Implementer turn, passed as is (`opus`, `sonnet`, a full model id). |
| `SF_REVIEW_MODEL` | Claude Code's default | Model of the Claude review, the simplification pass and the Task check. |
| `SF_CODEX_MODEL` | Codex's default (your `~/.codex/config.toml`) | Model of the gate, passed as `--model`. |
| `SF_SMOKE_MODEL` | `haiku` | The Claude model of `sf smoke` (Implementer, review, Task check). |
| `SF_SMOKE_CODEX_MODEL` | Codex's default | The gate's model in `sf smoke`. |
| `SF_CLAUDE` | the Claude Code binary bundled with the Agent SDK | Absolute path of another Claude Code executable. A relative path is refused. |

### Sandbox and marked paths

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SF_SANDBOX` | on | `off` | Job agents require the guarded sandbox. With `off`, they refuse to start. |
| `SF_SANDBOX_DOMAINS` | empty | comma-separated host names, `*.` allowed in front | Extra hosts sandboxed commands may reach besides `registry.npmjs.org`, for example a private registry your tests need: `npm.example.com,*.pkg.example.com`. |
| `SF_SANDBOX_ALLOW_READ` | empty | comma-separated paths relative to the home directory, no `..`, no `~`, not absolute | Toolchain folders of your home directory a job's sandboxed commands may read besides the kept ones (the Node toolchains, Git's configuration), for example `.m2/repository,.gradle/caches`. An entry that is, holds or lies in a denied path (`.ssh`, `.config`), or that is or holds the home directory itself (`.`, a link to it), stops the session with `invalid_config` ([the trust model](trust-model.md#the-home-directory)). |
| `SF_SENSITIVE_PATHS` | empty | comma-separated globs | Paths added to the built-in sensitive paths (manifests, lockfiles, CI, IDE and agent files, root dotfiles). A sensitive path the Task's `may_touch` does not name must be accepted by a reviewer. A settings file's list `reviews.sensitive_paths` replaces this one whole (`[]`: none); the built-in paths always count, and a job keeps what the files said when it started. A targeted plan revision never adds such a path to `scope`; it asks. |

### Hand-over

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SF_HANDOFF` | `checkout` | `checkout`, `off`, empty | `checkout`: a ready job is handed over to the workspace's checkout by itself; `off`: it waits in `ready_for_human_review`. A workspace's own `handoff` wins ([below](#the-workspace-registry-workspacesjson)). |

### Rules budget

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SF_RULES_MAX_BYTES` | `49152` (48 KiB) | positive integer up to 16 MiB | The budget of rules-file content: a job whose rule files need more does not start ([Coding rules](#coding-rules)). |

### Dashboard, ports and paths

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SF_PORT` | `8787` | `0` to `65535` (`0`: any free port) | Port of the MCP server, `http://127.0.0.1:<port>/mcp/<token>` ([The MCP token](#the-mcp-token-mcp-token)). The tunnel script uses the same port (it asks `sf mcp-url --port`). With `0`, `sf mcp-url` and the tunnel script ask the running `sf serve` for the port it bound; without one they stop with `mcp_port_unknown`. An invalid value is `invalid_port`. |
| `SF_DASHBOARD_PORT` | `8788` | `0` to `65535` | Port of the dashboard, `http://127.0.0.1:<port>/d/<token>/`. Opening that URL sets the cookie `sf_dashboard_<port>` (`HttpOnly`, `SameSite=Strict`), so `http://127.0.0.1:<port>/` works without the token until the token changes. `sf serve` prints the URL with `<token>`; `sf dashboard` prints it in full. |
| `SF_DASHBOARD_REMOTE_ORIGINS` | none | comma-separated `https://<machine>.<tailnet>.ts.net` origins | The addresses of your `tailscale serve` ([The dashboard on your phone](operations.md#the-dashboard-on-your-phone-tailscale)). With them a second listener opens on `SF_DASHBOARD_REMOTE_PORT`, the only one that accepts them; the token (or its cookie) stays required. Anything else (http, another domain, a port or a path) is refused at `sf serve`'s start with `invalid_config`. Read at start. |
| `SF_DASHBOARD_REMOTE_PORT` | `8789` | `0` to `65535`, not `SF_DASHBOARD_PORT`'s value (unless both are `0`) | The remote listener's port on `127.0.0.1`, where `tailscale serve --bg 8789` points. Its token visit sets the cookie `__Host-sf_dashboard` (`HttpOnly`, `Secure`, `SameSite=Strict`), so the phone can bookmark `https://<machine>.<tailnet>.ts.net/`. Approve, Retry, Create merge request and Merge from it need the job's ticket typed again (`confirm_required` without). Read only with `SF_DASHBOARD_REMOTE_ORIGINS`; the same port as the dashboard's is `invalid_config`, a taken one `port_in_use`. |
| `SF_DASHBOARD_REMOTE_LOGINS` | none (required with `SF_DASHBOARD_REMOTE_ORIGINS`) | comma-separated Tailscale logins, compared ignoring case | Who may use the remote port: its every request needs Tailscale's `Tailscale-User-Login` header with a listed login; anything else (a tagged device, Funnel) is an empty 403 and one log line naming the login or `none`. Missing or empty with remote origins is `invalid_config` at start. |
| `SF_DASHBOARD` | on | `off` | `off` starts no dashboard and removes the saved token. |
| `SF_STATE_DIR` | `${XDG_STATE_HOME:-~/.local/state}/software-factory` | path | Jobs, the queue, the socket `sf.sock`, the dashboard token, the MCP token. The socket path must fit 107 bytes (`socket_path_too_long`). |
| `SF_WORKTREE_ROOT` | `<state dir>/worktrees` | absolute path | Where each job's worktree is created: `<root>/<workspace>/<ticket>`. |
| `SF_PLANNING_DIR` | `~/planning` | absolute path | Where `sf planner setup` keeps each workspace's planning copy, `<dir>/<workspace>`, and the planners' prototypes, `<dir>/prototypes/<workspace>/<ticket>/`; a workspace named `prototypes` gets no planning copy. Under your home directory the factory's job sandboxes cannot read it. `sf serve` reads it too, for the prototypes it serves: set it in `machine.env`, since the service copies none from your shell. |
| `SF_PLANNER_TRUST` | `ask` | `ask`, `auto`, empty | Who accepts Claude Code's trust dialog for a planning copy. `ask`: you do, once per copy, with `sf planner trust <workspace>`; `sf planner start` refuses a copy Claude Code does not trust yet. `auto` is your consent, given once: `sf planner setup`, and `sf planner start` for a copy not trusted yet, open Claude Code in the factory's own planning copy in a terminal of their own and accept the dialog as you would, so Claude Code saves the answer itself; only for the folder `sf planner setup` made, and only while it holds none of the repository's Claude Code configuration. Read by those two commands; anything else stops them (`invalid_config`). |
| `SF_CONFIG_DIR` | `${XDG_CONFIG_HOME:-~/.config}/software-factory` | path | The folder of `workspaces.json`, `secrets.env`, `machine.env` and `rules/`. Set it in the environment only: a line in a settings file is refused. |
| `SF_COORDINATOR_WORKSPACE` | `software-factory` | a workspace name | The workspace whose checkout holds your coordinating Claude Code session. Its skill settings are read from `<checkout>/.claude/settings.local.json`: the Skills page has a line at each skill that is not `on` there ([The Skills page](#the-skills-page)), and `sf skills` a column with the setting of every skill. Not registered: no lines and no column (`no_coordinator_workspace`). |
| `SF_ACTOR` | `chat` in a shell that Claude Code started (`CLAUDECODE` set and not empty), else `user` | `chat`, `user`, empty | Who sends what your `sf` commands ask of `sf serve`: `user`, you yourself, or `chat`, your coordinating Claude Code session. Each accepted request that acts on a job leaves the command and this sender in the job's log, but for Reset, Archive and Merged — archive, which archive the job; what the dashboard sends is always the user's. It is only recorded: it allows and refuses nothing. Unset or empty: `CLAUDECODE` decides, as the default says. Any other value that is not empty: the command is refused before anything is sent (`invalid_config`); `sf info`, `sf watch` and `sf update` do not read it. Set it in the shell or before one command (`SF_ACTOR=user sf pause <workspace> <ticket>`), never in `secrets.env` or `machine.env`, which every `sf` command reads. |
| `SF_ENV_FILE` | unset: `secrets.env` and `machine.env` in `<config dir>` | path, or empty for none | The one file to read in the place of [the two settings files](#the-settings-files-secretsenv-machineenv). Set it in the environment only: a line in a settings file is refused. |
| `SF_HANDBOOK` | `factory/HANDBOOK.md` | path | The Handbook served to the Context owner. |
| `SF_TUNNEL_SCRIPT` | `scripts/sf-tunnel.sh` of the clone | path | The tunnel script `sf up` starts. |
| `SF_TUNNEL_HEALTH` | `127.0.0.1:8790` | `host:port` | Where `sf info` asks the tunnel client whether it is ready (`/readyz`). |

### The ChatGPT tunnel (scripts/sf-tunnel.sh)

The tunnel wrapper `scripts/sf-tunnel.sh` reads three settings of its own (and `XDG_CONFIG_HOME`
for their defaults). It is a shell script, not an `sf` command: it reads them from its environment
only. The steps that need the MCP token it leaves to the `sf` CLI (`sf mcp-url`), which reads
`secrets.env` and `machine.env` itself, so `SF_PORT` and `SF_STATE_DIR` set only there
count. Started by `npm start` (`sf up`) it inherits the environment of `sf`, which includes the values
from these files; started by `npm run tunnel` or by hand it reads none of them, so export its own
settings in that shell. Give `init`, `set-key`, `check` and `run` the same values: `check` (and
so `run`) refuses a profile whose key reference is not the current key file.

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SF_TUNNEL_KEY_FILE` | `${XDG_CONFIG_HOME:-~/.config}/software-factory/tunnel-runtime.key` | a file path | The file that holds the tunnel's runtime key. `set-key` writes it (mode 0600, its directory 0700), `init` writes a `file:<path>` reference to it into the profile, and `check` requires it to exist, be non-empty, have mode 600 and not hold a `tunnel_id`. Example: `SF_TUNNEL_KEY_FILE=/home/you/.secrets/sf-tunnel.key`. |
| `SF_CLI` | `factory/bin/sf` of the script's own repository | a path to an `sf` executable | The CLI the wrapper calls for `sf mcp-url`. Without it the factory must be built (`factory/dist/src/cli.js`); else the wrapper says to run `npm run setup`. |
| `TUNNEL_CLIENT_PROFILE_DIR` | `${XDG_CONFIG_HOME:-~/.config}/tunnel-client` | a directory path | The directory of tunnel-client profiles; the wrapper's profile is `<dir>/software-factory.yaml`, created by `init` and read by `check`, `doctor` and `run` (passed to `tunnel-client` as `--profile-dir`). Example: `TUNNEL_CLIENT_PROFILE_DIR=/home/you/.config/tunnel-client-work`. |

For example, to keep both in another place:

```sh
export SF_TUNNEL_KEY_FILE=/home/you/.secrets/sf-tunnel.key
export TUNNEL_CLIENT_PROFILE_DIR=/home/you/.config/tunnel-client-work
scripts/sf-tunnel.sh init tunnel_<your id>
scripts/sf-tunnel.sh set-key
scripts/sf-tunnel.sh check
```

The MCP URL follows `SF_PORT`: `init` gives tunnel-client `http://127.0.0.1:<port>/mcp`, and
`init`, `run` and `doctor` set the profile's MCP `url` line to `http://127.0.0.1:<port>/mcp/<token>`
(`sf mcp-url --write-profile`). The health address `127.0.0.1:8790` is fixed in the script (`sf
info` reads it through `SF_TUNNEL_HEALTH`). See the [connection runbook](../runbooks/chatgpt-connection.md).

### The MCP token (mcp-token)

The MCP endpoint answers only a request with the factory's MCP token (SF-099): as the path
`http://127.0.0.1:<port>/mcp/<token>`, or as `Authorization: Bearer <token>` on `/mcp`. Anything
else is `401`.

- **The file**: `mcp-token` in the state directory, mode 0600: 64 lower-case hex digits, the
  dashboard token's format, a value of its own. The first `sf serve` creates it; later starts keep
  it. A file that is not a valid token stops `sf serve` with `invalid_mcp_token` (it is not
  replaced silently: the tunnel would hold the old one). A valid file with a wider mode (`0644`)
  is narrowed to 0600 at the start, with a warning to rotate it (others may have read it); a link,
  a directory or a file of another user in its place stops `sf serve` with `unsafe_mcp_token`.
  While serving, the file is read on every
  request: a file that cannot be read or is invalid refuses every request (`401`, one log line a
  minute at most, naming the error, never a value).
- **`sf mcp-url`** prints the URL with the token, for an MCP client such as Claude Code;
  `--header` prints `http://127.0.0.1:<port>/mcp` and the `Authorization: Bearer` header instead;
  `--port` the port only. Without a token file it fails with `no_mcp_token`: start `sf serve` once.
  The port is `SF_PORT`; with `SF_PORT=0` (any free port) it is the one the running `sf serve`
  bound, asked on its socket, and without a running `sf serve` the command stops with
  `mcp_port_unknown` (`--probe` exits 2: nothing answers). `sf info` then shows `any free port`.
- **Rotating**: `sf mcp-url --rotate` writes a new token over the existing file (an invalid one too),
  with or without a running `sf serve`; without a file it fails with `no_mcp_token` (the first token
  is `sf serve`'s to make). A running `sf serve` answers only the new one from its next request. Restart the tunnel (`npm run tunnel` again, or `sf up`) and give other
  clients the new URL.
- Every other output (`sf serve`'s start lines, `sf info`, logs, the tunnel's lines) shows the URL
  as `/mcp/<token>`, never the value.

### Queue

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SF_MAX_JOBS` | `3` | positive integer, used as 1 to 20 | The queue's limit `max_running` only while `queue.json` does not exist yet; a value above 20 is taken as 20. After that the limit is changed with `sf queue limit` or the board ([Queue settings](#queue-settings)). |

### Notifications

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SF_DESKTOP_NOTIFY` | on | `off` | The desktop notification through `notify-send` (when it is on `PATH`). |
| `SF_NOTIFY_ITERATIONS` | off | `on` | Also notify every published iteration (`awaiting_review`). |
| `SF_NTFY_URL` | unset | URL | An ntfy topic for phone notifications, for example `https://ntfy.sh/<a long unguessable topic>`. Unset: no ntfy. |
| `SF_NTFY_TOKEN` | unset | token | Sent as `Authorization: Bearer <token>` to an ntfy server that needs it. |

The factory notifies `ready_for_human_review`, `handed_over`, `needs_human`, `paused`,
`waiting_limit`, `pushed`, `completed` and `failed`, and an automatic Task check that is not ready.
`sf notify-test` sends one test notification on every channel.

### Push and merge request providers

Pushing needs no factory setting: the factory runs `git push origin <branch>` with your own Git
configuration and credentials (SSH key or credential helper). The tokens below are for the
merge request actions (`sf mr create`, `sf mr merge`, `sf mr status`, the Merge request screen's
*Push and open MR*), and the GitHub token also for the
[tests on GitHub's machines](tests-on-github.md).

| Key | Default | Meaning |
| --- | --- | --- |
| `SF_GITHUB_TOKEN` | unset | For workspaces whose `origin` is on `github.com`: a fine-grained token on the repository with Pull requests read and write, Contents read and write (write for merging), Checks read; for [tests on GitHub's machines](tests-on-github.md) in a private repository, Actions read too. Sent only to `https://api.github.com`. Unset: the actions are off, `mr_token_missing`, and the tests run on this machine. |
| `SF_GITLAB_TOKEN` | unset | For workspaces whose `origin` is on `gitlab.com`, or on the host of `SF_GITLAB_URL`: a token with scope `api`, sent only to that GitLab's API. Any other host gets no token (`mr_host_unsupported`). |
| `SF_GITLAB_URL` | unset (`https://gitlab.com/api/v4` for `gitlab.com`) | Required for a self-hosted GitLab: its API base, such as `https://git.example.com/api/v4`. `https` (or `http` on loopback only); no credentials, query or fragment. Set, the token goes only to this host, and workspaces on other hosts, `gitlab.com` included, are refused (`mr_host_unsupported`). |

`GITHUB_TOKEN`, `GITLAB_TOKEN` and `OPENAI_API_KEY` are not read by the factory. The Codex gate
uses your Codex login (`codex login`), not an API key. `CODEX_HOME` (Codex's own setting, default
`~/.codex`) is read by the factory only to recognise and withhold Codex's home in the logged gate
output; the factory never moves it.

### For tests only

These keys exist for the factory's own tests. Never set them in real use: they point the factory
at fake hosts or open test-only paths. The test suites set them themselves.

| Key | Default | Allowed | Meaning | Example |
| --- | --- | --- | --- | --- |
| `SF_GITHUB_API` | `https://api.github.com` | an `http` or `https` URL without credentials, query or fragment, on loopback only (host `127.0.0.1`, `localhost` or `[::1]`); anything else is refused at start (`invalid_config`); empty means the default | The GitHub API base of the merge request actions, so the tests can use a fake GitHub on loopback; `SF_GITHUB_TOKEN` is then sent there. A trailing `/` is dropped. Read by `sf serve`, the job runners and `sf info`. | `SF_GITHUB_API=http://127.0.0.1:9123` |
| `SF_TEST_HOOKS` | off | exactly `on` turns it on; any other value is off | `sf serve` also answers the socket commands `check` (a job's last Report and Patch), `fix` and `clean` (a reviewer's verdict without a review session), so the end-to-end tests drive the cycle step by step. No `sf` command sends them. It also allows `SF_TEST_TASK_CHECK_DELAY_MS`. | `SF_TEST_HOOKS=on` |
| `SF_TEST_TASK_CHECK_DELAY_MS` | unset: the automatic Task check runs 60000 ms (60 s) after its last trigger | digits only (`0` and up), in milliseconds; read only when `SF_TEST_HOOKS=on` and the automatic checks are on; any other value is ignored | A shorter wait from the last trigger to the automatic Task check, for the tests. | `SF_TEST_HOOKS=on SF_TEST_TASK_CHECK_DELAY_MS=200` |
| `SF_BROWSER_HEADED` | unset: headless | exactly `1` shows the window; any other value stays headless | Read by the browser tests (`factory/test/browser/support.ts`), not by the factory: Chrome opens with a visible window during `npm run test:browser`. | `SF_BROWSER_HEADED=1 npm run test:browser` |

### For running the tests

Read by `factory/scripts/run-tests.mjs` (`npm test`, `npm run test:browser`), not by the factory. Set
them in the shell that runs the tests, not in the settings files. `npm test` runs it with
`NODE_OPTIONS="--max-old-space-size=4096 $NODE_OPTIONS"`, and each test file's process inherits that,
so the unit tests' Node heap is capped at 4096 MB; a `--max-old-space-size` in your own
`NODE_OPTIONS` comes later and wins (`NODE_OPTIONS=--max-old-space-size=8192 npm test`).

| Key | Default | Allowed | Meaning | Example |
| --- | --- | --- | --- | --- |
| `SF_TEST_CONCURRENCY` | unset or empty: half the cores (`os.availableParallelism()`), rounded down, at least 1 | a positive integer (digits, no sign, no leading zero); anything else stops the run with exit code 2 before a test runs | The number of test files `node --test` runs at once (`--test-concurrency`). | `SF_TEST_CONCURRENCY=4 npm test` |
| `SF_TEST_BUSY_LOAD` | unset or empty: 0.75 times the machine's cores (`os.cpus()`, not a CPU quota's), unrounded (15 on 20 cores) | a positive number, digits with an optional fraction (`12`, `12.5`, `0.5`); anything else (`0`, `.5`, `12.`, `1e3`, `-1`) stops the run with exit code 2 before a test runs | The busy limit of the 1-minute load average. At or above it a run gives way: no further file starts while another file of the run is running, until the load drops below it, so the run starts fewer files at once and always has one running. A file killed at its limit while the load is at or above it gets the retry of a failed file. | `SF_TEST_BUSY_LOAD=10 npm test` |
| `SF_TEST_NICE` | unset or empty: nice 10 | exactly `0`; anything else stops the run with exit code 2 before a test runs | `0` leaves the priority of the tests alone; otherwise `node --test` and every test process it starts run at nice 10. A priority that cannot be set prints one warning and the tests still run. | `SF_TEST_NICE=0 npm test` |
| `SF_TEST_PART` | unset or empty: every test file | `<part>/<parts>`, both whole numbers from 1 to 99 without a leading zero, the first at most the second; anything else stops the run with exit code 2 before a test runs | The run takes this part of its test files, so several machines can share a whole run. The parts are the same on every machine, and every file is in exactly one of them; the times in `factory/test/file-times.json` keep the parts of `npm test` about equally long. The run says first how many files its part has; a part without files passes. Used by [the whole test on GitHub's machines](tests-on-github.md). | `SF_TEST_PART=1/12 npm test` |

The full table with every detail is in the reference,
[Environment](../../factory/README.md#environment).

## The workspace registry (workspaces.json)

`<config dir>/workspaces.json` lists your repositories. `sf workspace add` and the dashboard's
**Workspaces** page (`#settings/workspaces`) write it. You may edit it by hand, and it is read
at every use. An unknown key, at the top or in an entry, makes the whole file invalid, and `sf serve`
refuses to start (`registry_invalid`). The one exception is a job's runner (`sf run`), which may
have been built before an update added a setting: it leaves out the keys it does not know inside an
entry and its nested settings, and names them in one line of the job's `runner.log` at each read.

The top level is `{"workspaces": {<name>: <entry>}}` and, optionally, the morning digest's
`"digest"` settings and the daily worklog's `"worklog"` settings (below). A **name** is 1 to 64 characters of
`a-z`, `0-9` and `-`, starting and ending with a letter or digit.

| Field | Required | Allowed | Meaning |
| --- | --- | --- | --- |
| `read_checkout` | yes | an absolute path (`~` is not expanded in the file) | Your local checkout: the root of a non-bare Git work tree. Task files live in its `.software-factory/` (added to its `.git/info/exclude`); every job's worktree is created from it; the hand-over checks the branch out in it. |
| `work_checkout` | no | an absolute path | Retired. Still accepted and checked as an absolute path, then ignored: every job uses a worktree of `read_checkout`. When it differs from `read_checkout`, `sf serve` prints one warning. `sf workspace add --work` is refused. |
| `handoff` | no | `"checkout"` or `"off"` | The workspace's own hand-over setting; wins over `SF_HANDOFF`. Use `off` for a checkout that must not be switched to every job's branch. |
| `color` | no | `blue`, `teal`, `green`, `olive`, `orange`, `red`, `purple`, `grey` | The colour of the workspace's stripe and chip on its cards. Without it, one is picked from the name. |
| `label` | no | text, 1 to 24 characters, one line | What the workspace's chip on the dashboard's cards says instead of its name, for names that start alike: `second` for `app-frontend-second`. Without it the chip shows the whole name. Set it with `sf workspace add --label <text>` (`""` removes it) or the workspace's Edit on Workspaces (empty: the name). |
| `notify` | no | `"full"`, `"brief"` or `"off"` | How much the notifications of the workspace's jobs and Task checks tell. `full` (absent): all of it. `brief`: ntfy gets the title, priority and tags and one line, the workspace's name (and an error's code when the job has one; a "plan not ready" Task check keeps its counts); no branch, path, error message, MR title or link. The desktop notification stays full, since it does not leave the machine. `off`: none on either channel. Health, usage limit reset and digest notifications ignore it. Read for each notification, so a change applies to the next one. Set it with `sf workspace notify <name> full\|brief\|off`; the dashboard's Edit keeps it. |
| `rules_skip` | no | a list of paths or globs | Repository rule files not given to the agents ([Coding rules](#coding-rules)). Only by editing the file. |
| `description` | no | text, at most 2,000 characters | What the repository is, for the morning digest. Without it the digest reads the first paragraph of the repository's `README.md` (else its `package.json`'s `description`). When it and the Git data disagree, the data wins. |
| `app` | no | text, 1 to 64 characters | Workspaces with the same app share one daily and are compared in "One ticket across the app" (a backend and its frontend). Without it the workspace is its own app. |
| `digest` | no | `{"track": true/false, "my_work": true/false}` | `track`: follow the repository in the morning digest. `my_work`: your commits and the factory's finished jobs here go into the daily of its app. Absent: both off. |
| `guard` | no | `true` or `false` | `true`: the workspace is public; its pushes and MR texts are checked for the names of your other workspaces and your private list ([The guard](#the-guard)). Absent: `false` (secrets are still checked). Turn it on for `software-factory`. Only by editing the file. |
| `product` | no | `true` or `false` | `true`: a product repository, whose merge requests colleagues review. The MR text the Implementer writes is refused (`mr_text_invalid`, naming the line) as well when its prose says how the change was made: "the user decided", "chose", "asked" or "wants", "the coordinator", "hand-over(s)", "iteration(s)" or "the Task" (capital T), an id of one or two capital letters and digits (`RC-2`; put a real two-letter ticket key in backticks), or a heading about findings. Code and inline code are not checked; the text you save on the Merge request screen is not checked for it. Read at Clean, so a change applies to the next MR text. Absent: `false`, the factory's own MR texts may speak of iterations and hand-overs. Only by editing the file; the Edit keeps it. Example: `"product": true`. |
| `auto_queue` | no | `true` or `false` | `true`: a ticket joins the run queue by itself when a Task check of it ends ready (automatic, or the dashboard's Check) or `write_task` finds it needs no check. The parts of one ticket (`part_of`, `slice`) stand in the order of their numbers. Not when it is already queued, has a live job, is a skeleton, or you removed it from the queue since its Task file last changed. Its history says "Queued by itself after a ready check"; no notification. Absent: `false`, nothing joins by itself. Only by editing the file; the Edit keeps it. |
| `auto_planner` | no | `true` or `false` | `true`: in New ticket, when the workflow has an Implementer and **Claude** is the planner, *Create only* works like *Create and plan*. Once the ticket and its images are stored, its planner session starts, so your phone tells you when the planner waits for you; the planning copy must be set up and trusted first. A refused start leaves the ticket created and says why in the dashboard's message; nothing retries; a page closed before the images are up starts nothing. ChatGPT tickets are not affected. Absent: `false`. Set it with `sf workspace auto-planner <name> on\|off`; the dashboard's Edit keeps it. |
| `auto_land` | no | `true` or `false`; only for the workspace named `software-factory` without `product` | `true`: `sf serve` lands this workspace's ready jobs by itself, one at a time: it pushes, opens the merge request, runs the merge check and merges, and archives the job and its Task file. Whether it also installs what it has landed says the next row, `auto_land_update`. A job that continues another ticket's merge request, waits for an unmerged `lands_after` or `builds_on` ticket, was handed over, or lacks a proved review, test or e2e pass stays with you. A conflict, or a merge check that failed twice, sends the job back with main merged into its branch and a Fix; the recovered branch gets one more commit and a plain push, never a rebase or force push. Simplification suggestions are skipped by the rule. Any other workspace, or one with `product`, is refused (`registry_invalid`). Absent: `false`. Set it by editing the file, or with **Land it on its own** under "When a job is ready" in the workspace's Edit on Workspaces: only Edit offers it (Add never does), only for this workspace, and only on this machine's dashboard (from another device `auto_land_local_only`); it saves `handoff: "off"` with it, and choosing another option removes the key. |
| `auto_land_update` | no | `true` or `false`; only for the workspace named `software-factory` without `product` | Holds only while `auto_land` is on. Absent or `true`: `sf serve` installs what it has landed by itself with `sf update --auto`, at a calm moment. With no job at work in any workspace, that is at once. Otherwise it is from an hour after the oldest landing that is not installed, once no job prepares its merge request, or within five minutes after a landing when the jobs that prepare theirs still have their whole test before them. It waits while the run queue is held, a landing is not finished, or a plan check, a plan revision, a hand-over, a merge check, a digest or a worklog runs, and until no planner session that the factory started was at work for ten minutes, however long that takes. A chat over MCP does not count as planning here. The running jobs are paused and resumed as by `sf update`. It needs `sf serve` as the active service; otherwise it changes nothing. A failed update, a setting that cannot be used, an install that is not clean or not on `main`, and a smoke test that failed twice hold the run queue, unless it is held already, and notify you: `sf queue release` goes on, and what is still not installed is tried again. After every try that installed nothing, also when only the jobs did not settle in time or the fetch failed, the next one comes 30 minutes later at the earliest; the third in a row notifies you. `sf queue list` says what is not installed yet and what it waits for, and `update-auto.log` in the state directory holds the output. `false`: never; run `sf update` yourself. Set it only by editing the file; it takes effect without a restart. |
| `issue_import` | no | `{"on": true/false, "prefixes": [...], "site": "...", "hook": "..."}` | The factory may read this workspace's Jira issues through Claude Code's Atlassian MCP server (`atlassian`, `https://mcp.atlassian.com/v2/mcp`, which you add and sign in to in Claude Code: the factory stores no Jira token). `prefixes`: 1 to 20 issue key prefixes (`ABC` for `ABC-123`); a key with any other prefix is refused before anything runs. `site`: the Jira site's host (`example.atlassian.net`). `hook`: the absolute path of your PreToolUse allowlist hook for the Atlassian tools, which the factory runs on every call of the read and whose refusal, failure or rewrite refuses the read. The issue's images are listed by name with their links, not attached. Absent or `"on": false`: no import. Only by editing the file; the Edit keeps it. |
| `test_command` | no | a shell command, 1 to 2,000 characters, no NUL | The factory runs it itself (`sh -c` in the job's worktree) before a job is ready: after the clean review, before the MR text. It runs in a sandbox without network, with the worktree, private scratch and private `/tmp` writable and your credentials and the factory's files hidden ([Trust model](trust-model.md)), so the dependencies must already be installed in the worktree (with `test_merged`, in the merge's new worktree). Exit 0 passes. Exit 126 or 127 stops with `command_unavailable`. Other nonzero exits and `SF_TEST_TIMEOUT_MS` send a `Tests` Fix (twice at most, then `tests_failed`). If the sandbox cannot start, including when `bwrap` is missing, the job stops with `sandbox_unavailable` or asks for a decision. With `run_on: github` in the workspace's workflow file the run goes to [GitHub's machines](tests-on-github.md) instead, and comes back to this machine when GitHub gives no result. The MR text lists the result in words, without the command, under `### Checks`; a workspace with [headings of its own](planning.md#the-form-of-a-merge-request) says where, or leaves it out. Without a test command there is no run. If the command is required, the job stops with `tests_unavailable` before Commit. Add the command and Retry. `sf workflow validate` and the job's Stream report the missing command. Only by editing the file; the Edit keeps it. Needs `bwrap` (bubblewrap) installed. |
| `test_merged` | no | `true` or `false` | `true`: once the target branch has moved since the job's base, MR preparation runs `test_command` on the reviewed change merged into the target as it is then, in a new worktree, as the merge check before `sf mr merge` does, and not on the job's worktree. The command must then install or link its dependencies itself. A failure there comes back to the Implementer as a Tests Fix that names the target; the job's worktree then stands on the target with the change merged in, uncommitted, whenever the factory can move it. When the change conflicts with the target and the worktree can move, no test runs: the Implementer gets a `Conflict` Fix and resolves the conflict there, and that round counts toward no limit. Otherwise the tests run on the worktree, and the rebase at Commit meets the conflict. A job that builds on another ticket (`builds_on`) runs its tests on the merge once that ticket is merged, with Git 2.40 or later, and when its change leaves the submodules as they are; otherwise they run on its worktree. The tests binding's frozen `settings.merged` wins. A quality-floor Retry runs on the job's worktree. Absent: `false`. Only by editing the file; the Edit keeps it. |
| `e2e_command` | no | a shell command, 1 to 2,000 characters, no NUL | The workspace's end-to-end specs, run by the factory after `test_command` (when there is one) passed or was accepted, and before the MR text, in the same sandbox, but with the ports of `e2e_ports` reachable, and one run at a time on the machine (the e2e lock, `e2e.lock` in the factory's state directory, by default `~/.local/state/software-factory/e2e.lock`; a script of yours takes it with `flock ~/.local/state/software-factory/e2e.lock <command>`). The command gets `E2E_CHANGED_FILES`, the path of a file with the job's changed paths, one per line, and `E2E_BASE_COMMIT`, the commit the change starts from, so it can pick the specs to run. To remember something for the job's next e2e run, for example which specs passed on which file contents, it may leave a file `state` in the folder `E2E_ARTIFACT_DIR` names: any bytes, at most 256 KiB, a regular file and no link. The next run of the same job finds a copy there before it starts, in a new worktree too; a Restart starts without one. A run that passed, or failed with an exit from 1 to 125 of its own, replaces what is remembered; one that left no such file or one the factory refuses (too large, a link), timed out, was stopped or could not run changes nothing. A line of its output that begins with `E2E-FAILED: ` names a failing test (at most 50 are kept). Exit 0 passes; another exit or `SF_E2E_TIMEOUT_MS` sends an `E2E` Fix with the failing tests and the end of the output (twice at most, then `e2e_failed`); exit 126 or 127 says it cannot run (`command_unavailable`, never a Fix). Before such an exit a line that begins with `E2E-CANNOT-RUN: ` says why, for example `echo "E2E-CANNOT-RUN: the dependencies are not installed"; exit 127`: the stop shows the words of the last such line (at most 200 characters), and its notification too. The tools it needs from your home directory must be readable in the sandbox: the kept paths, or add them to `SF_SANDBOX_ALLOW_READ`, for example `.cache/Cypress`. Where the MR text lists the result of the test command, it lists this one after it, in words too. Absent: no run. Only by editing the file; the Edit keeps it. |
| `e2e_ports` | no | 1 to 8 distinct ports from 1024 to 65535; only with `e2e_command` | The ports of this machine's `127.0.0.1` the e2e run may reach, for example `[8080, 4200]` for a backend and a dev server; nothing else is reachable. A port silent before launch gives `e2e_unavailable`. A port lost during a failed run gives `command_unavailable`. Start the backend, then Retry when offered. Absent: no port. Only by editing the file; the Edit keeps it. |
| `job_node_heap_mb` | no | a whole number of MB, 1 or more | Caps Node's old-space heap in the processes the workspace's job agents start: every Claude Code session of the job's runner (the Implementer's turns, the Claude review and the runner's other read-only sessions such as the last review and the simplification pass; through its settings' `env`, which it passes on to every command it runs; Claude Code itself is not capped) and every Codex run of the runner (the gate) get `NODE_OPTIONS=--max-old-space-size=<MB>`, so a runaway Node test in a job fails at the cap instead of filling the machine's memory. A package script that sets its own `NODE_OPTIONS` decides for the processes it starts; when it appends its own `--max-old-space-size` after the inherited options, as `NODE_OPTIONS="$NODE_OPTIONS --max-old-space-size=8192"`, Node uses that later flag. The job's runner reads it once, when it starts: a change applies to runners started after it. It does not change the heap of `test_command` and `e2e_command`, which follows `SF_TEST_HEAP_MB`. Absent: no `NODE_OPTIONS` for the agents, not even yours. Only by editing the file; the Edit keeps it. |
| `last_review_skill` | no | an absolute path to a folder that holds a `SKILL.md` | A last review follows this skill when the workflow reaches its enabled step. It reads the Task and the change before Commit, with the step's model and the job's review turn cap. Comments are advisory unless the workflow holds for a `last_review_comments` decision. An ordinary failure retries once if the run is still admitted. A second stops preparation with `last_review_failed`. If Retry reaches the step after you remove its only skill, it stops with `mr_failed`. To skip it, disable the step and Restart with *Keep the files*. The job copies the folder at its first last review and keeps that copy. The step's skills list takes precedence, even when empty ([A step's own list](#the-agents-skills)). Prefer naming the installed skill there. `sf serve` warns when a workspace uses this key. Only by editing the file. The Edit keeps it. |

The top-level `digest` sets the morning digest; every key is optional:

| Field | Default | Meaning |
| --- | --- | --- |
| `times` | `["08:00"]` | 1 to 4 local times (`HH:MM`, 00:00 to 23:59, no time twice, any order) after each of which `sf serve` makes a digest that refreshes the brief. A file with the older `"at": "HH:MM"` still works as one time; a save from the dashboard replaces it with `times`. |
| `weekdays_only` | `true` | No digest on Saturday and Sunday; Monday's covers the weekend. |
| `model` | `"sonnet"` | The model of the digest's session. Only by editing the file. |
| `language` | `"English"` | The language of the digest's text (1 to 40 characters). |

`sf serve` rereads the file at every check (once a minute), so a change applies without a restart.

### The daily worklog (`worklog`)

The top-level `worklog` makes the factory propose your work time of each working day, for you to
edit and approve on the dashboard or with `sf worklog`. It is off unless `"on": true`: absent or
off, nothing runs and nothing is written. Everything personal (your rules, meetings, ticket
mappings, calendars) lives in the proposal command and your own files, never in the factory.
Approving a day marks it approved; it writes nothing to Jira.

| Field | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `on` | `false` | `true` or `false` | Whether the worklog runs. Turning it on from the dashboard is refused (`worklog_command_missing`) while the command is not an executable file. |
| `command` | the factory repository's `scripts/worklog/propose.sh` | an absolute path | The proposal command (below). Set only on this machine's dashboard or in the file, never from another device (`command_local_only`). |
| `day_minutes` | `480` | a whole number from 60 to 720 | Your daily target in minutes. |

Example: `"worklog": { "on": true, "command": "/home/you/bin/propose-worklog", "day_minutes": 480 }`.
An unknown key makes the whole file invalid, as everywhere in this file.

**When it runs.** The first check that finds it on records that day as the switch-on date (in
`<state dir>/worklog/meta.json`; turning it off and on again starts anew). On Monday to Friday
(whatever the digest's `weekdays_only` says), at or after the earliest of the digest's `times`, and
whether or not a workspace follows the digest, it proposes the previous working day (Monday's run
proposes Friday). A day missed (the machine was off) is caught up: each check proposes the oldest
working day without a record, from the working day before the switch-on date or 10 working days
back, whichever is later, up to the previous working day. One run at a time. **Generate now** proposes
a pending day again. A failed day has **Run it again** instead, and **Run all** for the days that
failed for the same reason ([Failed days](worklog.md#failed-days)). `sf worklog run [YYYY-MM-DD]`
takes both, one day at a time. The day is a Monday to Friday before today and at most 60 days ago. The
rows you edited or added and the rows already in Jira stay, the untouched proposed rows, the left out
items and the meetings are replaced.

**The command.** The factory runs `<command> <YYYY-MM-DD>` without a shell, in
`<state dir>/worklog/`, with the agents' session environment plus `HOME`, `PATH` and the factory's
`SF_CONFIG_DIR` and `SF_STATE_DIR` as absolute paths (no other `SF_*` variable). It is stopped (its whole process
group) after 15 minutes; when the command ends, what it left running in its group is stopped too. It
prints one JSON document on stdout, of any size (kept in a file in `worklog/` until it ends); stderr and the exit code
are kept as the run's log (its last 64 KB), after a successful run too. A non-zero exit, output that is not a valid
proposal for the date asked, or the timeout leaves the day `failed` with the reason and the log; run
it again once fixed.

**The proposal** (version 1), strict at every level, so an unknown key is refused:

| Key | Required | Allowed |
| --- | --- | --- |
| `version` | yes | the number `1` |
| `date` | yes | `YYYY-MM-DD`, the date given as the argument |
| `rows` | yes | the rows: `issue` (a Jira key such as `ABC-1`), `minutes` (a whole number, 1 to 720), `comment` (up to 500 characters), `kind` (`task` or `meeting`), optional `started` (local `HH:MM`) and optional `worklog_id` (a string, set when the row is already in Jira) |
| `left_out` | yes | the items the command did not make rows of: `label` and `reason` (each up to 200 characters), optional `issue`, `minutes`, `comment` and `kind` as in `rows` |
| `meetings` | yes | the day's meetings: `start` and `end` (local `HH:MM`), `title` (up to 200 characters), optional `issue`, optional `status` (`logged`, `declined` or `not_logged`) |
| `note` | no | up to 2,000 characters |

```json
{
  "version": 1,
  "date": "2026-11-09",
  "rows": [
    { "issue": "ABC-1", "minutes": 240, "comment": "Report export", "kind": "task" },
    { "issue": "ABC-2", "minutes": 30, "comment": "Planning", "kind": "meeting", "started": "10:00" },
    { "issue": "ABC-3", "minutes": 60, "comment": "Review", "kind": "task", "worklog_id": "10001" }
  ],
  "left_out": [{ "label": "Lunch walk", "reason": "not work" }],
  "meetings": [{ "start": "10:00", "end": "10:30", "title": "Planning", "issue": "ABC-2", "status": "not_logged" }],
  "note": "No commits after 16:00."
}
```

Each day is kept in `<state dir>/worklog/<YYYY-MM-DD>.json`: `pending` (to edit, approve or
dismiss), `failed` (to run again or dismiss), `approved` or `dismissed` (on vacation, logged by hand,
or another reason). Rows with a `started` keep it; meeting rows with one block their time; the other
rows follow from 09:00 in list order. Approved and dismissed days are removed after 60 days; open
ones stay. `sf worklog list`, `show <date>`, `run [<date>]`, `approve <date>` and
`dismiss <date> vacation|by_hand|other` go through `sf serve`.

A full example for two workspaces that the parser accepts (write your real home directory instead
of `/home/you`):

```json
{
  "workspaces": {
    "my-app": {
      "read_checkout": "/home/you/work/my-app",
      "handoff": "checkout",
      "color": "blue",
      "rules_skip": ["docs/internal/**", "CONTRIBUTING.md"]
    },
    "my-api": {
      "read_checkout": "/home/you/work/my-api",
      "handoff": "off",
      "color": "teal",
      "app": "my-shop",
      "description": "The shop's backend: orders and payments.",
      "digest": { "track": true, "my_work": true }
    }
  },
  "digest": { "times": ["07:30", "12:00"], "weekdays_only": true, "model": "sonnet", "language": "English" }
}
```

The same from the command line:

```sh
sf workspace add my-app --read ~/work/my-app --handoff checkout --color blue
sf workspace add my-api --read ~/work/my-api --handoff off --color teal
sf workspace add app-frontend-second --read ~/work/app-frontend-second --label second
sf workspace notify my-api brief
sf workspace list
```

`sf workspace add` resolves the path (so `~` and relative paths work there). Run it again with the
same name and path and `--handoff`, `--color` or `--label` to change those fields; without them it
says `workspace_exists`. `sf workspace remove my-api` removes the registration only (nothing on disk
changes). The dashboard's **Settings** menu and the page select open **Workspaces**
(`#settings/workspaces`), **Workflows** (`#workflows`), **Skills** (`#settings/skills`),
**Digest settings** (`#settings/digest`) and **Worklog settings** (`#settings/worklog`).
`#settings` opens Workspaces, `#settings/workflow` opens the settings of a workspace's default workflow,
called "<workflow> in <workspace>", and `#skills` opens Skills.
Leaving a form with changes on Workspaces, Digest settings or Worklog settings asks
"Discard unsaved settings?".

**Workflows** follows the workspace filter. **Your own** workflows come first, under their workspaces.
Below them, **Comes with the factory** has each of the factory's workflows once, with a line for each
workspace that offers it. **New workflow**, **Import** and **Shared settings** stand above the list.

The **default** workflow opens Workflow settings (`#workflow`): choose its name under Your own, or the
workspace in its line under Comes with the factory. The page is called after both, "Classic in
garden-app" for example. **Shared settings** opens the settings that all workspaces share.

**New ticket** in a row uses that workflow. **More** beside it has the other actions: **Export**, which
downloads a workspace's workflow file, **Make default** and **Delete**. A row that has only one of them
and no New ticket shows it without More.

**Make default** is there for every other workflow of the workspace that can be used, but not for one that
starts from the default. It asks first:

- **New ticket** then opens with that workflow chosen, and the workspace's settings apply to it.
- Tasks that name no workflow and have not started use it, after a new plan check where they need one.
  The question names them, and with them the waiting Tasks on a workflow that starts from the default,
  because that workflow changes too.
- Running jobs keep their steps.

It changes one line, `extends`, in `workflows/<workspace>.yaml`, and makes the file when there is
none. The settings have to pass before the change and after it. When they change a step that the
chosen workflow does not have, nothing is written and the page says why. **Classic** goes back to the
settings for all workspaces where they build on it. **Undo** puts the former default back; it stays
until you use it, change a default again, delete a workflow or close this browser tab.

**Delete** is there for every workflow of your own that is not the default, also for one with a fault. To
delete the default, make another workflow the default first. It asks first, and names the Tasks that
use the workflow and have not started: they cannot start until they name another one. Running jobs
keep their steps. The factory's own workflows have no Delete.

- The file is not thrown away. It stays in the settings folder, in `workflows/<workspace>/`, as
  `<name>.yaml.deleted`, until you delete a workflow of that name again.
- **Undo** brings it back as it was. It stays as long as the one of Make default; there is one Undo,
  for the newest change.
- After that you bring it back by hand: rename the file to `<name>.yaml`.

The page of a workflow of your own has **Edit**, which opens its file as text. For the workspace's
default, **Edit this workflow** stands in the YAML view of its settings.

- **Check** says whether the text passes, and marks the line of a fault. It writes nothing.
- **Save** checks the text again and writes the file. A text that does not pass is not saved.
- When the file changed since you opened it, Save refuses and your text stays. **Reload**, clicked
  twice, reads the file again and discards your text.
- A text that you have not saved stays while this browser tab is open, also when you go to another page.
- Running jobs keep the workflow they started with. A Task that uses the workflow and has a plan check
  is checked again after a change.

A file that is not UTF-8 or larger than 65,536 bytes is changed in the settings folder.

**New workflow** and **Import** stand once above the list, with the workspace that they are for. While
the top bar shows all workspaces, choose it there. Both open the same editor, and both only
create: a name in use is refused, also when its file appears before you save. **Change name** then
keeps your text.

- **New workflow** asks for a name and what to start from. **The default, with your settings** runs as
  this workspace usually does, and **Classic with code** as the factory does without the workspace's
  settings. In both you write only what differs. **Own steps without code** has one step that asks you
  a question. **Copy a workflow** takes one of this workspace and leaves it as it is.
- **New workflow from this**, on the page of a workflow that comes with the factory, starts from it.
- **Import** takes a `.yaml` file from your computer and suggests its name. The text stays in the
  browser until you choose **Check** or **Save**.
- An unsaved text stays while this browser tab is open, one of each kind for a workspace.
  **Start over**, clicked twice, discards it.

**Workspaces** lists each workspace with its checkout, what happens when a job is ready and
its live jobs. **Add a workspace** registers one (its name, an absolute path, "When a
job is ready", the description, the colour, the app and the two digest switches). **Edit** below a
row changes the path, "When a job is ready", the description, the colour and the label; the name
stays, and the path cannot change while the workspace has a live job.
**Remove…** removes the registration only, once nothing of the workspace is live. "When a job is
ready" shows `SF_HANDOFF`'s choice until you pick one; Edit of the `software-factory` workspace
also offers **Land it on its own** (`auto_land`, above). **Digest settings** sets `times` (up to
4, comma-separated), `weekdays_only`, `language` and, per workspace, the app and the two digest
switches, with one Save. The Digest page links there. You can also edit the file.

## Norms (norms.json)

`<config dir>/norms.json` holds the numbers and lists you tune by hand, for every workspace at once
and per workspace. You edit it; no command writes it. Every key is optional:

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `slice.change_max_lines` | 400 | an integer from 1 to 100000 | the added plus removed lines, tests included, a slice that changes behaviour aims at; up to one and a half times it needs no reason, beyond that the slice is cut again |
| `slice.change_max_files` | 10 | an integer from 1 to 100000 | the most changed files of such a slice |
| `slice.min_lines` | 50 | an integer from 1 to 100000 | the size under which such a slice should join its neighbour |
| `lead_time_hours.small` / `.medium` / `.complex` | 2 / 4 / 8 | a number above 0, at most 1000 | the target from a job's start to its merge request, by the Task's size |
| `decision_docs` | `GLOSSARY.md`, `docs/adr/**/*.md`, `docs/decisions/**/*.md`, `docs/terminology.md`, `docs/architecture.md` | at most 50 globs relative to the checkout (no leading `/` or `./`, no `..`, no backslash, no braces, parentheses or square brackets: one entry per alternative; `*`, `**` and `?` are fine); `[]` means none | the documents that hold the product's decisions |

```json
{
  "version": 1,
  "slice": { "change_max_lines": 500 },
  "workspaces": { "web": { "slice": { "change_max_lines": 300 }, "decision_docs": ["docs/adr/*.md"] } }
}
```

A value comes from the workspace's entry under `workspaces`, else the top level, else the default;
`slice` and `lead_time_hours` merge key by key, `decision_docs` replaces the whole list.
`sf norms [workspace]` (needs `sf serve`) prints each value in force with its source (`default`,
`file` or `workspace`) and the problems of the whole file, every workspace's entry included.
The Task check uses `slice.change_max_files` for a Task of kind `change` (or none) or `switch`
([Planning](planning.md#the-task-check)), a job's lead-time target is `lead_time_hours` of its
Task's `size`, and the Task check and the reviewers get the documents `decision_docs` matches;
nothing uses `slice.change_max_lines` or `slice.min_lines` yet.

How it differs from the environment file:

- **Read at each use**: an edit applies at the next use, without restarting `sf serve`.
- **Per workspace**: a workspace's entry overrides the top level key by key.
- **A bad value falls back** to the next source (the top level, then the default) and is listed as
  a problem by `sf norms`; a file that is missing or not JSON is the defaults. Nothing stops, where a
  bad environment setting stops `sf serve`.

The reference: [Norms](../../factory/README.md#norms).

## Rule checks (checks.json)

`<config dir>/checks.json` holds the mechanical rules you write per workspace; you edit it, no
command writes it. Default: no file, no rules. A workspace without an entry (or with `[]`) has no
rules and its jobs run as before, except that a problem of the whole file (one that is not JSON,
say) is named once in its jobs' Reports.

```json
{
  "version": 1,
  "workspaces": {
    "web": [
      { "id": "no-console", "message": "No console.log in app code (AGENTS.md, Logging).", "added_line": "console\\.log\\(", "paths": ["src/**"] },
      { "id": "size", "builtin": "changed_files_over_norm" }
    ]
  }
}
```

| Key of a rule | Required | Allowed | Meaning |
| --- | --- | --- | --- |
| `id` | yes | 1 to 64 of `a-z`, `0-9`, `-`, unique in the list | the rule's name in findings and fix items |
| `message` | yes, except for a built-in | one line, 1 to 500 characters | the rule and where it is written: the fix item quotes it |
| `paths` | no (every path) | at most 50 globs relative to the checkout, no `..` | the files the rule looks at |
| `except` | no (none) | as `paths` | the files it skips |
| `added_line` | one kind of the four | a regular expression, at most 500 characters | finds the added lines that match |
| `added_file` | | a glob | finds the added files it names |
| `max_files` | | an integer from 1 to 100000 | finds a change of more files than it |
| `builtin` | | `markdown_outside_scope` or `changed_files_over_norm` | a Markdown file the Task's `scope` does not list; more files than `slice.change_max_files` of the norms, or than the Task's `agreed_files:` |
| `early` | no (`false`) | `true` or `false`; `true` only beside `added_line` or `added_file` | what the rule finds goes back to the Implementer before the reviews |

The file is read at each iteration's publish, without restarting `sf serve`. A bad file stops
nothing: a file that is not JSON gives no rules, and a rule that cannot be parsed is skipped while
the others apply; each problem is named once per job in the Report. `sf checks [workspace]`
(needs `sf serve`) prints the rules and the problems.

Each iteration's change is checked before its review round. The Report gets a `## Rule checks`
section (each finding with its path and lines, or `No finding.`), and each finding becomes a major
fix item of the factory quoting the rule, one per rule and path. The Implementer fixes it or
contests it; a contest the rule still finds is yours to settle (`sf settle`): *Accept risk* drops
that rule on that path. A standing finding never blocks your Accept or the MR preparation.

A rule with `"early": true` saves a review round. What it finds in a new version goes back to the
Implementer at once, in a Fix with the title "Checks", and the reviews read the corrected version. The
same rule at the same path goes back early once. After that the reviews raise it like any other
finding, and also when the job's workflow has no step that can take the Fix. With reviews off nothing
goes back early. `sf checks` marks such a rule with `early`.

The reference: [Rule checks](../../factory/README.md#rule-checks).

## The guard

The guard keeps the names of your other workspaces, your employer, your colleagues and your
secrets out of what the factory publishes. It has two parts:

- **Secrets, in every workspace.** The values of the secret settings of `secrets.env` and
  `machine.env`, also of one that an earlier file hides (every key ending
  in `TOKEN`, `SECRET`, `PASSWORD` or `API_KEY`, and `SF_NTFY_URL`), the dashboard and MCP tokens,
  and well-known key formats (private key blocks, GitHub, GitLab, OpenAI, Slack and AWS keys). You
  set nothing for this.
- **Names, in a guarded workspace.** For a repository that is or may become public, set
  `"guard": true` on its entry in `workspaces.json`; turn it on for `software-factory`:

  ```json
  "software-factory": { "read_checkout": "/home/you/IdeaProjects/software-factory", "guard": true }
  ```

  Its pushes and MR texts are then also checked for the names, Git hosts, ticket keys (`ABC` of
  `ABC-123`) and work email domains of your other workspaces, built from the registry and the jobs
  at each check, and for the terms of your private list.

What is checked in a commit: its message, its added lines and the paths of its new files; also the
branch name and the MR text. The author and committer of a commit (your name and email) are never
checked, so your own Git identity needs no change, even when its email domain is that of another
workspace or on your private list.

**The private list** is `~/.config/software-factory/guard-terms.txt`. It never lives in a
repository and the factory never writes it. One entry per line:

```text
# my employer and colleagues
ACME
Jane Doe
# a regular expression (JavaScript, case-insensitive)
re:jane\s*doe
# a false positive among the automatic terms: drop it
!acme-tools
```

A plain line matches as a whole word, in any case (`ACME` matches `Acme's` and `acme-web`, not
`acmeville`). `re:` starts a regular expression. `!` drops an automatic term (a workspace name, a
host, a key prefix or a domain) that gives false positives; it never drops a line of the list. A
line that is not valid (a broken expression, one that matches the empty text, an empty `re:` or `!`)
stops every check with `guard_terms_invalid` naming its line number.

**The hook.** `sf guard install-hook software-factory` writes a Git `pre-push` hook into your
checkout, so your own pushes are checked too (it refuses to overwrite a hook it did not write).

**See the hits.** `sf guard software-factory` lists what your next push would publish that the guard
refuses, with the matched text: `sf guard software-factory --history` checks every commit, `--branch
<name>` a branch name, `--mr <ticket>` a job's MR text, `--worktree <ticket>` a job's uncommitted
change. It exits 0 without hits and 1 with hits. Only `sf guard` and the hook show the matched text
(never a secret's); every other message names the place only.

**When the guard stops a job** (`guard_hit`):

- **At Clean** (the change): the factory first writes a Fix section `Guard` naming the places, and
  the job goes through a normal fix round. After two such rounds it stops. Remove the text with
  `sf say` (or by hand in the worktree, then `sf say`), or, for a false positive, add a `!` line to
  `guard-terms.txt` and run `sf retry`. `sf guard <workspace> --worktree <ticket>` shows the matches.
- **In the MR text**: the Implementer gets up to two more MR text turns; then the job stops. Tell it
  how to word the text with `sf say`, or run `sf retry` for new turns.
- **At the push** (`sf approve`, Push, `sf mr create`): nothing is pushed and the job is not
  changed. The message names `sf guard <workspace> <commit> --mr <ticket>`; fix the commit, the
  branch name or the MR text (on the Merge request screen), or add a `!` line, and push again.

## The agents' skills

The factory's agents use your installed skills, the ones the `skills` tool keeps in
`~/.agents/skills` (`SF_SKILLS_DIR`) with its `.skill-lock.json`. Which of them an agent uses is
chosen in one place, the workflow files, by step. The factory installs nothing for you: run
`npx skills add <source>` in a terminal, then name the skill in a list. It copies skills in one
place: `sf planner setup` puts the planner's skills into the workspace's planning copy (below).

The factory's own lists stand in its template. You change one by giving a settings file a list at the
same place, always the field `skills`:

| The agent | The places in a settings file | The factory's own list | How the agent gets the skills | The earlier role |
| --- | --- | --- | --- | --- |
| The Implementer | `steps.implement`, `steps.fix` and `steps.mr_text` | `implement`, `tdd`, `code-review`, `grilling` | Mounted read-only where Claude Code looks for your skills; it sees no other. Without `implement`, its prompts name the Task file without `/implement`. | `implementer` |
| The Claude review | `steps.claude_review` | `code-review` | `code-review` is its review method; each other skill is a `<skill>` block in its prompt. | `claude_review` |
| The Codex gate | `steps.codex_gate` | `code-review` | As the Claude review. | `codex_gate` |
| The plan check | `planning.task_check.claude` and `planning.task_check.codex` | none | Each skill is a `<skill>` block in its prompt. | `task_check` |
| The planner | `planning.planner_session` | `grilling`, `prototype` | ChatGPT (the MCP server's instructions): each skill's `SKILL.md` body, in order, after the Quick start. Claude Code: `sf planner setup` copies each skill into the planning copy's `.claude/skills/`, beside the factory's `planning-tasks`, and switches your other skills off there (`skillOverrides`; your claude.ai skills with `syncClaudeAiSkills`). | `planner` |

**An earlier choice.** Before, the skills were chosen by role, in Settings, and kept in
`skill-roles.json` in the state directory. The factory no longer uses that file and never changes it.
When it holds another choice than the factory's own lists, `sf serve` warns at its start: put each
role's list at the places of its row above, in the file all workspaces share, then delete
`skill-roles.json`.

An agent can have no skill at all: it then works without a
method (ChatGPT with the Quick start alone). The `<skill>` blocks of one prompt take at most
64 KiB; a skill past that is named in the record (`skills_omitted`), not sent.

**A list of your own.** Name the skills in the settings file all workspaces share, or
in one workspace's file ([planning.md](planning.md) shows both). Your list replaces the factory's own
whole, and every other step keeps the one it has:

```yaml
steps:
  fix:
    skills: [tdd]          # Fix turns use tdd alone
  claude_review:
    skills: []             # the Claude review works without a method
  last_review:
    skills: [human-review] # there is a last review, and it follows this skill
  simplify:
    skills: [tone]         # the simplification pass follows this one
```

- The steps that take a list are `implement`, `fix` and `mr_text` (the Implementer's turns),
  `claude_review`, `codex_gate`, `simplify` and `last_review`. On another agent step a skill is refused:
  "This step's launch takes no skills." A message you send goes on with the step that wrote last:
  `implement` until the first Fix, then `fix`.
- `simplify` and `last_review` have no list of the factory's own. The simplification pass runs
  without skills if it has no list. For the last review, `skills: []` clears the skill selection.
  With no list, the workspace's `last_review_skill` supplies it. If the workflow still reaches
  the step and no review starts, preparation stops with `mr_failed`. Set `enabled: false` to skip it.
- To move from `last_review_skill`, give the workspace a file `workflows/<workspace>.yaml` with
  `extends: shared` (`extends: classic` without a shared file) and the list. Take the key out of
  `workspaces.json` only when no job started before is still running, because such a job reads it to its
  end.
- The names are the ones `sf skills` shows; one that starts with a digit or holds a dot cannot be
  listed. A name that is not installed is refused when you save the file in Workflow settings, by
  `sf workflow validate`, and when a job starts. A skill of the factory's own lists that you have not
  installed is no mistake: the agent works without it, and the job's page names it as missing.
- A Task can set such a list for itself alone: `overrides: fix:skills=tdd` in its front matter. A Start
  with `last_review:skills` is refused (`workflow_routing_variant`). A Task may repeat
  `last_review:enabled` from the workflow files, and a change to it is refused by the routing check.
- A change applies to the jobs started after it; a running job keeps the lists it started with. The
  Workflow settings page shows each step's skills and who set them: the factory, the shared settings or this
  workspace.
- Each checker of the plan check, the plan revision and the planner take a list too, under `planning`
  ([planning.md](planning.md#skills-for-the-plan-check-the-revision-and-the-planner), which says when a
  change reaches them). ChatGPT reads the planner's list of the shared file, never a workspace's.
- `SF_REVIEW_SKILL`, when set, wins over the reviewers' lists. `SF_PLAN_SKILL`, when set, wins over the
  factory's own list for ChatGPT's planning, and the planner's list in the shared settings file wins
  over it.

```sh
sf skills                      # the installed skills, the steps that use each, and the listed ones that are not installed
```

### The Skills page

The **Skills** page (`#settings/skills`) shows the skills installed on this machine and where each
is used, on the local and remote dashboard alike. It opens on the skills in use; **All** and **Not in
use** show the others. A click on a skill's name opens its `SKILL.md` as plain text in a row under it,
one skill at a time. The name again, Close or Esc closes it. Install skills with
`npx skills add <source>` in a terminal.

The column **Used by** shows the steps that have the skill in the list they go by, with their
workspaces. A click on a step opens it in Workflow settings, where **YAML** changes its list. A step
that is off does not count, and neither does a skill that a setting names by its path
(`last_review_skill`, `SF_PLAN_SKILL`, `SF_REVIEW_SKILL`). Above the filter stand the skills that a
list names and that you have not installed, each with the steps that go without it, and the name of a
workspace whose workflow has a problem, because its steps are not counted.

A step's skills are chosen in the workflow files. **How to change the skills of a step**, closed below
the table, says how. It has a link to the settings of the workspace you last chose there, and
**Shared settings** for the list that all workspaces share.

A small line at a skill is about your own Claude Code session in the factory's checkout, the
coordinator: the checkout of the workspace `SF_COORDINATOR_WORKSPACE` (`software-factory` by default).
It is no agent of the workflow. The line says what Claude Code's own per-project switch does there,
`skillOverrides` in that checkout's `.claude/settings.local.json` (personal, not committed): "The
coordinator does not use it" for `off`, "The coordinator sees its name alone" for `name-only`, "Only the
user can call it" for `user-invocable-only`. A skill that is `on` has no line. You change it there with
Claude Code's `/skills`, and **Refresh** reads it again. When the factory cannot read it, no skill has
such a line, and a line below the help says why. `sf skills` shows the setting of every skill in its
column `coordinator`.

## Coding rules

The factory gives the Implementer, both reviewers and the Task check your coding rules as they are:
no rule format of its own. They are collected in this order:

1. **The repository**: the first of `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md` at
   the repository's root that is a regular file, and, for `AGENTS.md` only, every Markdown file it
   links to (one hop, in link order, each once; links outside code blocks; `.md` files inside the
   repository only). They are read from Git at the job's base commit, never from your working tree,
   so uncommitted rules do not count.
2. **The workspace's rules**: `<config dir>/rules/my-app.md`, if it exists.
3. **Your global rules**: `<config dir>/rules/global.md`, if it exists.

**Priority**: the block the agents get says that the repository's rules win over yours where they
disagree. Neither changes the factory's own rules (Git, the Task file, the Report, the Fix
sections, the tools).

**Budget** (48 KiB of file content by default): a job starts only when every rule file fits whole.
When the files need more, Start, Restart and the queue's own start fail the job with
`rules_over_budget`; the message names the files over the budget with their sizes, the bytes all the
files need, and the place where the budget is set. Raise it there to at least that number:

- for one workspace, in its `workflows/<workspace>.yaml`, or for all of them in
  `workflows/_shared.yaml` ([Planning](planning.md#settings-all-workspaces-share)); it counts from
  the next Start and the next plan check, without a restart:

  ```yaml
  planning:
    rules_max_bytes: 409600
  ```

- where neither file states it, in `SF_RULES_MAX_BYTES`; then restart `sf serve`.

Or list a repository file in `rules_skip` (below), the one deliberate way to leave a document out.
Then `sf restart` the ticket. A job that already runs keeps the rules it started with.

The Task check is never refused: it gets what fits. Your files come first, so the repository's
never push them out. The workspace file is given whole if it fits, else cut to the budget; then the
global file whole if it fits what is left, else cut, else left out. Then the repository's files in
link order, each whole if it fits what is left, else left out (never cut). A cut file ends with
`[cut at the budget: N of M bytes given]`; the files left out are named in a closing line,
`Not included, read them if relevant: …`, so the checker can read them.

A [targeted plan revision](planning.md#the-task-check) gets your two files too, within the same budget and
with the same cuts, and reads the repository's files itself. It cannot open a file of yours that is left out.
If one of the two, or the budget, cannot be read, the revision fails with the reason before Codex runs.

**`rules_skip`** (in `workspaces.json`) leaves repository files out: exact paths or globs (`*` and
`?` within one path segment, `**` across, `{a,b}`). It never affects your own rules files.
Skipping `AGENTS.md` does not fall back to `CLAUDE.md`.

**When**: the rules are collected once at Start (and Restart) and stored with the job, so a job is
judged by the rules it started with, even after an `sf serve` restart. If they cannot be collected
(an unreadable rules file), the job fails with `rules_failed`; fix the cause and `sf restart`.

**`sf rules my-app [APP-12]`** lists what would be given, never the text:

```
$ sf rules my-app
Rules for my-app at 3f2a1c9 (budget 49152 bytes):
workspace  rules/my-app.md  1840 bytes
global  rules/global.md  920 bytes
repository  AGENTS.md  2210 bytes
repository  docs/coding-standards.md  6120 bytes
```

With a ticket whose job has started it prints the job's stored list; with a ticket not started, it
reads the rules at the Task file's `base` (fetched from `origin` first); without a ticket, at the
checkout's `HEAD`. Sections `Left out (over the budget):` and `Skipped by rules_skip:` follow when
they apply, and a last line, `A Start would be refused (rules_over_budget): …`, when the files do
not fit the budget. The details: [Coding rules](../../factory/README.md#coding-rules).

## Queue settings

The queue lives in `<state dir>/queue.json`; you change it with `sf queue` (which needs `sf serve`)
or on the board, not by editing the file.

| Setting | Default | Change it with | Meaning |
| --- | --- | --- | --- |
| The limit `max_running` | `SF_MAX_JOBS` (3) | `sf queue limit <N>` (1 to 20), the board's "Run up to [− N +] jobs at once" | How many jobs may run at once, over every workspace. Only the queue's own starts wait for it: a start by hand always goes and counts. Lowering it stops no job. |
| The order | the order tickets were added | `sf queue add <ws> <ticket> [--at N]`, `sf queue move <ws> <ticket> <N>`, `sf queue remove`, drag and drop or Alt+↑/↓ on the board | The queue starts the first entry whose plan check is `ready` (or not needed: a small, scoped Task with no check of its current version, see `check` below) and whose `lands_after` tickets are all merged. |
| The hold | not held | `sf queue hold [reason…]`, `sf queue release` | A held queue starts nothing. |
| The rule at a usage limit's reset | `resume-then-queue` | `sf queue on-limit resume-then-queue\|resume-only\|wait`, the board's *Rules ▾* menu | What happens when a usage limit resets (below). |
| Start anyway | off per entry | `sf queue force <ws> <ticket>` | The entry starts whatever its Task check says, until it leaves the queue. On the pages *Start now…* starts it at once instead. |

**Running** means `starting`, `working`, `running_step`, `awaiting_review`, `preparing_mr` or `waiting_limit`. A
paused job and a job that waits for you do not count.

**The usage-limit rule.** When a Claude or Codex session hits your plan's usage limit, the job is
parked in `waiting_limit` (it keeps its slot), and while any job is parked the queue starts nothing
(this hold is computed; `sf queue release` does not end it). At the reset time the factory read from
the message (or 30 minutes later when it could not read one), the rule applies:

- `resume-then-queue` (default): resume the parked jobs, then go on starting queued tickets;
- `resume-only`: resume the parked jobs and hold the queue until you release it;
- `wait`: resume nothing, hold the queue, and show "Limit reset: resume?" on the card.

You may resume a parked job at any time with `sf resume` or *Resume now*. More:
[Usage limit](../../factory/README.md#usage-limit-waiting_limit) and
[Run queue](../../factory/README.md#run-queue).

## The Task file's front matter

A Task file starts with a front matter block between two `---` lines, one `key: value` per line.
Lists are written on one line, as `[a, b]` or `a, b`; a trailing ` # comment` is dropped. The file
must be 1 byte to 256 KiB of UTF-8.

```markdown
---
ticket: APP-12
title: Export the report as CSV
base: main
scope: [src/export/**, test/export.test.ts, README.md]
may_touch: [package.json, package-lock.json]
lands_after: [APP-11, my-api/API-7]
check: required
---
```

| Key | Required | Dashboard label (planned ticket page) | Meaning |
| --- | --- | --- | --- |
| `ticket` | yes | the key in the header | Must equal the file's name (`APP-12` for `APP-12.md`): 1 to 64 characters of letters, digits, `.`, `_` and `-`, starting with a letter or digit. |
| `title` | yes | the title in the header and on the card | A short title; the branch name is `<ticket>-<slug of the title>`. |
| `base` | yes | **Starts from** | The branch the job starts from and the MR targets. A feature branch when the ticket needs work that is not merged yet. |
| `continues` | no | (not shown) | The source branch of a merge request already open on `origin` that this ticket adds to; `base` stays that merge request's target. The job starts from `origin/<continues>`, is rebased onto its latest tip at Clean, and Approve pushes the commit onto it (never forced; the job's own branch is not pushed), so the open merge request is reused. Refused when it equals `base`, is `main` or `master`, or is not a valid branch name (letters, digits, `.`, `_`, `/`, `-`; not starting with `-` or `/`, not ending with `/`, `.` or `.lock`, no `..` or `//`). See [Planning](planning.md#a-follow-up-to-an-open-merge-request). |
| `builds_on` | no | (not shown; "Waits for" on the Queue card) | The ticket of this workspace, not merged yet, whose change this part builds on: the job starts from the commit that ticket's job prepared, Approve is refused until that ticket is merged and this part is on `base`, and the queue waits until that ticket's job has a prepared commit. Once that ticket is merged, the factory moves a prepared part onto `base` by itself and tells you it is ready to submit, and a job started then starts from `base` as any job. Refused when it names the ticket itself, is not a ticket key, or comes with `continues`. See the [Handbook's Task file format](../../factory/HANDBOOK.md#task-file-format). |
| `scope` | no | **Files it will change** | Every file the ticket is expected to create, change or delete, tests and docs included (paths or globs). A changed path outside it (and outside `may_touch`) must be justified to a reviewer, or it is a fix item. Without it nothing is checked ("No list: the job may change any file, and nothing is checked."). |
| `may_touch` | no | **Files it will change**, marked 🔒 | Sensitive paths (manifests, lockfiles, CI, configuration) the ticket may change on purpose. A sensitive path not named here needs a reviewer's acceptance. Also counts as in scope. |
| `lands_after` | no | **Waits for** (and "Waits for" on the Queue card) | The tickets this one waits for: `APP-11` in the same workspace, `my-api/API-7` in another. The queue starts it only when all are merged, or completed without a change; Start by hand does not wait. |
| `check` | no | **Plan check** (`not needed` with the reason, or the check's result) | Whether the Task needs a plan check. `check: skip`: never. `check: required` (or any other value): always. Without it a Task needs one when it has no `scope`, more than 10 scope entries, a glob in `scope`, a `lands_after` ticket of another workspace or more than 1,200 words (the whitespace-separated words of the whole file, front matter included); otherwise it is small and starts from the queue without a check (`write_task` answers `not_needed`). A Check pressed by hand always runs, and its verdict counts as before. |
| `review` | no | (not shown) | `claude` adds Claude beside the Codex gate. `codex` uses the gate alone even with `SF_CLAUDE_REVIEW=always`. Otherwise the workflow's `reviews.claude_review` comes first, then `SF_CLAUDE_REVIEW`. If the gate is off, Claude reviews if the workflow allows it. Read once at Start. |
| `size` | no | (not shown) | The planner's estimate of the Task: `small`, `medium` or `complex`. It picks the job's lead-time target, `lead_time_hours.<size>` of the [norms](#norms-normsjson). Without it, or with any other value, the Task is `medium`. |
| `part_of` | no | (not shown) | The task this Task is a slice of, as a ticket name (`APP-10`). With `slice` set too, the merge request's *Special things to note* begins "Slice N of M of APP-10." Any other value is ignored, and the plan check lists it as a nit. With `slice` set too, the board's cards of the parts and of APP-10 say how far the parts are: `APP-10: 2/4 merged, 3rd ready to submit`. |
| `slice` | no | (not shown) | Which slice this is and how many there are: `N/M` in digits, 1 <= N <= M <= 20. Any other value is ignored, and the plan check lists it as a nit. |
| `kind` | no | (not shown) | The slice's kind (the Handbook's *Slicing a solution*): `mechanical`, `preparation`, `change`, `switch` or `cleanup`. Without it, or with any other value (a nit in the plan check), the Task is `change`. A `change` or `switch` Task whose plan check expects more files than `slice.change_max_files` of the [norms](#norms-normsjson) gets an `overreach` major, a nit when it says under `## Why whole` why it is only safe whole. |
| `workflow` | no | (not shown) | The workflow the job runs: one of the workspace's own ([A workflow of your own](planning.md#a-workflow-of-your-own)) or a template. Without it the job runs the one of the workspace's settings. |
| `important` | no | (not shown) | `true` marks a ticket the user called important: none of the three loop limits (`SF_MAX_ITERATIONS`, `SF_GATE_MAX_ROUNDS`, the gate's token budget) stops its job; churn, disputes, escalations, the turn limit, failed tests, failures, usage limits and you still do. Read once at Start. Any other value is not important. |

Other keys are kept but ignored. The body's sections (the task, `## Files`, `## Review brief`)
are described in [Planning](planning.md#what-makes-a-good-task-file) and in the
[Handbook's Task file format](../../factory/HANDBOOK.md#task-file-format).

Next: [Planning a ticket](planning.md).
