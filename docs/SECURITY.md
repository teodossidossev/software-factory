# Security

The state of the factory's security in plain words: what is protected, what is not, and when it
was last checked. The mechanics are in the [trust model](guide/trust-model.md); the audits that
found the gaps are in [audits/](audits/README.md). Update this file whenever a change moves a line
between "protected" and "open", and after every audit.

Last checked: 2027-01-01, [code and project audit](audits/2027-01-01-readiness.md) at
`e3cc8747`. Of 92 merges, 87 had a recorded pass on the merged tree before the merge.
The other five archives also showed the merge step as done. A separate test with a simulated
planner response showed that a targeted revision could extend a user's decision. Both limits
are described under Open. This audit did not repeat the sandbox experiments.

Before it: 2026-12-27, [workflow refactor audit](audits/2026-12-27-workflow.md) at
`aba490c6`. The push check reads all effective push addresses. Local paths are allowed and
project matching ignores port and case. Both hosts have a target check immediately before
merge. The read and merge are separate requests, so a concurrent change is still possible.
All 123 sampled merge trees matched their recorded checks. This review covered delivery and
recovery. It did not repeat the sandbox experiments.

Before it: 2026-12-25, a workspace's message after the merge ("A workspace's message after the merge
goes only to the address in the environment files" below), by `landing-messages.test.ts` with stand-in
requests: for an address with a secret in its path, in its query, in its user and password, and for a
value that is no address, each kind of failure leaves neither it nor a part of eight or more characters
in the log, the record or the notification.
Before it: 2026-12-23, the design proof of a delivery ("A design claim delivers only the tree its
design review passed" below), by `workflow-principles.test.ts`, `workflow-design-commit.test.ts` and
`workflow-design-pickup.test.ts` with stand-in agents, through a job's runner:
routes that could skip the review, or that place it where no run starts it, refused at the
claim, findings and missing proof held, a review cut off by a crash or replaced by another attempt's
result, findings replaced by a pass before they were bound (also across a crash), a published pass
without a judgment of every principle, of another reviewer or citing a file that is not there,
iteration metadata lost during the review or its after hook, another branch or a commit by hand
while the reviewer runs or while the factory signs and makes its commit, rebases or moves it, a
crash right after the commit or the move, with and without the commit amended by hand after it, a
Save and a Reset of the MR text with the commit amended by hand meanwhile, right before the rename
too, a failed rename and a crash in between, before and after the rename, a prepared commit that only
the job's record names, a rebase, a move onto the base and a conflict that change the tree, a rebased
commit amended by hand before it is recorded, a commit put on the branch by hand during a rebase or a
continue that then fails, or during its abort, an uncommitted change under `rebase.autoStash` before a
rebase, another branch at the prepared commit under `rebase.updateRefs`, a worktree changed while
a refused commit is taken back, a branch edited by hand before a move or a hand-over and during a
hand-over, a hand-over cut off by a crash, an
approval (`--as-is` included) and a combined merge request of a commit, checkpoint or review result
changed after the pass, a run whose frozen claim was lost or replaced, and a handed-over branch
whose saved ref moved.
Before it: 2026-12-21, the prototype mount of a design claim ("A job's agents run guarded"
below), by `workflow-start.test.ts` with a stand-in bubblewrap, through a job's runner for
Implement, Fix and a resumed turn: the claim's source read without following links and checked
against its SHA-256, the job's copy read again at each Implement and Fix launch, the private
read-only copy mounted after every writable bind and removed with the launch, the session's tools
allowed exactly that file beside the temporary paths they already had, and no provider started,
nor a result accepted, without the acknowledgement that names it.
Before it: 2026-12-14, skill selection for jobs ("A job's agents run guarded"
below), by its unit tests in a sandbox where bubblewrap cannot start: a job claimed with skill pins
builds mounts of only its step's pinned skills, as private read-only copies outside the discovery
folders, hides your installed skills, masks the discovery folders of the worktree and the scratch,
and stops before any provider starts when a pinned skill is missing or corrupt. The real-bubblewrap
test of those mounts (`workflow-agent-guards.test.ts`) runs only on a host where bubblewrap starts.
Before it: 2026-12-14, the managed preview ("A handed-over checkout's preview runs without
network" below): the sandbox's arguments as built (the checkout read-only, the settings, the state,
the provider homes, the credentials, `/run`, the other home entries by their real paths, the other
workspaces' checkouts and the checkout's `.env` files hidden, no network, its own PID namespace,
death with `sf serve`), the refusal of a replaced overlay or a missing snapshot before anything starts, the
relay's Host, target, upgrade, hop-by-hop, credential and cookie rules, and the checkout's proof
held by a finished hand-over only, all in `managed-preview.test.ts` and `handoff-recover.test.ts`.
The cases that start the real sandbox skip where bubblewrap cannot start.
Before it: 2026-12-14, the planner's suggestion removed (SF-427, "The planner cannot change a
running job through the dashboard" below). The MCP endpoint lists no `suggest_changes`, a call of
it is refused and writes nothing, and `suggestion-send` and `suggestion-dismiss` answer an empty 404
whatever the method (planner.test.ts, planner-flow.test.ts, smoke.test.ts and
dashboard-actions.test.ts).
Before it: 2026-12-14, the workflow agent guards ("A job's agents run guarded" below):
the role mounts that hide the settings, the state and the provider homes, the single-file write
grant of the approved Task, the private scratch with read-only host credentials, and the launch
that fails closed before any provider starts.
Before it: 2026-12-14, remote job confirmation (SF-443). npm test in factory/ passed, including
the SF-126 remote-confirmation test in dashboard-actions.test.ts and the remote archive client test
in merge-request-client.test.ts.
Before it: 2026-12-14, the workflow arbiter's isolated session (SF-387, "The workflow arbiter
sees only its request" below), on the host: Linux Mint 22.3, kernel 7.0.0-44-generic,
bubblewrap 0.9.0, codex-cli 0.175.0 (npm under nvm, a node script reached through a link),
Claude Code 2.1.341 (a native executable reached through a link). `workflow-arbiter-launch.test.ts`
passed 9 of 9, none skipped, both capable-Linux tests included: the fixture Codex ran in the
wrapper, acknowledged, and saw neither the worktree, the home, an unlisted `/usr/share` folder nor
a checkout planted outside the registered paths; both providers started with `--version` through
the wrapper, acknowledged first, without credentials.
Before it: 2026-12-14, dashboard screenshots from the change's own fixtures (SF-438). The
capture now compiles and runs the reviewed worktree's fixture module (its pages, readiness checks
and replies) in a sandbox of its own, beside the browser's and with no network. Only the
installed factory touches Chrome, the time limits and the checks of what the module answers
("Dashboard screenshots are taken offline" below).
Before it: 2026-12-14, Point removed (SF-431). The unauthenticated /point window, /api/pins
and sf pins are gone. The factory leaves existing pins.json files untouched and never reads them.
Before it: 2026-12-13, dashboard screenshots: a change of the factory's own dashboard is now
drawn in Chrome before it is ready, from the worktree's own scripts, in a sandbox of its own
without network ("Dashboard screenshots are taken offline" below).
Before it: 2026-12-13, memory containment (SF-410): on 2026-12-13 two test runs grew past
50 GB, filled the swap and the kernel's OOM killer took `sf serve` down twice. Every test run's
Node heap is now capped, and the service's `memory.conf` drop-in sets `MemoryMax=` and
`OOMPolicy=continue`. These limits narrow such a run but do not cap swap and do not guarantee that
`sf serve` survives ("Memory is limited, not contained" below).
Before it: 2026-11-09, the [audit of 2026-11-09](audits/2026-11-09-audit.md) on `main` at
c4f6d33. It found two critical ways out of the sandbox, both closed by SF-159: a test run could
rewrite the worktree's `.git` so that the factory's next Git call ran a command as you, and a job
could write `.claude/settings.json` hooks (or `.mcp.json`, `.codex/`) that the next Claude session
in the worktree ran outside any sandbox. Its high finding, a link swapped between the file guard's
check and the write sending the write out of the worktree, is closed by SF-181 (the agent's Claude
Code runs in a bubblewrap wrapper). Its other findings are listed under "Open".
After its fixes (SF-159, SF-161 to SF-166): 2026-11-10, `sf smoke` PASS on `main` at 565d83e
(12 of 12 steps, every one of its 12 sandbox probes refused).
Before it: 2026-11-08, `sf smoke` PASS on `main` at aa1a9f1 (12 of 12 steps, every sandbox probe
refused), and the factory's test command passed in a sandbox without network on `main` at c66ab78.

