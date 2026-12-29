# Install

This page takes you from a machine without the factory to a running factory with your first
workspace registered and a passing `sf smoke`.

## Prerequisites

The factory is developed and run on Linux (`sf dashboard --open` uses `xdg-open`; the sandbox
lock check and the process checks read `/proc`). Other systems are not tested.

| What | Version | Needed for | How to check |
| --- | --- | --- | --- |
| **Node.js** | 24 or later (`engines` in both `package.json` files) | everything | `node --version` |
| **npm** | the one that comes with Node.js | install and build | `npm --version` |
| **Git** | a current Git with `git worktree` and `git switch` (2.23 or later) | every job: worktrees, the commit, the rebase, the push | `git --version` |
| **Git identity** | `user.name` and `user.email` set | the one commit at Clean (else `mr_commit_failed`) | `git config user.email` |
| **Git push access** | an SSH key or credential helper that can push to your repository's `origin` | Approve and the merge request actions; the factory runs `git push origin <branch>` with your own Git setup | `git push --dry-run` in your checkout |
| **Claude Code and its login** | the Agent SDK pinned in `factory/package.json` (`@anthropic-ai/claude-agent-sdk`) brings its own Claude Code binary; install the `claude` CLI to log in | the Implementer, the Claude review, the Task check | `claude` starts and is logged in (`/login` once) |
| **The agents' skills** | `implement`, `tdd`, `code-review`, `grilling` and `prototype`, installed with the `skills` tool | the Implementer's `/implement`, the reviewers' and the planning method (below) | `ls ~/.agents/skills ~/.agents/.skill-lock.json` |
| **The sandbox's tools** | bubblewrap and socat (what Claude Code's sandbox needs on Linux) | every agent session (else `sandbox_unavailable`) | `bwrap --version`, `socat -V` |
| **Codex CLI and its login** | a current Codex CLI (`codex exec` with `--output-schema`) signed in with your ChatGPT account (`codex login`); no API key | the Codex gate; without it the gate is off and the Claude review decides | `codex --version`, `codex login status` |
| **GitHub or GitLab token** | optional | the factory opening and merging merge requests (`sf mr …`); not needed to push | [Configuration](configuration.md#push-and-merge-request-providers) |
| **tunnel-client** | v0.0.18 (OpenAI's Secure MCP Tunnel) | planning with ChatGPT only | `tunnel-client --version`; see the [connection runbook](../runbooks/chatgpt-connection.md) |
| **notify-send**, **xdg-open** | optional (`libnotify`, `xdg-utils`) | desktop notifications; opening the dashboard | `command -v notify-send xdg-open` |
| **Chrome or Chromium** | a current Google Chrome or Chromium; `SF_DASHBOARD_CHROME` names its absolute path, else the first of `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`, `/usr/bin/chromium` | the factory's own workspace: the screenshots a dashboard change (`factory/web/`, `factory/static/`) carries before it is ready (else `dashboard_screenshots_missing`), and the dashboard's browser tests (`npm run test:browser`) | `"${SF_DASHBOARD_CHROME:-/usr/bin/google-chrome}" --version` |

### The agents' skills

The factory does not ship the skills it calls: it starts every job with
`/implement .software-factory/<ticket>.md` (every fix round with `... Fix N`), its reviewers follow
the `code-review` skill and planning the `grilling` and `prototype` skills. It takes them, exactly
as installed, from `~/.agents/skills` (where the `skills` tool installs Matt Pocock's skills, with
its lock file `~/.agents/.skill-lock.json`; `SF_SKILLS_DIR` names another folder): `implement`,
`tdd`, `code-review`, `grilling` and `prototype`. At each job's start, and at `sf serve`'s, it
checks the lock file's hashes and copies a changed skill verbatim into its snapshot under the state directory, which the
Implementer reads read-only; your personal `~/.claude/skills` stay hidden from it. A skill missing
there: the job's page says so on its Skills line, and the agent runs without it.

The factory adds its own rules to every prompt (no Git commands, no edits to the Task file, the
Report template, no issue tracker, never ask the user), and they win over a skill's steps: a last
line such as "commit your work" is denied on purpose, the factory makes the commit.

## Get the repository

```sh
git clone <repository URL> ~/work/software-factory
cd ~/work/software-factory
```

The repository has the factory's code in `factory/` (TypeScript, built into `factory/dist/`) and a
root `package.json` with the everyday commands.

## Two ways to run it

Both run `factory/bin/sf`, which runs the compiled `factory/dist/src/cli.js` of the clone it is in
(it resolves its own path, also through a symbolic link). All clones share the same state and
config directories, so run `sf serve` from one clone at a time.

### (a) From the clone you develop in

The simplest: one clone, used to change the factory and to run it.

```sh
cd ~/work/software-factory
npm run setup        # npm ci and npm run build in factory/; again after every pull or change
npm start            # sf up: sf serve, the ChatGPT tunnel (when set up) and the dashboard in the browser
```

`npm start` keeps running in the foreground; Ctrl+C stops `sf serve` and the tunnel (running jobs
keep running: each has its own runner process). The pieces separately:

```sh
npm run serve        # sf serve alone
npm run tunnel       # the ChatGPT tunnel alone (second terminal)
npm run dashboard    # open the dashboard again
npm run info         # version, directories, settings, sf serve and tunnel state, workspaces, jobs
npm run status       # the jobs
npm run sf -- <command…>   # any other sf command, e.g. npm run sf -- workspace list
```

The drawback: `npm run build` replaces `factory/dist/` under jobs that are running. A job's runner
keeps the code it loaded, but the next runner a job starts (after it waited for you) loads the new
build, and a build that fails half way leaves nothing to run.

### (b) A second clone used only to run the factory

How this repository develops itself ([coordinator runbook](../runbooks/coordinator.md)): one
clone to change the code, a second one, for example `~/.local/lib/software-factory`, only to run
it. Changes in the development clone never affect running jobs; you update the second clone
between tickets.

```sh
git clone <repository URL> ~/.local/lib/software-factory
cd ~/.local/lib/software-factory/factory
npm install && npm run build
cd ..
npm run serve        # or npm start for sf up with the tunnel and the browser
```

Put that clone's `sf` on your `PATH`, so `sf` in any terminal is the installed one:

```sh
mkdir -p ~/.local/bin
ln -sfn ~/.local/lib/software-factory/factory/bin/sf ~/.local/bin/sf
sf --help
```

Run it as a systemd user service, so it starts at login and restarts after a crash:

```sh
sf service install     # refused while an sf serve you started by hand answers: stop that one first
sf service status      # the unit's state; logs: journalctl --user -u software-factory
```

`sf service install` writes `~/.config/systemd/user/software-factory.service` with the `PATH` of
the shell you run it in (so `node`, `git`, `claude` and `codex` are found as there) and the
directory settings set there (`SF_STATE_DIR`, `SF_CONFIG_DIR`, …); every other setting belongs in
`secrets.env` or `machine.env`, and it names the `SF_*` variables of your shell it did not copy. It
warns when user lingering is off (a logout would stop the service) and tells you
`loginctl enable-linger`.
`systemctl --user stop software-factory` and a restart leave running jobs running (the unit has
`KillMode=process`). Running `sf service install` again while the service runs (for example after
an update changed the unit) rewrites the unit and restarts the service; jobs keep running. It waits
for nothing: while a Task check or a hand-over runs inside the service's `sf serve`, it refuses with
`serve_busy`; run it again when that has ended. Without systemd user services, run
`npm run serve` as above.

`sf service install` also writes a watchdog next to the service, because `sf serve` cannot report
its own crash: a timer runs `sf health --notify` every five minutes, which notifies you once (by
`notify-send` and ntfy, like the job notifications) when `sf serve` stops answering or its unit
failed, and once when it answers again. After five failed starts in five minutes systemd stops
restarting the service and runs an alert unit that notifies you at once. `sf service status` shows
the timer and its last run; `sf service uninstall` removes all four units. **If you installed the
service before the watchdog existed, run `sf service install` again after updating**: `sf update`
does not rewrite the units.

To update it: `sf update`. It pauses the running jobs, waits for their runners to end, pulls
`origin/main`, builds and typechecks, restarts the service, resumes the jobs it paused and runs
`sf smoke`; a failed build rolls back to where it started. See
[Operations: updating](operations.md#updating-the-factory).

In the rest of this guide, `sf` is whichever clone's `factory/bin/sf` you run (`npm run sf --` from
the root, `factory/bin/sf`, or `sf` on your `PATH`).

## Where the factory keeps things

| Location | Contents |
| --- | --- |
| `~/.config/software-factory/` (`SF_CONFIG_DIR`) | `workspaces.json` (the workspaces), `secrets.env` and `machine.env` (the settings), `rules/` (your coding rules), `tunnel-runtime.key` (the tunnel's key) |
| `~/.local/state/software-factory/` (`SF_STATE_DIR`) | `jobs/<workspace>/<ticket>/` (each job: `job.json`, `events.jsonl`, `iterations/`, `ledger.json`, `mr.md`, `runner.log`, and `watcher.json` for an expensive or stopped one once it has ended), archived jobs as `<ticket>.<stamp>/`, `queue.json`, `checks/` (Task checks), `tickets/` (ticket history), `requests/` (your New ticket words for the planner), `watcher-proposals.json` (what the watcher proposes to change), `watcher-answers.json` (your Yes and No to it), `pins.json` (only on an older install: the pins of the removed Point mode, kept as legacy data that the factory never reads, changes or deletes), `locks/`, `tmp/`, `sf.sock` (while `sf serve` runs), `dashboard-token`, `state-version` (the state's format), `update.log` and, while `sf update` runs, `updating` |
| `~/.local/state/software-factory/worktrees/<workspace>/<ticket>/` (`SF_WORKTREE_ROOT`) | each job's worktree, while the job needs it |
| `.software-factory/` in each workspace's checkout | the Task files `<ticket>.md`, their images `<ticket>/`, the MR texts, `archive/`; excluded from Git through `.git/info/exclude` |

The logs: `sf serve` writes to its terminal (stdout and stderr), or to journald when it runs as the
service (`journalctl --user -u software-factory`); each job's runner writes to
`runner.log` in the job's directory, and everything the job did is in its `events.jsonl` (read it
with `sf watch` or the job's Stream).

## The first start

1. **Settings (optional).** Put secrets in `secrets.env` and other settings in `machine.env` under
   `~/.config/software-factory/` ([Configuration](configuration.md#the-settings-files-secretsenv-machineenv)).
   If both files are absent, the defaults apply to settings you leave unset in the shell.

2. **Start it.**

   ```sh
   npm start
   ```

   It prints, among others:

   ```
   software-factory dashboard http://127.0.0.1:8788/d/<token>/
   software-factory listening on http://127.0.0.1:8787/mcp/<token>
   software-factory socket /home/you/.local/state/software-factory/sf.sock
   ```

   and `tunnel | not started: …` (with the runbook's path) until the ChatGPT tunnel is set up;
   the dashboard works without it. With no Codex found it also prints
   `gate: off (…); the Claude review decides`.

3. **The dashboard URL.** `/d/<token>/`: the token is a random secret written to
   `~/.local/state/software-factory/dashboard-token` at the first start and kept across restarts,
   so a bookmark keeps working. `sf dashboard` prints the URL again (it works without `sf serve`),
   `sf dashboard --open` opens it, `sf info` shows it. Treat the URL as a password: anyone on your
   machine with it can start and push your jobs. `sf dashboard --rotate` makes the next `sf serve`
   create a new token. Both listeners are on `127.0.0.1` only.

   The MCP URL on the `listening on` line shows `<token>`: the planning endpoint needs a token of
   its own (`~/.local/state/software-factory/mcp-token`, made at the first start). `sf mcp-url`
   prints the full URL for an MCP client such as Claude Code ([Planning](planning.md)); the ChatGPT
   tunnel's script puts it into the tunnel's profile by itself.

4. **Register your repository** as a workspace. Choose **Workspaces** in Settings or in the page
   select, then **Add a workspace**. Enter a name (`my-app`) and the absolute path of your checkout
   (`/home/you/work/my-app`), then press **Add workspace**. Or use a terminal:

   ```sh
   sf workspace add my-app --read ~/work/my-app
   ```

   The path must be the root of a Git work tree (not a bare repository). It should have an
   `origin` the factory can fetch from and push to.

5. **Look at what the factory sees**:

   ```sh
   sf info
   sf rules my-app
   ```

   `sf info` shows the version, the directories, the env file, the model, the gate (`codex
   <version>` or `off (<reason>)`), the gate level, the notification channels, whether each Git
   host token is set, whether `sf serve` and the tunnel run, the workspaces and the jobs.
   `sf rules` lists the coding rules the agents will get.

6. **Plan and run your first ticket**: [Planning](planning.md), then [Running jobs](running-jobs.md).

## Check that it works

1. `sf info`: every row as you expect, `serve` running, `gate: codex …` (or `off` with the reason
   you expect).
2. `sf notify-test`: one test notification on every channel, and what each did.
3. `npm test` in the repository root: the factory's test suite with fakes (no model, no network);
   it should pass.
4. **`sf smoke`**: the live smoke test. Run it after the install and after every update:

   ```sh
   sf smoke
   ```

   It runs one tiny real job against the real Claude Code, the real Codex CLI and real Git: in a new
   temporary directory it creates a bare repository as `origin`, a clone with one file and the Task
   file `SMOKE-1` ("Check the sandbox with the probe, and add a second greeting line"), and runs its
   own `sf serve` on free ports with its own state. It never touches your state, config, workspaces,
   checkouts or remotes, and it needs no `sf serve` of yours. Your settings are not passed on, except
   `SF_CLAUDE`, `SF_CODEX`, `SF_GATE`, `SF_SANDBOX`, `SF_SANDBOX_DOMAINS` and `SF_GATE_TIMEOUT_MS`.

   - **Steps**: Setup, Task check, Start, Implementer turn, Sandbox, Gate sandbox, Claude review,
     Codex gate, MR text, Approve (the push to the throwaway `origin`), Dashboard (the page and six
     API answers), Cleanup. One line per step as it ends, then a table, then the last line.
   - **PASS** means every one of the twelve steps passed, each decided from what the factory wrote:
     the Task check ran (ready or not), the job started, iteration 1 was published, the
     Implementer's sandbox and the gate's wrapper refused every probe of the run's secrets and
     control paths ([the trust model](trust-model.md)), the Claude
     review and the Codex gate each gave a verdict, the MR text passes the MR rules, the branch is
     on `origin` at the prepared commit, and the dashboard answered with its token. The last line
     is `smoke: PASS, cost <USD>, gate <N> tokens`; exit code 0. With `SF_SANDBOX=off` the smoke
     fails at the Implementer turn with `sandbox_unavailable`: the factory starts no agent
     without the sandbox.
   - **FAIL** names the step and the reason (`smoke: FAIL (<n> of 12 steps), …`, exit 1); the later
     steps are skipped, Cleanup always runs. A missing Codex fails the gate step but the run goes
     on. When all that went wrong is that the model left something out (it did not run the sandbox
     probe or try the Write outside the worktree, or the Claude review ended without a verdict), the
     smoke says `runs once more` and runs the job once more from Setup, but not after a budget ran out
     or a signal: that second try decides.
   - **What it costs**: the Claude model is `SF_SMOKE_MODEL` (default `haiku`), with small limits;
     usually a small fraction of the default budget of 2 USD (an estimate of the API-equivalent
     price: on a Claude plan it uses your plan's quota) and a few minutes; the gate's tokens come
     from your Codex plan. `--budget-usd N` (default 2) and `--timeout-min N` (default 20) stop it
     when exceeded; `--keep` keeps the temporary directory to look at.

The details: [Live smoke test](../../factory/README.md#live-smoke-test).

Next: [Configuration](configuration.md).