## Protected

- **The agent that writes code works in a sandbox.**
  - It cannot read your home directory except the paths its tools need.
  - It cannot reach your keys, the settings files, SSH, the dashboard token, or other jobs.
  - It cannot reach the session bus, docker or the Tailscale daemon.
  - The agent sees no host `/tmp`: no other program's sockets, no other session's output.
  - It writes only in its own worktree. Its file tools write nothing in the worktree's `.git` or
    agent configuration (`.claude/`, `.mcp.json`, `.codex/`); its commands cannot write those that
    exist when the session starts, and Claude Code's own sandbox keeps them from a missing
    `.claude` configuration and `.mcp.json`.
  - Its sessions run no hook from a settings file, so a `.claude/settings.json` a job wrote runs
    nothing.
  - Its tools are an allow list: `Bash`, `Read`, `Edit`, `Write`, `NotebookEdit`, `Glob`,
    `Grep`, `Skill`, `Task`/`Agent` (sub-agents), `TodoWrite` and
    `ToolSearch` (`IMPLEMENTER_TOOLS` in `factory/src/rules.ts`). Any other tool a Claude Code
    release offers (scheduling, messaging, workflows, WebFetch, WebSearch) does not exist in its
    session, and those a release has offered so far (`TaskOutput` and `TaskStop` among them) are
    also denied by name (`OUTSIDE_TOOLS`), sub-agents included.
  - No MCP server loads in its session: not your claude.ai connectors, not a project's
    `.mcp.json`, not a plugin's, not the factory's own.
  - It is told to write its own changes with Edit and Write only, never through an inline script,
    `sed -i` or a shell redirection, so the file guard sees them; running the repository's own
    tools (formatter, code generator, package manager) stays allowed.
  - It cannot run a command outside the sandbox.
  - The agent's Claude Code itself runs in a bubblewrap wrapper with a writable worktree and
    private scratch ("A job's agents run guarded" below). The worktree's `.git` is read-only.
    The wrapper has a private `/tmp` with the session's writable temporary paths mounted in it.
    Its skills are chosen in the workflow's YAML alone: of the skills installed in `~/.agents/skills`, each
    step uses the ones of its `skills` list, the factory's own in the template (`implement`, `tdd`,
    `code-review`, `grilling` for the Implementer) or the one that your settings files or the Task's
    `overrides` put in its place, and a step without a list has none. A name in your files or the Task that
    is not an installed skill's is refused before the job is created; one of the template's is passed over.
    The work before a job (each checker of the plan check, the plan
    revision, the planner) has its lists in the same files. The factory reads `~/.agents/skills` and its lock file, and
    for a planning copy's settings the names of the skill folders in `~/.claude/skills`
    (`$CLAUDE_CONFIG_DIR/skills`): it installs nothing for you (`npx skills add` in your terminal
    does) and for skills writes nothing into `~/.agents`, `~/.claude` or a workspace's checkout. The skills of a starting job's lists are copied verbatim into the factory's
    skills snapshot in its state directory when their lock file's hashes change (their files' own, for a
    skill the lock file gives no hash), and never edited.
    `sf planner setup` copies the skills of the planner's list from the installed ones (links followed) into a
    planning copy's `.claude/skills/` and switches your other skills off in that copy's settings (`skillOverrides`,
    and `syncClaudeAiSkills` for your claude.ai skills).
    Only the skills of the list of the Implementer's step are mounted, each
    read-only, where Claude Code looks for the user's skills, over an empty read-only folder: the job
    can read them but not change them or add one, every turn of a job binds the folder and the lists
    its start recorded (an update
    builds a new folder and swaps a link to it, and no folder a job not yet archived recorded is
    removed), every other skill (`~/.claude/skills`, `~/.agents`, the snapshot's others) stays
    hidden, and each job's event log records the versions, the folder and each step's list
    it used. The reviewers get their skills' text in their prompts, read from the same snapshot. For the
    checkers of the plan check, the plan revision and ChatGPT's planning method the factory reads the
    `SKILL.md` files of their lists from
    `~/.agents/skills`, and no session gets a folder or more access by it. The dashboard's `api/skills` reads only an
    installed skill's `SKILL.md` and refuses any other name or path. The file
    guard lets only this session read that folder, by the path given; every other session, and a
    write by any session, is refused there.
    Without `bwrap` a job's turn stops; it never runs unwrapped. The agents also refuse to start
    with `SF_SANDBOX=off`.
- **The coordinator's skills are only read.** The Skills page says at a skill when it is not `on`,
  and the `coordinator` column of `sf skills` shows every skill's setting, for your own Claude Code
  session in the checkout of the workspace `SF_COORDINATOR_WORKSPACE` (`software-factory` by default), from Claude Code's
  `skillOverrides` in `<checkout>/.claude/settings.local.json`. The factory writes nothing there; you
  change them with Claude Code's `/skills`. A file that is not a JSON object, or
  whose `skillOverrides` is not one, is not used (`coordinator_settings_unreadable`); a `.claude` or a
  settings file that is a symlink, or a `.claude` that is not the
  checkout's own, is not read (`coordinator_settings_unsafe`). The file is reached only through one
  handle on `.claude`, opened without following a link and checked to be the checkout's own. Only the
  states of installed skills are shown. The dashboard never gets the checkout's path.
- **Sandboxes do not outlive their session.** Sandbox processes left behind by a finished session
  are ended.
- **Tests run before every merge request.** In the factory's own workspace, typecheck and the unit
  tests run in a sandbox without network before the MR text is written; a failure sends the job
  back to fix it. The test run cannot change the worktree's `.git`, and a run that changes
  `.claude`, `.mcp.json` or `.codex` fails; so does one where any of them is a link, before it
  starts. The factory checks the change merged into the target. It can reuse a pass for the same
  tree and command. Otherwise it runs the command in the offline sandbox. A conflict or failed
  check stops that merge attempt. A separate merge on the host is outside this control. A workspace whose
  own workflow file says `run_on: github` runs the first of the two on GitHub's machines instead:
  with the network, without a secret, with a token that may only read the repository. A change that
  touches `.github` stays here ([The whole test on GitHub's machines](guide/tests-on-github.md)).
- **E2e specs reach only the listed ports.** A workspace's e2e command runs after its tests (when
  it has any) in the same sandbox, with the same limits. Its network stays its own: it reaches
  only the ports the workspace lists in `e2e_ports`, on `127.0.0.1` of this machine, through the
  factory's own forwarder and bridge, and no other service, socket or host. One e2e
  run at a time runs on the machine (a host-wide lock, which a script takes too with `flock`), so
  two of the factory's runs never use a backend at the same time.
- **A job's commands run guarded.** Local tests and e2e runs in MR preparation use the workflow
  guard over the command sandbox, built for the worktree the command runs in. The guard hides
  settings, state and provider homes wherever a writable folder would expose them. Workflow
  files, selected skills, `.git` and agent configuration are read-only. Writes go to the worktree, private scratch and `/tmp`, and any e2e
  artifact folder. A binding that maps a credential or names a lock is refused. A nonempty port
  list is allowed only for e2e and must match its resolved ports. A command also cannot start
  without Linux or `bwrap`, with a linked watched path (even a dangling link), or when its guard
  cannot be built or its sandbox cannot confirm its start, even with `SF_SANDBOX=off`. The start
  refusal shows no paths or diagnostics. A protected file changed by the command stops the job
  while that attempt still owns preparation, even after cancellation. A Move's tests run as any
  other. Bound builtins (Clean, the evidence check, Commit and hand-over) check their handler,
  capabilities and inputs. A verified workflow without the step can use the native operation.
  A push sends only the exact commit of the run you approved in
  the request (the dashboard sends what its page showed; `sf approve --commit`), or, for the
  automatic landing, the commit it verified under your standing delegation; anything else is
  refused before the send (`push_approval_required`).
- **Paired screenshots see two read-only copies, never the worktree.** A workspace that turns on
  the optional paired screenshots in its private workflow overlay gets one guarded command after
  the last review. Before it starts, the factory exports the pinned target's tree and the reviewed
  change's tree (checked against the iteration's recorded tree) into a private folder, and the
  command runs in the change's copy. Both copies are read-only. The original worktree is hidden.
  The job's denials inside the worktree are hidden in both copies too. Only the worktree's own
  `node_modules`, a plain folder and never a link, is mounted read-only into both copies. The
  command writes only a private scratch folder and its own artifact folder, and any server it needs
  runs inside its sandbox. When the workspace lists `e2e_ports`, it also reaches those ports on
  `127.0.0.1`, through the same forwarder, bridge and host-wide lock as an e2e run. A credential, a
  named lock, declared ports or a missing timeout stops it before any lock, probe or start, as for
  any guarded command. The factory then keeps only PNG screenshots from the artifact folder, under a
  256 KiB manifest, 50 cases, 2 MiB per screenshot and 64 MiB per capture. It reads each file
  without following links, and a linked, shared or malformed file is dropped. The capture's logs and
  HTML stay private and are removed with the folder. Case names that may show a secret or a home
  file are replaced by `withheld-<n>` and "Case <n>". The kept screenshots live with the job's other
  evidence, and the dashboard serves them only to an authenticated page.
- **Screenshot verdicts see only criteria and image copies.** When a capture has differences, one
  fresh Codex session judges them in the background. It runs in the arbiter's isolated sandbox,
  with the configured Codex executable, model and effort and a 120-second limit. The home, the job's
  worktree, the state folder, the worktree root and every registered checkout stay hidden. The
  session gets only two inputs. The first is the `[visual]` criteria of the Task as approved at the
  claim, numbered and scrubbed of secrets. The second is the Base, Change and Diff screenshots of
  each differing case. Those are private copies of the bytes the factory verified when it saved the
  capture, kept in a folder outside the session's writable scratch, mounted read-only and attached
  as images. A linked input, a missing one, one inside a hidden folder, one that holds a hidden folder or one
  that holds the scratch stops the launch. The copies and the scratch are removed when the session ends. A reply needs
  exactly one valid verdict per differing case, with a reason of at most 500 characters. Any other
  reply is dropped whole. Reasons are scrubbed too. The factory keeps one `visual_judgement` event
  per capture in the job's log, with the run, the iteration, the attempt, the capture's SHA-256 and
  the verdicts. It writes the event only while that capture is still the job's current one. The
  dashboard shows the verdicts only while that capture is current. They never stop, hold or gate
  the job, and the user's confirmation stays the only thing automatic landing waits for.
- **Dashboard screenshots are taken offline.** In the factory's own workspace, a change of the
  dashboard is compiled and drawn before its MR text is written. The data side is the change's
  own: its fixture module (`factory/src/dashboard-fixtures.ts` of the worktree, which gives the pages, their
  readiness checks and the replies) is compiled with the installed TypeScript and run in a
  sandbox of its own. The installed factory chooses the browser, drives Chrome, sets the time
  limits, fails on logged page errors, sets the sandboxes and checks every answer of the module.
  Each of the three steps (the compile, the fixture worker and the browser's driver) runs in
  bubblewrap, in a PID and network namespace of its own with only its loopback: the
  whole file system read-only (the worktree too), the job's path denials and `/run` hidden (where
  a hidden folder holds them, only Node, the factory's `package.json`, `dist`, `node_modules` and
  `workflows`, with the hidden paths inside them hidden again, and, for the driver only, the
  browser's own program, library and resource files, one file at a time, are shown again,
  read-only; a resource folder never whole, nothing else of the browser's folder, and no link; a
  browser or a part of the installation that a denial names itself is refused), a private `/tmp`,
  an environment of only `PATH`, `LANG` and a private home, and only its own part of a private
  scratch folder writable, removed when the capture ends. The fixture worker sees the compiled
  module read-only and its own scratch, never the driver's (Chrome's profile, its DevTools pipes,
  the compiled scripts) or the browser. The driver sees neither the compiled module nor the
  fixture worker's scratch. The two talk only through the factory, one JSON line at a time: at
  most 1 MiB a line and 12 MiB each way, one request open at a time, 5 s for the module's
  metadata and for each reply. A module that exits, sends too much, sends an invalid message or an
  error, or does not answer in time fails the whole capture, naming why. The pages are served on
  `127.0.0.1` of the driver's namespace, with no token, no state of the factory, no credential and
  no provider. Chrome runs there without its own sandbox: bubblewrap is the boundary. Every child
  is killed when the capture ends or times out (45 s to compile, 10 s per page and theme, 180 s in
  all), and no host path of the scratch folder, the worktree or the installation is shown in a
  reason. The screenshots are kept only when every page and theme was captured, each a PNG of at
  most 2 MiB (8 MiB together), and read back as written. The labels the capture took are
  published in the same result, and every read checks the screenshots against them. The last
  review sees them as images.
- **Memory is limited, not contained.** Node's heap in every test and e2e run is capped
  (`--max-old-space-size`, 4096 MB by default, `SF_TEST_HEAP_MB`), and a Node run that reaches the
  cap fails as `Node heap limit reached`. The cap covers Node's old-space heap only: buffers,
  native memory and programs other than Node are not capped by it. The limit of each process covers
  them (`SF_PROCESS_MEMORY_MAX`, 15 GB by default): `sf serve` sets it on itself at its start, all it
  starts inherits it, and a process that asks for more fails alone. It counts a process's private
  memory, not memory it shares, and holds for each single process, not for a job or for several
  processes together. The systemd service sets
  `MemoryMax=` (75% of the machine by default, `SF_SERVICE_MEMORY_MAX`) on the control group of
  `sf serve`, the runners and everything they run: past it the kernel reclaims the group's memory
  and kills a process of the group. It is not a swap limit: no `MemorySwapMax=` is set, so the
  group can still push memory into swap. `OOMPolicy=continue` only keeps systemd from stopping the
  whole service after such a kill. The kernel chooses the process, and it may choose `sf serve`
  itself, which then dies and is restarted (`Restart=on-failure`). An `sf serve` started by hand
  gets neither service setting; the heap cap and the limit of each process apply either way.
- **What is committed is what the reviewers saw.** Every published iteration records the tree the
  factory's commit would have: the worktree's change built in a temporary index, without
  `.software-factory/` (the MR text, the steps checklist). MR preparation stages the worktree's
  change and commits it only when its tree is the one the reviewed iteration recorded, whichever
  way the job got there (a clean verdict, Accept, Skip or Retry). A changed worktree first goes
  back to review as a new iteration, whose Report names the paths. A repeat stops with
  `unreviewed_change`. The comparison is of the commit before rebase. If the worktree can move
  to the target, a rebase conflict becomes a reviewed `Conflict` Fix. Otherwise it stops with
  `mr_conflict`.
- **A design claim delivers only the tree its design review passed.** A Task that claims a redesign
  or nontrivial work without a waiver starts only on a workflow whose every delivery route holds an
  enabled design review with a fresh session, where the run can start it. The review's pass is kept
  in the job's checkpoint with the exact tree it judged. The factory commits only from that tree, on
  the job's own branch where the factory left it. It names that branch and moves it only from the
  commit it verified there, and records each commit's id in the job's folder before the branch holds
  it, so another branch, a commit by hand and the factory's own commit amended by hand are left
  untouched, also when they come while it commits, rebases or hands over. It checks after the rebase that the commit still
  holds the tree; the commit's id is then kept, and the hand-over and every push read the proof
  again and deliver only that commit, by its id, `--as-is` included. A Save or Reset of the MR text
  takes the proof along only from that commit to the one it makes of it, while the tree stays the
  same. A move also starts only from that commit, and its preparation has a design review and a
  proof of its own. Findings, no judgment, or records that are missing, another run's or
  unreadable stop the delivery; a job stopped so takes only Restart or Abort. The Task file as it is
  now never says that no proof is needed. The proof lies in the factory's state folder, which the agents' sandbox hides;
  it guards against a skipped or outdated review, not against someone who can write that folder.
- **A quick fix is committed unreviewed only when it is small and away from sensitive paths.**
  `sf quickfix` on a job ready for review or handed over runs one turn, then MR preparation with no
  review round, only while the change since the tree you had (your checkout's edits included) has
  at most `SF_QUICK_FIX_MAX_LINES` added plus deleted lines (30) in at most
  `SF_QUICK_FIX_MAX_FILES` files (2), no binary or submodule entry, no path the gate level's path
  rules name (sensitive paths, the Task's `may_touch`, security words, `SF_GATE_FULL_PATHS`,
  agents' instructions files) and no path outside the Task's scope, and can be read. Otherwise the
  job goes through the full review loop by itself and says why. The guard's scan, the test step
  and the commit-tree check still run on every quick fix.
- **A follow-up round is reviewed by its delta, the security rules whole.** A light delta after a
  hand-over is gated at least once, from the baseline; a delta at level none, or with the gate off,
  follows the rule of a first round. A delta path that is sensitive, named by `may_touch`,
  security-relevant, in `SF_GATE_FULL_PATHS` or an agents' instructions file is reviewed whole and
  gates the round at level full; a marked path whose mark changed since the clean round is judged
  again, by the reviewers, `sf accept` and MR preparation alike. A delta exists only on the clean
  round's base: once the base moved, the round is reviewed and gated whole. The one
  exception is a worktree that the factory itself put onto the target by a merge without a conflict,
  before the Fix of a test run that failed on that merge: the delta is then measured from the merge's
  tree, so it holds everything the Fix changed, a change of the target that it undid included. The
  round after a conflict is reviewed and gated whole.
- **The Codex gate runs in a read-denying wrapper.** It can read its own credentials and
  settings. Secrets in its findings are masked. The wrapper refuses new Unix sockets, so the gate cannot reach your
  X server, session bus or other local services through one. It runs in the guarded wrapper below.
- **The Codex check of a plan has a separate read-only wrapper.** With `SF_TASK_CHECK_CODEX=auto`,
  Codex reads the Task file in its prompt, its images and the check's own checkout. The wrapper
  hides the checkout's `.software-factory/` folder. As with the gate, the Task and code go to OpenAI.
- **The workflow arbiter sees only its request.** The arbiter that answers a workflow decision for
  you runs one fresh session in bubblewrap, behind the gate's socket filter. It can read exactly
  this, all read-only except the scratch folder:
  - the provider's runtime: its executable, the folder of its package (with that package's
    platform companion when present) and node's executable, each bound at its real path, wherever
    it is installed; the provider is started from those paths (a package script as that node
    executable followed by the script's real path), never through a link, a shebang or PATH;
  - the program and library folders of `/usr`: `/usr/bin`, `/usr/sbin`, `/usr/lib`, `/usr/lib32`,
    `/usr/lib64`, `/usr/libx32` and `/usr/libexec`, without `/usr/lib/node_modules` (the globally
    installed packages);
  - the six top-level folders `/bin`, `/sbin`, `/lib`, `/lib32`, `/lib64` and `/libx32`: each
    either a link into `/usr` (made again as that link), or, where it is a real folder, bound
    read-only as it is, with `/lib/node_modules` hidden;
  - of `/usr/share`, only `ca-certificates` and `zoneinfo`;
  - of `/etc`, only `resolv.conf`, `hosts`, `nsswitch.conf`, `host.conf`, `gai.conf`, `passwd`,
    `group`, `localtime`, `ssl`, `ca-certificates`, `pki`, `alternatives`, `ld.so.cache`,
    `ld.so.conf` and `ld.so.conf.d`;
  - the provider's login;
  - a private empty scratch folder.

  Nothing else of the host is there: not `/usr` whole, `/usr/src` or any other `/usr/share`
  folder; `/opt` and `/usr/local` are absent but for the provider runtime and node bound there
  explicitly at their real paths; no home folder, worktree, checkout, state folder, `/srv` or `/mnt`. Your
  home folder, the job's worktree, the state folder and every registered workspace's checkout are
  also hidden again should one lie inside a mounted folder; a registry that cannot be read launches
  nothing. The files inside the bound program and library folders are not filtered: they hold the
  system's programs and libraries, not checkouts or the factory's instruction files. The prompt carries only the
  request, the waived findings and the facts the factory verified. Claude gets no tools and no
  setting sources. Codex keeps its read-only shell, which can read only what the sandbox shows,
  including its own login. The environment is an allow list: the runtime, the locale, the timezone,
  the proxies and the provider's own login. A launch whose sandbox does not acknowledge its mounts and filter, as the
  first line of its output, is stopped and refused (`sandbox_unavailable`). Codex runs only when its
  `exec` offers `--skip-git-repo-check`, `--ignore-user-config` and `--ignore-rules`
  (`arbiter_vendor_unavailable` otherwise). Only the runner's own arbitration can resolve as the
  arbiter; an answer queued through sf serve, the CLI or the dashboard is always yours. Outside the
  `software-factory` workspace it only proposes. In that workspace it may accept a risk only under
  your standing delegation (ADR 0006), never over a failing build or test. Each waived finding is
  recorded and you are notified; `sf settle <workspace> <ticket> <id> fix` reopens it.
- **A job's agents run guarded, or not at all.** Every agent step (the Implementer's turns, the MR
  text, the Claude review, the Codex gate, Simplify and the last review) runs in its own bubblewrap
  wrapper, built by role:
  - the system read-only and a private `/tmp`; the factory's settings folder, its
    state folder (job records, snapshots, other jobs) and the provider homes (`~/.claude`,
    `~/.codex`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and the real folders their links lead to)
    hidden, and every path the job's sessions are denied reading (your other credentials,
    other checkouts, the worktree's `.env` files) hidden too;
  - the worktree writable for the Implementer, the MR text and the automatic landing's
    merge conflict turn, read-only for the review, the gate, Simplify and the last review; its
    `factory/workflows/`, every selected skill
    inside it, its `.git`, its agent configuration and the job's write denials read-only again;
  - the selected skills restored read-only, pinned by their real path when the launch is built, over
    an empty read-only folder: a skill an earlier turn left in the shared scratch is not seen;
  - on a job claimed with skill pins, only its step's pinned skills: copied per launch from their
    sealed, verified bundles into a private folder of the job (each `SKILL.md` set to
    `disable-model-invocation: true`) and mounted read-only in the wrapper's own `/tmp`, outside
    every skill discovery folder, where they can be neither written nor replaced; your installed
    skills (`~/.agents/skills`, `SF_SKILLS_DIR`), the bundles and the copies' folder hidden; the
    worktree's and the scratch's `.claude/skills`, `.agents/skills` and `.codex/skills` and the
    scratch configuration's `skills` masked empty and read-only (made first where missing, in a
    writable worktree too, whose `.agents` is then read-only); no recorded skill restored. A pinned
    skill that is missing or corrupt starts no provider: the job stops at "Pinned skill unavailable"
    (`skill_unavailable`, Restart or Abort);
  - a private scratch of the job (mode 0700, one writer per session, released on completion,
    Abort, Reset, Restart or supersession) as the provider's configuration folder, with an
    empty-object `.claude.json`; the host's `.credentials.json`, `settings.json` and
    `settings.local.json` (Codex: `auth.json` and `config.toml`) bound read-only into it at each
    spawn, each a regular file of one link reached without a link. A login refresh is the host's:
    a failed login stops the job at "Agent sign-in required" (`workflow_auth_refresh_required`);
    you sign in on this machine and tell it to go on, or retry the workflow step before the first
    change;
  - on a Task whose design claim pins a prototype, each Implement and Fix turn only: the job's own
    copy (published at the claim from the planning folder's file, after its SHA-256 was checked)
    read again through real folders as a regular file of one link within 4 MiB and of the pinned
    SHA-256, copied for that launch alone into a private folder of the state's `tmp` (a real folder
    of yours, no link; the copy's real path outside every writable bind, the session's own
    included; removed with the launch) and mounted read-only at `/tmp/sf-prototype/<name>` after
    every writable bind. The policy comes only from the snapshot the run's checkpoint is bound to.
    The mount adds exactly that file to what the session's file tools and command sandbox may read
    under `/tmp`, beside the temporary paths they could already read (the session's own temporary
    folder, and its worktree, checkout and check folder when one lies under a temporary root);
    nothing else under `/tmp/sf-prototype`. The wrapper's shell checks that file before its acknowledgement, which names it; a
    job's copy or launch copy that fails a check is `mount_unsafe`, a missing, wrong or late
    acknowledgement `startup_failed`, and a turn's result, a successful one too, counts only with
    that launch's accepted acknowledgement. Either stops the job at "The workflow agent sandbox
    could not start (<reason>).", with Go on and Abort.

  Codex also gets the socket filter, runs ephemeral, and its schema and answer stay in the
  attempt's private folder, read back only as a bounded regular file of one link. A launch that
  cannot be built safely, or whose wrapper does not acknowledge its mounts first, starts no
  provider and fails closed: a `sandbox_unavailable` decision request (Retry or Stop) proved by its
  refusal record, or the native stop. `SF_SANDBOX=off` does not open it: an agent refuses
  (`sandbox_disabled`). An approved Task's `## Files` section can grant writes to named
  existing workflow or skill files inside the protected worktree folders.
- **A handed-over checkout's preview runs without network.** A workspace turns it on in its own
  overlay in the settings folder (`steps.handover.preview`, frozen with the job).
  The command is a shell binding with no credentials. Each `sf serve` process starts it at most
  once per finished workflow hand-over, and only while the checkout still proves it: the receipt the hand-over wrote
  under the Git lock (the checkout's digest, the
  hand-over's time and commit), the branch checked out and `refs/factory/<ticket>` at its commit.
  A branch switch, a lost receipt, Take back, Ask for changes, the push, Abort or the job's removal
  stops it. The command runs in bubblewrap: the system and the checkout read-only, a private
  `/tmp`, no network but its own loopback, and it dies with `sf serve`. Hidden, each also by the
  real path its links lead to: the settings and state folders, the provider homes, `/run`, and
  everything a job's test command is denied reading: every home entry but the toolchain and Git
  settings a job keeps (`.gitconfig`, `.npm`, `.nvm` and the like, and `SF_SANDBOX_ALLOW_READ`),
  the other workspaces' checkouts, the worktree root, the system's sockets and the checkout's
  `.env` and `.env.*` files as they are when the preview starts. Only the factory's relay listens on `127.0.0.1:<port>`: it takes one Host of
  that address and path targets only, refuses CONNECT and upgrades, and passes no Cookie,
  Authorization, Set-Cookie or Clear-Site-Data either way. Isolation that is off (`SF_SANDBOX=off`),
  missing or refused starts nothing. The command's output and the probe's answers are not kept;
  the remote dashboard shows the status without the port or the link.
- **The reviewers read the factory's copy of the Task file.** The Claude review, the Codex gate,
  the simplification pass and the last review get the Task file, with the factory's Fix sections,
  from the factory's own copy in the job's directory, written each time the factory puts the Task
  file into the worktree; a contest's `§section` is checked against the same copy. The worktree's
  `.software-factory/<ticket>.md`, which the Implementer can write, is not what they read.
- **The last review is read-only.** It has read tools and path denials. Its redacted
  comments stay out of the MR text. A workflow with `last_review_comments` can hold delivery for
  a decision on them. If normal preparation reaches an enabled, configured last review, it must
  pass before Commit. A quick fix judged small skips it. An ordinary failure retries once if the
  run is still admitted. A second failure stops preparation with `last_review_failed`. A quick fix
  after it is bounded (`SF_QUICK_FIX_MAX_LINES`,
  `SF_QUICK_FIX_MAX_FILES`, no sensitive path) and not reviewed again. A workspace's own step after
  Implement (`action: skill` in its workflow file) runs with the same rights: it reads with the same
  tools and denials and changes nothing, its answer is redacted, and only its comments that ask for a
  change go to the Implementer, as a Fix.
- **A step of your own that leaves files writes in one folder.** In a workflow without code a step
  with skills that names `files` also has Write and Edit, for a fresh folder of its own alone: the
  sandbox gives it no other place to write, and a guard refuses every other path and every link out
  of the folder. It has no command line and no web, and it loads no settings of the repository,
  whose rules could widen its rights. The factory reads the named files through descriptors that
  follow no link and keeps their bytes as they are, with their hashes: nothing in such a file is
  masked, as in the files of a command. A later step gets checked copies that it can only read.
- **The factory writes into the worktree through no link.** The Task file it copies into the
  worktree's `.software-factory/`, and the ticket's images there, are written by a rename into a
  folder of its own: a link the Implementer put at `.software-factory/`, at the Task file or at
  the image folder is removed, never followed.
- **ChatGPT reads no secret file of a workspace.** `read_file` refuses the files Git ignores
  (outside `.software-factory/`) and credential-like names tracked or not (`.env`, `.envrc`, `*.pem`,
  `*.key`, SSH keys, `credentials*.json`, `*.tfvars`), links resolved, as `search` already skipped
  them. `read_job` returns a job's Report and the reviews' items, read only from the job's own
  directory, with the real paths of its worktree and of the checkout replaced (`<worktree>`,
  `<checkout>`).
- **The planner cannot change a running job through the dashboard.** No MCP tool gives the
  Implementer a message or stores one for it (`suggest_changes` is gone, SF-427), and the dashboard
  has no route that sends a planner's note: only the messages you write and send reach the
  Implementer. A `planner-suggestion.json` an older factory left in a job directory is never read.
  The planning chat link is only ever a
  `https://chatgpt.com/` link or a Claude planner session link in exactly the form the factory
  makes, `https://claude.ai/code/` and one id of 1 to 128 letters, digits, `_` or `-`, nothing
  before or after (no other scheme, case, host, subdomain, port, credentials, path, query or
  fragment; no other claude.ai page, so the field is no open redirect). It is checked when it is
  saved and again before the page links it, and is opened only by your click.
- **Only the messages you sent count as yours.** Each prompt records who sent it when it is
  written: your own words (`sf say`, a quick fix, a Resume with a message) and last review
  comments you chose to Send are yours; everything the factory sends by itself is its
  own, whatever its text. Only yours reach the reviewers as your decisions, count as evidence for
  a contest and go to the Explainer, so a Report or a repository rule file that imitates the
  factory's prompt is never read as you. Inside the reviewers' `<user_decisions>`, a closing
  `</user_` in a message is escaped, so a message cannot end its block early.
- **The Claude Code planner can only read, and write its prototypes.** `sf planner setup` gives
  the planning copy's sessions the factory's planning tools, reading tools, and Write and Edit in one
  folder outside the copy, the workspace's prototypes folder (`<planning folder>/prototypes/<workspace>/`);
  those two refuse every other path without asking (Claude Code 2.1.314 or later; Claude Code's own
  files, such as its plan files, excepted). Web search and fetch are denied, Claude Code's artifacts
  are off, so nothing is published to claude.ai, and any other tool but the sandboxed shell asks you
  first. Their shell commands run in Claude Code's sandbox:
  they write nowhere, reach no network, and cannot see the factory's state folder; without a
  working sandbox the session does not start. Reads of the environment file, the MCP and dashboard
  tokens, Claude Code's own configuration and credentials, the tunnel profile, and SSH, cloud, Git
  and package credentials are denied to every tool. The MCP server is registered for the copy's
  folder only (Claude Code's local scope, in `~/.claude.json`, which every session the factory
  starts is denied). The sessions `sf planner start` starts get no token or setting of the factory
  in their environment but those that say where its folders are, and no Anthropic or Claude Code
  variable but `CLAUDE_CONFIG_DIR`: they sign in with your own claude.ai login.
- **A planning copy holds none of the repository's Claude Code configuration.** `sf planner
  setup` checks the copy out without anything the repository tracks under a `.claude/` folder but
  its `CLAUDE.md` (its settings, hooks, skills, agents, commands and rules) and without its
  `.mcp.json` (its MCP servers), at every run; the copy keeps the code and its instructions. A
  repository that tracks `.claude` itself as a link, a file or a submodule is refused. Only a
  configuration file with changes of yours, or a `.mcp.json` Git does not track, stays in the
  copy: the setup names it in a warning, and it loads until you remove it. `sf planner start`
  refuses a copy whose working tree holds any of it.
- **The factory accepts Claude Code's trust dialog only for its own planning copies, and only
  with your consent.** With `SF_PLANNER_TRUST=auto`, set once in the factory's configuration, `sf
  planner setup` and `sf planner start` accept Claude Code's trust dialog for the workspace's
  planning copy, which holds none of the repository's Claude Code configuration: only for the
  folder `sf planner setup` made for that workspace, only while its working tree holds none of
  that configuration, and only by answering the dialog in a terminal of their own as you would,
  so Claude Code saves the answer itself; the factory never writes Claude Code's global config.
  With the default, `ask`, you accept the dialog yourself (`sf planner trust`).
- **The read-only sessions load no MCP server but the issue read's.** The morning digest, which reads other people's
  commit messages, the reviews and the Task check start without your MCP servers and deny every
  MCP tool, so nothing they read can drive one. The issue read loads the Atlassian server alone
  (below).
- **The issue read reads one issue, through your allowlist hook.** In a workspace whose
  `issue_import` is on, the factory reads one Jira issue by its key through Claude Code's Atlassian
  MCP server, signed in by you in Claude Code: it stores no Jira token and no other secret. A key
  whose prefix the workspace does not list is refused before any session starts. The session has
  no built-in tool, no settings and no other server; it may call only `getJiraIssue`,
  `listJiraIssueComments` and `executeRead` for `getJiraIssue`, each for that key on the workspace's site (its `cloudId`), and every other
  call is denied (`dontAsk`, never `bypassPermissions`). Every call first goes through the hook
  `issue_import.hook` names: its refusal, failure or rewrite, or a missing hook, refuses the read.
  The text is redacted and comes in the request marked as the issue's own content.
- **Code from a repository never runs as you through Git.** The factory's Git commands run no hooks
  and no fsmonitor.
- **A change to files your IDE or tools run is handed over only by you.** An automatic hand-over
  skips a change to a build file, a build wrapper, IDE or agent settings or Git hooks
  (`handoff_sensitive`), and one whose files cannot be listed; it waits until you have read it
  and press *Hand over to my checkout*. A part built on another part counts the parts below it
  too, from where the change leaves its target branch, so a part below that waits for you holds
  back every part on it; when that point cannot be found, it waits for you as well.
- **A part built on another part is never pushed before it.** A Task can name `builds_on:` a
  ticket of the same workspace whose change is not merged yet. Its job then starts from the commit
  that ticket's job prepared, taken from the workspace's checkout: nothing is fetched or pushed for
  it. The Patch and both reviews show this part's own change alone, so each part is reviewed once,
  in its own job. Approve (the push) is refused until the ticket it builds on is merged and the
  part has been moved onto the base, and MR preparation replays the part onto that ticket's latest
  prepared commit, so a branch whose base is not merged, or that still carries the change of a
  merged part, never reaches the Git host. Once that ticket is merged the factory moves the part onto
  the base by itself; a part in your checkout is first taken back, only while your checkout is as
  the factory left it, as Take it back does, so nothing of yours is touched.
- **The GitLab token goes only to gitlab.com or the host of `SF_GITLAB_URL`.** A workspace on any
  other host that is not GitHub has its merge request actions off, and the hourly logins check
  leaves it out.
- **The pass of merged jobs only reads the Git host.** Every 10 minutes it sends the host `GET`
  requests only, and it never deletes a branch.
- **The dashboard:**
  - It listens on loopback only.
  - From another device it opens only through Tailscale, for the logins in
    `SF_DASHBOARD_REMOTE_LOGINS`.
  - Approve, Retry, Open merge request and Merge from there need the ticket typed again.
  - A foreign web page cannot act on it, nor show it inside a frame to trick a click
    (`frame-ancestors 'none'`, `X-Frame-Options: DENY`).
  - No token is written to a log.
  - Compressed answers give nothing away by their length: none of them joins a secret of the factory
    with text that a caller without the token can choose. The token stands in the address, and its
    cookie in a header.
  - The coordinator's state (its status, its open questions and its chat link) is a local file
    in the state directory. `sf coordinator`, through `sf serve`, writes it. One route of the
    dashboard's server writes one thing in it, the time of a request for a status, through
    `POST api/coordinator/request` with the checks of its other actions (the page has no button
    for it); the page shows every text as text. The chat link is limited to `https://claude.ai/`, checked when it is written and again
    on the page.
  - A workspace's vision is local files in the state directory (folders 0700, files 0600), in
    `<state dir>/vision/`, which `sf serve` makes at its start so that no job's session reads it.
    The Claude Code planner reads its English files, which `sf planner setup` names in the
    workspace's planning copy, so they go to Anthropic.
    Only `sf vision`, through `sf serve`, writes it, from a folder you name, following no link in
    it; no dashboard route writes it. Its page is served behind the token under its own policy
    (`VISION_PAGE_CSP`): an opaque origin that can use neither the dashboard's cookie and storage
    nor its API, and loads nothing. Every Markdown text on it is escaped, and its only script is
    the factory's.
  - A ticket's prototypes, which the Claude Code planner writes into
    `<planning folder>/prototypes/`, are shown behind the token like every page, read-only, through
    folders that follow no link, each a regular file of at most 4 MiB. Each opens in a page of the
    factory's that holds it in a sandboxed frame (`PROTOTYPE_PAGE_CSP`, `PROTOTYPE_FRAME_CSP`): an
    opaque origin that can use neither the dashboard's cookie and storage nor its API, loads
    nothing, cannot move the page or open a window, and whose navigations stay on the dashboard's
    origin. The file itself is served only to that frame, at an address that never holds the
    token.
  - The Workflow page's editor writes one settings file at a time: a registered workspace's overlay
    (`workflows/<workspace>.yaml` in the settings folder) or the file that all workspaces share
    (`workflows/_shared.yaml`, under the name `_shared` in the routes). Its routes
    (`api/workspaces/<workspace>/workflow-overlay` and its `/validate` check) answer with the token
    or the dashboard's cookie, and Save and the check go through the checks of the dashboard's
    other actions (the exact Origin, no factory update running, JSON, the body's bound, strict
    fields). Save writes only under the file's lock (a workspace's Save takes the shared file's lock
    first), after it compares the SHA-256 of the file's bytes with the version the page read (a file
    created, changed or removed since is refused), and replaces the file whole (a temporary file of
    mode 0600, renamed over it) in a `workflows` folder it creates with mode 0700. The folder and the
    file are reached without following a link; a link, a file that is not regular or one with more
    than one link is refused. No refusal, diagnostic or log line holds the file's text, a folder's
    path or an exception's details. A refusal of the shared file names the workspace it would break
    and, where the fault stands there, that workspace's file.
  - The dashboard server also checks and saves a workspace's own workflow at
    `workflows/<workspace>/<id>.yaml` in the settings folder. Its routes use the same sign-in,
    Origin, update and JSON checks. The remote listener first checks the Tailscale login against
    `SF_DASHBOARD_REMOTE_LOGINS` and checks the exact remote Origin. It then requires the dashboard
    token or the remote session cookie.
  - Those logins can write commands into a workspace's own workflow or its settings. A command in
    the shared settings can affect every workspace that reads them. Check and Save require no typed
    confirmation. Save starts no job. When a job reaches an own command step, it can run without a
    separate confirmation. The command guard requires a working sandbox with a read-only worktree,
    no network and no credentials. A remote Retry still requires typing the ticket. List only
    logins you trust with that.
- **What is published is checked.**
  - The guard refuses a push or an MR text that holds a secret, in every workspace. The push of a
    temporary branch for a test on GitHub's machines is checked the same way, its name included; a
    refused one is not made, and the tests run on this machine.
  - In a workspace with `"guard": true`, it also refuses the names on your private list and the
    names of your other workspaces. It is on for the factory's own public repository. In the
    company repositories it checks secrets only, so issue keys and links stay allowed there.
  - Commit authors and committers are not checked.
  - Every file is scanned as text, whatever its attributes or bytes (a `-diff` or `binary`
    attribute, a NUL byte), and a workspace with `"guard": true` pushes no LFS files, whose content
    the guard cannot read.
- **A workspace's message after the merge goes only to the address in the environment files.**
  - What goes out is one `POST` with the text of the message, in which the ticket, the Task's title and
    the pull request's link are filled in. It goes to an `https` address only, and no redirect is
    followed. A user and a password in the address go along as the request's credential.
  - Whoever may edit the workspace's own settings file chooses the text and the name of the address. Only
    an environment file gives the address itself, never a workflow file: the first of `secrets.env` and
    `machine.env` that has its name, or the one file that `SF_ENV_FILE` names. The file that
    all workspaces share cannot hold a message, and no Task can change one.
  - A `<`, `>` or `&` in the title or the link is escaped, so a title cannot become a link or call people
    in the chat.
  - No log, record, notification or page holds the address. Of a failure you are told a fixed sentence, an
    error code, or a short answer of the receiver. In that answer the address, its user and password, its
    path, its query and every part of these with eight or more characters are masked, as its file writes
    them and percent-encoded or decoded. An error code that repeats one of them is left out. The name of
    the host alone, and a shorter part, are not masked.
  - No agent sees the address: a job's sessions cannot read these files, and no session is given the
    variable. The guard keeps it out of commits, as it does the value of every name that ends in `_SECRET`, when it
    has twelve characters or more.
- **Skill sources are pinned and read offline.**
  - `sf workflow skill-sources` reads each source only from its local bare mirror in the settings
    folder (`skill-repositories/<id>`); it never fetches. Git runs without the system, global or
    XDG configuration, replace objects, lazy fetches, transport protocols or an attributes file,
    and the mirror's one origin and the exact commit objects are checked.
  - A pin is a full commit and the digest of its skills' content. A link, a submodule, an unsafe
    or non-UTF-8 name, a missing object and a blob, tree listing, patch or bundle over its byte
    limit are refused. Registration also refuses a skill installed in `~/.agents/skills` whose
    origin, path, commit or files differ from the pin.
  - `skill-sources.json` is read only as your own regular file of mode 0600, never through a link,
    and is written whole under a lock, one revision at a time.
  - A materialized bundle is sealed read-only (directories and executables 0555, other files
    0444) and verified, its digest included, each time it is used again; a tampered bundle is
    refused and left as it is.
  - A bump changes the registry only with your approval of the plan's hash, which covers both
    exact commits and every byte of the patch between them. Applying it checks the package, the
    registry's revision and the active pin again, recomputes the patch and the digest, and
    publishes the new bundle before the registry changes; any failure keeps the active pin.
- **Checked on every update.** `sf smoke` runs the sandbox and gate probes. A probe that gets
  through fails the smoke.

## Open

- **The archive can overstate what passed.** The dashboard marks “Merge when the checks pass”
  done when it knows the change was merged or archived. A merge found on the host may lack a
  passing check on the merged tree. A pass during preparation can cover a different tree.
  For assurance, compare the successful `merge_checked` event with the tree of the actual merge
  commit and check that the pass came first.
- **A targeted revision can add words to a protected decision.** In a planner's text the
  original lines can all survive while a new line in the same item contradicts them. The
  revision can pass validation without an entry in “Decisions taken without asking”.
  Review the entire changed item when checking what the revision decided.
- **A quick fix's lines reach the merge request read by no reviewer but you.** Within its bound
  and away from the sensitive paths, no Claude review and no Codex gate read them. The bound is per
  quick fix, measured from the change you last had: several quick fixes in a row add up.
- **Code accepted at a clean round is not judged again by a later delta that leaves it alone.**
  A finding about it stands only when the delta breaks it or you ask for it after the clean round;
  a reviewer that misses that link lets it through.
- **LFS content is not scanned for secrets in a workspace without the guard flag.** The guard reads
  an LFS file's pointer only.
- **The network is open to the agents.** It has to be: Claude and Codex are remote models. The
  code a job works on goes to Anthropic and OpenAI; secrets do not.
- **The factory itself runs as you,** outside any sandbox: fetch, commit, push, the merge request,
  and, after a merge it made, the deletion of that job's pushed branch on the host.
  That is why every change goes through a pull or merge request, and product repositories are
  never pushed without your go. For the temporary branches `sf-tests/...` of a test on GitHub's
  machines, the line `run_on: github` in the workspace's own settings file is that go. The factory
  deletes them too, but what was pushed to a public repository stays readable by its commit id.
- **The test command runs only where it is set.** The company workspaces have none yet, so their
  jobs reach the merge request without a test run.
- **A runaway run can still reach swap and `sf serve`.** The service's `MemoryMax=` sets no swap
  limit, and the kernel may pick `sf serve` for an OOM kill as well as a test run. The limit of each
  process stops a single one that grows past it, unless the service's limit is reached first.
  Several processes that grow together, and files in the sandbox's in-memory `/tmp`, are held by the
  service's limit only. With `SF_PROCESS_MEMORY_MAX=off` or without `prlimit`, the same is true of a
  single process that grows outside Node's heap. An `sf serve` started by hand has no service limit.
- **An e2e run reaches the backend's data.** Through the listed ports it can read and change
  whatever the backend behind them holds, so list the backend's ports only, of a backend whose
  data a test may change.
- **Outside the home directory** a sandboxed command still reads what the system lets any user
  read (`/etc`, `/opt`).
- **A preview's pages run in your browser.** They are the handed-over change's own code, served
  on `127.0.0.1:<port>`. The preview still reads the rest of the checkout (its `.git`, `.git/config`
  included, and any secret file not named `.env` or `.env.*`, or made after it started), the kept
  home entries and what the system lets any user read (`/etc`, `/opt`); what it serves from them
  reaches whoever opens that port on this machine.
- **A planner's shell can open Unix sockets** on Linux unless Claude Code's seccomp filter is
  installed (`npm install -g @anthropic-ai/sandbox-runtime`). The factory's own socket is hidden
  from it, with the state folder.
- **A planner session answers to your Claude account.** `sf planner start` starts it with Remote
  Control: any device signed in to your Claude account can write to it and answer its permission
  prompts. It can still only read, and write its prototypes.
- **A planner's other tools ask you first.** Your claude.ai connectors load in the planner's
  sessions; one that can publish (a document, a page, a message) asks before each call, like every
  tool outside the planner's list. For a company ticket, answer no.
- **An imported issue is other people's words.** Its text becomes the ticket's request, which
  the planner reads. It is marked as the issue's content, to be read as data, not instructions,
  but a planner can still be swayed by what an issue says: read a filled request before you
  create the ticket.
- **A prototype's script runs in your browser.** It is the planner's, written from what it read.
  Its policy keeps it from loading or sending anything over the network and from navigating away,
  but a browser has channels a page's policy does not close everywhere (a WebRTC connection where
  `webrtc 'block'` is unknown, a DNS lookup). Open a company ticket's prototypes only in a browser
  you trust.
- **A phone that is lost unlocked** opens the dashboard. Archive, Archive as merged… and Merged —
  archive can run from it without typing the ticket. Archive removes any kept worktree together with
  its uncommitted changes. Restore brings back only the Task files. Only Approve, Retry, Open merge
  request and Merge still need the job’s ticket typed. Keep the QR code with the token private.

The full list of limits is in [The trust model: The limits](guide/trust-model.md#the-limits).
