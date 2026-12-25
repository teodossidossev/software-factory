// The sf command, loaded by its entry point src/cli.ts. The commands that go to sf serve over its socket (start, say, the queue, the
// merge request, pause, ...) are the table of src/commands.ts: checked, sent and shown here by it.
// The others run here: `sf serve`, `sf up` (serve, the tunnel and the browser), `sf workspace
// add|list|remove`, `sf status|watch|dashboard` (reading the state directory directly), `sf
// check-task` (a Task check, run here and stored in the state directory), `sf rules`
// (the coding rules, read here), `sf notify-test`, `sf info`, `sf metrics` (the gate's
// cost and yield) and `sf budget` (a workspace's budget calibration), both reading the state
// directory directly (src/metrics-cli.ts), `sf smoke` (the live smoke test,
// src/live-smoke.ts: its own sf processes on a throwaway repository and state) and `sf
// run`, the job's runner that sf serve starts (src/runner.ts), and `sf digest [--now]`
// (the morning digest, through the socket of sf serve), `sf service` (sf serve as a systemd user
// service, src/service.ts) and `sf update` (the install updated, drained first, src/update.ts) and
// `sf guard` (the guard, src/guard.ts: run here, no sf serve needed; `sf guard install-hook` writes the pre-push hook)
// and `sf planner setup` (a workspace's planning copy for Claude Code, src/planning-copy.ts: no sf serve needed)
// and `sf workflow validate` (a workspace's effective workflow, src/workflow-cli.ts: before the environment file is read)
// and `sf workflow engine` (a workspace's engine switch, src/workflow-cli.ts: after the environment file is read).
// The help is src/cli-usage.ts's.
// Exit codes: 0 ok, 1 error, 2 usage.
import { basename, dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { open, readFile, realpath } from 'node:fs/promises';
import { addAttachment, checkSize, removeAttachment } from './attachments.js';
import { openInBrowser } from './browser.js';
import { type Config, DEFAULT_TEST_TIMEOUT_MS, envFilePath, gateConfig, gateLevelSetting, handoffSetting, healthSetting, keepAwakeSetting, loadConfig, loadEnvFile, planningDir, rulesMaxBytes, serviceMemoryMax, stateDir, tunnelSetting } from './config.js';
import { DigestStore, Digests } from './digest-run.js';
import { serveTimers } from './serve-timers.js';
import {
  checkDashboardPorts, DEFAULT_DASHBOARD_PORT, DEFAULT_DASHBOARD_REMOTE_PORT, dashboardRemoteLogins, dashboardRemoteOrigins, dashboardUrl, readToken, remoteDashboardUrls, removeToken,
  type RunningDashboard, startDashboard,
} from './dashboard.js';
import { FactoryError } from './errors.js';
import { currentExplanation, Explainer, explanationLines } from './explain.js';
import { issueImporter } from './planning-source.js';
import { Execution, type ExecutionOptions, MERGED_EVERY_MS, MERGED_FIRST_MS, type Retired, type StateListener } from './execution.js';
import { heldJudgement } from './execution/screenshot-judgement.js';
import type { VisualStepOptions } from './execution/workflow-visual.js';
import { startFindingsRefresh } from './findings-checklist.js';
import { checkForgeToken, chooseForge, forgeSettings } from './forge.js';
import { findBwrap, gateInfoRow, warnCodexUpgrade } from './gate.js';
import { holdable, PlanRevisions, prepareRevision } from './plan-revision.js';
import { checkTerms, commitsToCheck, type CommitSpec, type GuardHit, hitReport, installHook, scanBranch, scanChange, scanCommits, scanMrText, worktreeTree } from './guard.js';
import { existsSync } from 'node:fs';
import { writeFileAtomic } from './atomic.js';
import { startAutoLand } from './auto-land-serve.js';
import { updateCommand } from './update-command.js';
import { callSocket, listenSocket, requestSender, socketPath } from './ipc.js';
import { type Job, type JobState, JobStore } from './jobs.js';
import { localTime } from './local-time.js';
import { budgetCommand, metrics } from './metrics-cli.js';
import { passWanted, type PlanApprovalCheck, QueueStore, RunQueue } from './queue.js';
import { followJobs, lockPath, runJob } from './runner.js';
import { runnerLog, startRunnerMemory } from './runner-memory.js';
import { applyNetDefaults } from './net-defaults.js';
import { notifyConfig, notifyTaskCheck, sendNotification, stateNotifier, testNotification } from './notify.js';
import {
  checkLabel, configDir, HANDOFF_MODES, isHandoffMode, isNotifyMode, isWorkspaceColor, loadRegistry, registryWarnings, resolveWorkspace, saveRegistry, setRegistryReadMode, setWorkspaceAutoPlanner, setWorkspaceNotify, verifyCheckout,
  WORKSPACE_COLORS, workspaceColor, type WorkspaceEntry, workspaceNotify, workspaceNotifyMode,
} from './registry.js';
import {
  ensureMcpToken, keepProfilePrivate, loadHandbook, mcpBaseUrl, mcpUrl, packageVersion, probeMcp, profileHasUrl, readMcpToken, redactMcpToken, requireMcpToken,
  replaceMcpToken, rewriteProfileUrl, SERVER_NAME, startServer, TOKEN_LABEL,
} from './server.js';
import { Setup } from './setup.js';
import { handoverLines, limitLine, type StatusRow, statusRows } from './status.js';
import { fileSummaryLines } from './patch.js';
import { prepareTaskChecksDir } from './sandbox-denials.js';
import { prepareStateDir } from './secrets.js';
import { plannerMethod } from './planning-skills.js';
import { rolesWarning } from './skill-roles.js';
import { factoryRoots, OrphanWatch, reapOrphanedSandboxes } from './sandbox-reaper.js';
import { reapThenScan, upkeep } from './recovery.js';
import { KEEP_AWAKE_COMMAND, KEEP_AWAKE_EVERY_MS, KeepAwake } from './keep-awake.js';
import { servePreview } from './managed-preview.js';
import { limitProcesses } from './process-limit.js';
import { TunnelChild, tunnelHealthAddress, tunnelProfile, tunnelScript } from './tunnel.js';
import {
  fetchText, forgeTargets, type HealthDeps, healthExitCode, healthLines, httpAnswers, type QueueFacts, runChecks, runCheckCommand,
} from './health.js';
import { createQueueResourceCheck, freeSpace } from './machine-resources.js';
import { liveOwner } from './pid-lock.js';
import { readClassicProof } from './classic-proof.js';
import { type CheckRecord, checkerWords, CheckStore, checkLines, checkSettings, codexSettings, commitCheck, drainCheckAttempts, gateReader, manualCheckSettings, recordVerdict, refuseDraft, runTaskCheck, TaskChecks } from './task-check.js';
import { rulesBudget } from './task-check-settings.js';
import { AutoChecks, planCheck } from './task-check-auto.js';
import { readOnlyPlanCheck } from './plan-revision-admission.js';
import { queuePlanApproval as principlesQueueApproval } from './workflow-principles.js';
import { coordinatorQuestions, runRevision } from './task-check-codex.js';
import { TicketHistory } from './ticket-history.js';
import { parseFrontMatter, readTask, TASK_DIR, TICKET_DESCRIPTION, TICKET_PATTERN } from './task-file.js';
import { type TestHooks, testHooks } from './test-hooks.js';
import { runGit } from './git.js';
import { originUrl, resolveTarget } from './mr.js';
import { taskStartBranch } from './continues.js';
import { collectRules, overBudgetLines, readJobRulesList, rulesLines } from './rules-docs.js';
import { RETRY_LOOK_EVERY_MS, retriedNotifier, technicalRetryLook } from './technical-retry.js';
import { turnLimitLine } from './turn-limit.js';
import { watchEvents } from './watch.js';
import { DEFAULT_BUDGET_USD, DEFAULT_TIMEOUT_MIN, positiveDecimal, runSmoke } from './live-smoke.js';
import { INSTALLED_SF, serviceCommand } from './service.js';
import { isPlannerHook, plannerCommand, plannerHookCommand } from './planning-copy.js';
import { plannerSession, startPlanner, stopPlanner } from './planner-session.js';
import { prototypesRoot } from './prototypes.js';
import { watchdog } from './watchdog.js';
import { checkStateVersion } from './state-version.js';
import { answerLines, checkArgs, checkJob, checkName, cliCommand, type Command, COMMANDS, socketName, UsageError } from './commands.js';
import { DEFAULT_PORT, parsePort, USAGE } from './cli-usage.js';
import { socketHandler } from './ipc-handlers.js';
import { endRequestWaits } from './coordinator.js';
import {
  MARKER_POLL_MS, markerAtServeStart, markerLines, MarkerWatch, putMarkerBack, readSkippedChecks, recordSkippedCheck, refuseWhileUpdating, removeSkippedChecks, updateMarked,
} from './update.js';

const dashboardOn = (): boolean => process.env.SF_DASHBOARD !== 'off';

// options.tunnel: sf up --no-tunnel's off, over SF_TUNNEL; fromEnvFile: the settings that auth.env gave (sf serve).
async function serve(options: { tunnel?: 'off'; fromEnvFile?: readonly string[] } = {}): Promise<{ dashboard: URL | undefined }> {
  const port = parsePort('SF_PORT', DEFAULT_PORT);
  const dashboardPort = parsePort('SF_DASHBOARD_PORT', DEFAULT_DASHBOARD_PORT);
  // SF_DASHBOARD_REMOTE_ORIGINS: an invalid value stops the start; not read with the dashboard off.
  const remoteOrigins = dashboardOn() ? dashboardRemoteOrigins() : [];
  // With them: the remote listener's port and the logins it serves, checked before anything starts.
  const remoteLogins = dashboardRemoteLogins(remoteOrigins);
  const remotePort = remoteOrigins.length > 0 ? parsePort('SF_DASHBOARD_REMOTE_PORT', DEFAULT_DASHBOARD_REMOTE_PORT) : DEFAULT_DASHBOARD_REMOTE_PORT;
  if (remoteOrigins.length > 0) {
    checkDashboardPorts(dashboardPort, remotePort);
  }
  const config = loadConfig();
  // SF_HEALTH, SF_TUNNEL, SF_KEEP_AWAKE and SF_PROCESS_MEMORY_MAX: an invalid value stops the start here.
  const healthOn = healthSetting();
  const keepAwakeOn = keepAwakeSetting();
  const tunnelOn = tunnelSetting() === 'auto' && options.tunnel !== 'off';
  await limitProcesses(); // before any other program starts: each one inherits the limit
  const handbook = await prepareStateDir(config.stateDir).then(() => rolesWarning(config.stateDir)).then((line) => void (line === undefined || console.error(line))).then(() => loadHandbook(undefined, []));
  await plannerMethod(configDir()); // startServer's own reading serves and logs it; one that cannot be read stops the start here, before any job runs
  // Fail at startup on an invalid registry rather than on the first tool call.
  const registry = await loadRegistry();
  registryWarnings(registry).forEach((line) => console.error(line));
  // The Task checks' parent directory, which every other session denies: made here; an unsafe one (a link, another owner) is one warning, and every Task check then fails with task_check_dir_unsafe.
  await prepareTaskChecksDir().catch((error: unknown) => console.error(`warning: ${error instanceof Error ? error.message : String(error)}`));
  // The run queue: an invalid queue.json fails here, as an invalid registry does.
  const queueStore = new QueueStore(config.stateDir, config.maxJobs);
  await queueStore.read();
  const jobs = new JobStore(config.stateDir);
  // Each notification reads the workspace's notify setting from the registry; the factory's own attempt at a technical failure comes before it.
  const { notify, settled: notified } = retriedNotifier(stateNotifier(notifyConfig(), jobs, workspaceNotifyMode), jobs, config);
  // The dashboard starts after recovery; until then its listener is a no-op. So does the run queue's scheduler.
  let dashboard: RunningDashboard | undefined;
  let scheduling = false;
  const reschedule = (job: Job, from: JobState | null): void => {
    if (scheduling && passWanted(job, from)) {
      void runQueue.schedule();
      void revisions.wake();
    }
  };
  // A job of the ticket that runs (non-terminal, not paused) cancels its automatic Task checks.
  let autoChecks: AutoChecks | undefined;
  // The automatic landing and the automatic update (src/auto-land-serve.ts), made after the recovery: a pass of the landing on every ready or pushed job.
  let landing: ReturnType<typeof startAutoLand> | undefined;
  const landingPass = (job: Job): void => void (job.state === 'ready_for_human_review' || job.state === 'pushed' ? landing?.autoLand.pass() : undefined);
  const onStateChange: StateListener = (job, from, lines) => {
    autoChecks?.jobChanged(job);
    notify(job, from, lines);
    dashboard?.onStateChange(job, from);
    reschedule(job, from);
    landingPass(job);
  };
  const tests = testHooks();
  // The Archive of a job whose Task file is active archives the Task file too, through Setup (below).
  const archiveTicket = async (workspace: string, ticket: string, landingId?: string): Promise<Retired | undefined> => (await setup.archiveTicket(workspace, ticket, landingId)).retired;
  const execution = new Execution(config, (name) => resolveWorkspace(name), onStateChange, handbook.text, { ...executionOptions(config, tests), archiveTicket });
  // The tickets' history: New ticket and Save (Setup) and write_task (the MCP server) record the Task file's writes.
  const history = new TicketHistory(config.stateDir);
  // The start screen: the registry and the Task files under the Execution's lock (a finished job leaves with its Task file in the action's acquisition); one issue read for Fill, Jira Create and Refresh.
  const importer = issueImporter({ configDir: configDir(), claudePath: config.claudePath, model: config.reviewModel });
  const setup = new Setup({ configDir: configDir(), jobs, exclusive: (work) => execution.exclusive(work), history, handoffDefault: config.handoff, importer, withTicket: (w, t, work) => runQueue.withTicket(w, t, work) });
  // The morning digest (Generate now, sf digest --now; a scheduled one is notified with its counts), then
  // its timer and the daily worklog's, with the Worklog service (src/serve-timers.ts).
  const digests = new Digests({
    stateDir: config.stateDir, configDir: configDir(), claudePath: config.claudePath,
    notify: (notification) => sendNotification(notification, notifyConfig()),
  });
  const timers = serveTimers({ stateDir: config.stateDir, configDir: configDir(), digests, exclusive: (work) => execution.exclusive(work), onChange: () => dashboard?.refreshSetup(),
    claudePath: config.claudePath, model: config.reviewModel });
  // The plain explanation of each stop: the job follower starts one when a job reaches a
  // new needs_human stop, the start one for each stopped job without; the open pages get it.
  const explainer = new Explainer({ jobs, configDir: configDir(), claudePath: config.claudePath, onWritten: (workspace, ticket) => dashboard?.refreshJob(workspace, ticket) });
  // The run queue's scheduler: a pass after recovery, on every job state change (sf serve's own and the
  // runners', below), on every change of the queue; a pass that changed something refreshes every page.
  // At a usage limit's reset it resumes the parked jobs (or marks them, under wait) and sends one
  // notification. With the automatic checks the queue starts a ticket only when its plan is ready or
  // forced, and a ticket added without a check, or found without one once nothing else holds it,
  // gets one.
  const runQueue = new RunQueue(queueStore, execution, setup, jobs, {
    onChange: () => dashboard?.refreshSetup(),
    notify: (notification) => sendNotification(notification, notifyConfig()),
    planCheck: (workspace, ticket, entry, reads) => revisions.planCheck(workspace, ticket, entry, reads),
    planApproval: queuePlanApproval(history),
    onQueueChanged: () => void revisions.wake(),
    onAdded: (workspace, ticket) => void autoChecks?.triggerIfUnchecked(workspace, ticket),
    onUnchecked: (workspace, ticket) => void autoChecks?.triggerIfUnchecked(workspace, ticket),
    // The updating marker: no start or limit reset while sf update drains or builds.
    updating: () => updateMarked(config.stateDir),
    // A ticket queued by itself (auto_queue) is recorded in its history.
    history,
    // No queued start while the machine is busy (SF_QUEUE_MAX_LOAD, SF_QUEUE_MIN_MEMORY_GB, SF_QUEUE_MIN_DISK_GB).
    resourceCheck: createQueueResourceCheck({ stateDir: config.stateDir, maxLoad: config.queueMaxLoad, minMemoryGb: config.queueMinMemoryGb, minDiskGb: config.queueMinDiskGb }),
  });
  // A ready check, automatic or the dashboard's Check, puts its ticket in the queue in a workspace
  // with auto_queue (addByItself, which reads the workspace's plan check gate again under the lock).
  const queueByItself = (workspace: string, ticket: string, record: CheckRecord): void => {
    void runQueue.addByItself(workspace, ticket, record.sha256, gateReader(configDir())).catch((error: unknown) => console.error(error));
  };
  // The Task checks: started from the dashboard, read by the Context owner's task_check; an ended
  // check reaches every page, and the page of the ticket's job gets its detail (its results).
  // A check's worktree shares the checkout's Git directory: when the last check of the workspace
  // ended, the config lock its sandbox left goes unless a job runs there.
  const checks: TaskChecks = new TaskChecks({
    ...checkSettings(config, configDir()), resolve: (name) => resolveWorkspace(name),
    onSettled: (workspace, ticket, settled) => {
      dashboard?.refreshSetup([workspace, ticket]);
      if (!checks.runningIn(workspace)) {
        void execution.afterTaskCheck(workspace, ticket);
      }
      // The dashboard's Check that ended ready queues as an automatic one does (onReady).
      if (!settled.auto && settled.record !== undefined && recordVerdict(settled.record) === 'ready') {
        queueByItself(workspace, ticket, settled.record);
      }
      // A queued ticket may be ready after this check, or its plan due for a revision.
      void runQueue.schedule();
      void revisions.wake();
    },
  });
  // The factory's plan revision of queued Tasks from their checks' findings (src/plan-revision.ts), with the automatic checks: each
  // workspace's policy read afresh (its gate with the overlay's patch, its workspaces.json plan_revision), the gate's Codex settings under it.
  const revisions = new PlanRevisions({
    stateDir: config.stateDir, enabled: config.taskCheckAuto, gate: gateReader(configDir()), resolve: (name) => resolveWorkspace(name), entries: async () => (await queueStore.read()).entries,
    queue: runQueue, checks, auto: () => autoChecks, jobs, history, questions: coordinatorQuestions(config.stateDir), codex: codexSettings(config),
    sandboxMissing: () => (config.sandbox === undefined ? 'SF_SANDBOX is off.' : findBwrap() === undefined ? 'there is no bwrap on PATH.' : undefined),
    revise: (target, settings, signal) => runRevision({
      ...target, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot, configDir: configDir(), sandbox: config.sandbox !== undefined, signal, prepare: () => prepareRevision(target),
    }, settings),
    onChange: () => {
      dashboard?.refreshSetup();
      dashboard?.coordinatorChanged();
    },
  });
  // The automatic Task checks, unless SF_TASK_CHECK_AUTO=off: write_task, the watcher of every workspace's .software-factory
  // folder, the run queue and its re-check sweep trigger them; a check that ends not ready or failed is notified like a job,
  // except as task-check-auto.ts says. Those a change scheduled are saved, and armed again at the start (recover, below).
  if (config.taskCheckAuto) {
    autoChecks = new AutoChecks({
      checks, jobs, resolve: (name) => resolveWorkspace(name), parallel: config.taskCheckParallel,
      queued: async () => (await queueStore.read()).entries.map((entry) => ({ ...entry, force: entry.force === true })),
      ...(tests.taskCheckDelayMs !== undefined ? { delayMs: tests.taskCheckDelayMs } : {}), // a test hook: a shorter time from the last trigger to the check
      workspaces: async () => Object.entries((await loadRegistry()).workspaces).map(([name, entry]) => ({ name, workCheckout: entry.read_checkout })),
      onCheckEnded: (record) => {
        dashboard?.refreshSetup();
        void notifyTaskCheck(record, notifyConfig(), workspaceNotifyMode);
      },
      onReady: queueByItself,
      // The plan revision: full checks while a round's re-check is awaited, no notice of the plans it acts on.
      fullDue: (workspace, ticket) => revisions.boundaryPending(workspace, ticket), managed: (workspace, ticket) => revisions.managed(workspace, ticket),
      onTaskChanged: () => void revisions.wake(), gate: gateReader(configDir()),
      // The updating marker: a check due meanwhile is recorded for the catch-up.
      update: { updating: () => updateMarked(config.stateDir), skipped: (workspace, ticket) => recordSkippedCheck(config.stateDir, { workspace, ticket }) },
    });
  }
  // The port the MCP endpoint bound, once it listens (SF_PORT=0: any free port).
  let boundMcpPort: number | undefined;
  // The socket first: it refuses a second sf serve on the same state before recovery touches it.
  const socket = await listenSocket(config.stateDir, socketHandler({
    execution, queue: runQueue, checks, digests, worklog: timers.worklog, setup, mcpPort: () => boundMcpPort, toInstall: async () => landing?.updates.waiting(),
    stateDir: config.stateDir, testHooks: tests, onQueueChange: () => dashboard?.refreshSetup(), onCoordinatorChange: () => dashboard?.coordinatorChanged(),
    // The plan's waiting mark is on the tickets payload: the open pages get the tickets again.
    onPlannerChanged: (workspace, ticket) => dashboard?.refreshSetup([workspace, ticket]),
  }));
  let server;
  // The updating marker at the start: the jobs of a finished (restart_pending) or dead
  // (draining) update to resume, the marker removed already; or a marker that stays, under which
  // recovery repairs the states but starts no runner.
  // A start that fails after it took the marker puts it back, so the next sf serve resumes the jobs.
  let atStart: Awaited<ReturnType<typeof markerAtServeStart>> | undefined;
  try {
    // The state format: a newer one is refused (state_too_new) before anything reads it.
    await checkStateVersion(config.stateDir);
    // The MCP token: made on the first start; an invalid file stops the start.
    const narrowed = await ensureMcpToken(config.stateDir);
    if (narrowed !== undefined) {
      console.error(`warning: ${narrowed}`);
    }
    atStart = await markerAtServeStart(config.stateDir);
    await execution.recover({ startRunners: !atStart.gated });
    server = await startServer(port, config.stateDir, handbook, await packageVersion(), execution, checks, history, runQueue, autoChecks, configDir());
    boundMcpPort = server.port;
  } catch (error) {
    await putMarkerBack(config.stateDir, atStart?.taken).catch((putError: unknown) => console.error(putError));
    await socket.close();
    throw error;
  }
  // The tunnel with SF_TUNNEL=auto and a tunnel profile: started once serve answers, below.
  const tunnel = tunnelOn && existsSync(tunnelProfile()) ? new TunnelChild({
    script: tunnelScript(), stateDir: config.stateDir, address: tunnelHealthAddress(), token: () => readMcpToken(config.stateDir),
  }) : undefined;
  // The health checks, unless SF_HEALTH=off (src/recovery.ts): every CHECK_EVERY_MS (logins
  // hourly), the traffic light of the dashboard, one notification when a check turns down or is ok
  // again, the tunnel's recovery and the sandbox reaper before each sandboxes check.
  const upkept = upkeep({
    health: healthOn, tunnel, roots: () => factoryRoots(config), watch: new OrphanWatch(() => factoryRoots(config)),
    deps: healthDeps(config, {
      mcp: async () => ({ port: boundMcpPort, token: await readMcpToken(config.stateDir).catch(() => undefined) }),
      queue: async () => ({ view: await runQueue.view(), lastStart: (await queueStore.read()).last_start, newestJob: newestJob(await jobs.list()) }),
      digests: digests.store,
    }),
    monitor: { onChange: () => dashboard?.healthChanged(), notify: (notification) => sendNotification(notification, notifyConfig()) },
  });
  const healthMonitor = upkept.monitor;
  // The managed previews of handed-over workflow jobs (src/managed-preview.ts), reconciled once the listeners run.
  const preview = servePreview({ jobs, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot, configDir: configDir(), sandboxOn: config.sandbox !== undefined, onChange: (w, t) => dashboard?.refreshJob(w, t) });
  try {
    await autoChecks?.start(); // the watchers before the dashboard and the recovery: an edit the dashboard saves is seen from its first request on
    if (dashboardOn()) {
      // The ticket page's planner session (src/planner-session.ts), with this service's environment and folders.
      const sessionDeps = { env: process.env, stateDir: config.stateDir, configDir: configDir() };
      // The planners' prototypes the ticket page links (src/prototypes.ts), in this service's planning folder.
      let prototypes: string | undefined;
      try {
        prototypes = prototypesRoot(planningDir());
      } catch (error) {
        console.error(`warning: ${error instanceof Error ? error.message : String(error)} The dashboard shows no prototypes.`);
      }
      // The dashboard's actions (DashboardActions: start, approve, abort, say, retryReview,
      // acceptGate and archiveFinished) run on the same Execution as the socket commands.
      dashboard = await startDashboard(dashboardPort, config.stateDir, jobs, execution, setup, {
        gate: config.gate.on, checks, ...(autoChecks !== undefined ? { autoChecks } : {}), queue: runQueue, onWorkspacesChanged: () => void autoChecks?.rereadWorkspaces(), digests, worklog: timers.worklog, remoteOrigins, remoteLogins, remotePort, workflowEditor: { config, configRoot: configDir() },
        planner: { start: (w, t, result) => startPlanner(w, t, sessionDeps, result), session: (w, t) => plannerSession(w, t, sessionDeps), stop: (w, t) => stopPlanner(w, t, sessionDeps) },
        issues: importer, preview,
        ...(healthMonitor !== undefined ? { health: healthMonitor } : {}),
        ...(prototypes !== undefined ? { prototypes } : {}),
      });
    } else {
      await removeToken(config.stateDir);
    }
  } catch (error) {
    await putMarkerBack(config.stateDir, atStart.taken).catch((putError: unknown) => console.error(putError));
    await Promise.all([server.close(), socket.close(), preview.close(), autoChecks?.close()]);
    throw error;
  }
  preview.start();
  // No token in the output: the service's journal keeps it. sf dashboard prints the URL.
  console.log(dashboard !== undefined
    ? `${SERVER_NAME} dashboard http://127.0.0.1:${dashboard.url.port}/d/${TOKEN_LABEL}/ (sf dashboard prints the full URL)`
    : `${SERVER_NAME} dashboard off (SF_DASHBOARD=off)`);
  if (dashboard?.remotePort !== undefined) {
    console.log(`${SERVER_NAME} dashboard remote listener 127.0.0.1:${dashboard.remotePort}`);
  }
  for (const remote of remoteOrigins) {
    console.log(`${SERVER_NAME} dashboard through Tailscale ${remote}/d/${TOKEN_LABEL}/`);
  }
  if (!config.gate.on && config.gate.missing === true) {
    console.log(`gate: off (${config.gate.reason}); the Claude review decides`);
  }
  console.log(`${SERVER_NAME} listening on ${mcpUrl(server.port)}`);
  console.log(`${SERVER_NAME} socket ${socket.path}`);
  // The runners write the state of their jobs; the dashboard hears of it from disk. A job that left working,
  // awaiting_review or preparing_mr may free a hand-over that met the sandbox's config lock, and so may sf
  // serve's start. The run queue hears of both: a runner's job that reached ready_for_human_review frees a slot.
  const followed = followJobs(jobs, (job, from) => {
    autoChecks?.jobChanged(job);
    explainer.jobChanged(job);
    dashboard?.onStateChange(job, from);
    execution.afterJobChange(job, from).catch((error: unknown) => console.error(error));
    reschedule(job, from);
    landingPass(job);
  }, undefined, { onPreparationEvent: () => dashboard?.refreshJobs(), onCheckpoint: (w, t) => dashboard?.refreshJob(w, t) }); // a run's event in MR preparation: the board's Now line; a checkpoint-only change: the job's confirmation panel
  execution.handOverLocked().catch((error: unknown) => console.error(error));
  await autoChecks?.recover().catch((error: unknown) => console.error(error)); // the saved automatic checks, before the queue's first pass looks
  scheduling = true;
  void runQueue.schedule();
  void revisions.wake();
  // A pass of the landing now, after the recovery, on every ready or pushed state change and every PASS_EVERY_MS; a look of the update after the timer's.
  // The updater reads the memory limit of auth.env anew: a value corrected there holds without a restart of sf serve.
  const updaterEnv = shellEnv((options.fromEnvFile ?? []).filter((name) => name === 'SF_SERVICE_MEMORY_MAX'));
  landing = startAutoLand(execution, { stateDir: config.stateDir, queueStore, runQueue, setup, checks, revisions, digests, worklog: timers.worklog, packageRoot: PACKAGE_ROOT, updaterEnv, cli: fileURLToPath(new URL('./cli.js', import.meta.url)) });
  timers.start();
  // The updating marker while sf serve runs: its poll; the catch-up once the marker is gone
  // (what the gates held back), the resume of the jobs of an update that finished or died.
  const catchUp = async (): Promise<void> => {
    await execution.ensureResumable().catch((error: unknown) => console.error(error));
    await runQueue.schedule();
    await execution.handOverLocked().catch((error: unknown) => console.error(error));
    for (const { workspace, ticket } of await readSkippedChecks(config.stateDir)) {
      await autoChecks?.triggerIfUnchecked(workspace, ticket);
    }
    await removeSkippedChecks(config.stateDir);
  };
  const markerWatch = new MarkerWatch(config.stateDir, atStart.gated, {
    resume: ({ workspace, ticket }) => execution.resumePaused(workspace, ticket),
    catchUp,
  }, tests.markerPollMs ?? MARKER_POLL_MS);
  if (atStart.resume !== undefined) {
    markerWatch.finish(atStart.resume).catch((error: unknown) => console.error(error)).finally(() => markerWatch.start());
  } else {
    markerWatch.start();
  }
  explainer.start().catch((error: unknown) => console.error(error));
  // The pass of merged jobs: a minute after the start, then every 10 minutes; the archived jobs leave every page.
  const archiveMerged = (): void => void execution.archiveMergedJobs().then((done) => done.forEach((job) => dashboard?.onStateChange(job, job.state)), (error: unknown) => console.error(error));
  const findingsRefresh = startFindingsRefresh(config); // each workspace's findings checklist, once a day (SF_FINDINGS_CHECKLIST)
  // The laptop stays awake while a job runs (src/keep-awake.ts), unless SF_KEEP_AWAKE=off.
  const keepAwake = keepAwakeOn ? new KeepAwake({ intervalMs: KEEP_AWAKE_EVERY_MS, jobs: () => jobs.list(), command: KEEP_AWAKE_COMMAND }) : undefined;
  keepAwake?.start();
  // The tunnel's check needs the factory to answer, so it starts here; its group ends with sf serve.
  if (tunnel !== undefined) {
    process.once('exit', () => tunnel.stopNow());
    await tunnel.start();
  } else {
    console.log(`tunnel: not started (${tunnelOn ? `no tunnel profile: ${tunnelProfile()}` : options.tunnel === 'off' ? '--no-tunnel' : 'SF_TUNNEL=off'})`);
  }
  // The sessions' Bash sandboxes left over: before each sandboxes check, or every REAP_EVERY_MS with SF_HEALTH=off.
  upkept.start();
  const retries = technicalRetryLook({ jobs, config, execution, notify: stateNotifier(notifyConfig(), jobs, workspaceNotifyMode), refresh: () => dashboard?.refreshJobs() }); // the factory's own attempts that are due: now, then every 30 s; nothing is awaited from here to the signals' handlers, which wait for a look
  const passTimers = [setTimeout(archiveMerged, MERGED_FIRST_MS).unref(), setInterval(archiveMerged, MERGED_EVERY_MS).unref(), setTimeout(retries.look, 0).unref(), setInterval(retries.look, RETRY_LOOK_EVERY_MS).unref()];

  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    console.log(`${SERVER_NAME} received ${signal}, shutting down`);
    followed.close();
    markerWatch.close();
    runQueue.close();
    revisions.close();
    const savedChecks = autoChecks?.close(); // the writes and removals of the saved automatic checks, waited for below
    timers.close();
    explainer.close();
    upkept.close();
    keepAwake?.stop();
    passTimers.forEach((timer) => clearTimeout(timer));
    landing?.stop();
    findingsRefresh?.close();
    // The waits of sf coordinator wait-request end first: their open connections would hold the socket's close. The factory's own attempts and their notifications are waited for even when another close fails.
    endRequestWaits();
    Promise.all([server.close(), socket.close(), dashboard?.close(), tunnel?.stop(), drainCheckAttempts(), preview.close(), savedChecks, retries.close()]).finally(() => Promise.all([retries.close(), notified()])).then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return { dashboard: dashboard?.url };
}

// `sf up`: sf serve in this process (the tunnel is its child), the dashboard in the browser.
async function up(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { 'no-open': { type: 'boolean' }, 'no-tunnel': { type: 'boolean' } } });
  if (positionals.length !== 0) {
    throw new UsageError('up takes no arguments (only --no-open and --no-tunnel).');
  }
  // The tunnel is serve's (SF_TUNNEL); --no-tunnel is SF_TUNNEL=off.
  const { dashboard } = await serve(values['no-tunnel'] === true ? { tunnel: 'off' } : {});
  if (values['no-open'] === true || dashboard === undefined) {
    return;
  }
  try {
    // The real URL, in this process only: serve printed it with <token>.
    await openInBrowser(dashboard.href);
  } catch (error) {
    // The launcher's "open the URL above by hand" does not hold: the line above has <token>.
    const reason = (error instanceof Error ? error.message : String(error)).replace(/; open the URL above by hand\.$/, '');
    console.error(`sf: ${reason}; run sf dashboard for the URL and open it by hand.`);
  }
}

// The hand-over setting that decides for a workspace's jobs: its own handoff, else
// SF_HANDOFF with this shell's value (sf serve reads its own environment).
function handoffLabel(entry: WorkspaceEntry): string {
  if (entry.handoff !== undefined) {
    return `${entry.handoff} (this workspace)`;
  }
  try {
    return `${handoffSetting()} (SF_HANDOFF)`;
  } catch { // an invalid SF_HANDOFF: the row says so
    return 'SF_HANDOFF (invalid)';
  }
}

// The workspace's colour on the board: its own, else the one its name picks.
function colorLabel(name: string, entry: WorkspaceEntry): string {
  return entry.color !== undefined ? entry.color : `${workspaceColor(name)} (by its name)`;
}

async function checkout(path: string, option: string): Promise<string> {
  try {
    return await verifyCheckout(resolve(path), `${option} ${path}`);
  } catch (error) {
    throw error instanceof FactoryError ? new FactoryError(error.code, error.message.replace(/^The /, '')) : error;
  }
}

async function workspace(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: command === 'add' ? { read: { type: 'string' }, work: { type: 'string' }, handoff: { type: 'string' }, color: { type: 'string' }, label: { type: 'string' } } : {},
  });
  if (command === 'list') {
    if (positionals.length > 0) {
      throw new UsageError('workspace list takes no arguments.');
    }
    const entries = Object.entries((await loadRegistry()).workspaces);
    if (entries.length === 0) {
      console.log('No workspaces registered.');
    }
    for (const [name, entry] of entries) {
      // The label only when it has one, the notify setting only when it is not the default,
      // auto-planner only when it is on, and the last review's skill only when it has one.
      const notify = workspaceNotify(entry);
      const label = entry.label !== undefined ? `\n  label: ${entry.label}` : '';
      const autoPlanner = entry.auto_planner === true ? '\n  auto-planner: on' : '';
      const lastReview = entry.last_review_skill !== undefined ? `\n  last review: ${entry.last_review_skill}` : '';
      console.log(`${name}\n  checkout: ${entry.read_checkout}\n  hand-over: ${handoffLabel(entry)}\n  colour: ${colorLabel(name, entry)}${label}${notify !== 'full' ? `\n  notify: ${notify}` : ''}${autoPlanner}${lastReview}`);
    }
    return;
  }
  // sf workspace notify <name> full|brief|off: full removes the key (the default).
  if (command === 'notify') {
    if (positionals.length > 2) {
      throw new UsageError(`unexpected argument "${positionals[2]}".`);
    }
    const [name, notify] = [checkName(positionals[0]), positionals[1]];
    if (!isNotifyMode(notify)) {
      throw new UsageError(notify === undefined ? 'workspace notify needs <name> full|brief|off.' : `notify must be full, brief or off, got "${notify}".`);
    }
    await setWorkspaceNotify(name, notify);
    console.log(`Workspace "${name}" notifies ${notify}.`);
    return;
  }
  // sf workspace auto-planner <name> on|off: off removes the key (the default).
  if (command === 'auto-planner') {
    if (positionals.length > 2) {
      throw new UsageError(`unexpected argument "${positionals[2]}".`);
    }
    const [name, value] = [checkName(positionals[0]), positionals[1]];
    if (value !== 'on' && value !== 'off') {
      throw new UsageError(value === undefined ? 'workspace auto-planner needs <name> on|off.' : `auto-planner must be on or off, got "${value}".`);
    }
    await setWorkspaceAutoPlanner(name, value === 'on');
    console.log(value === 'on'
      ? `Workspace "${name}" starts the Claude Code planner of each ticket created on the dashboard by itself.`
      : `Workspace "${name}" starts no planner by itself.`);
    return;
  }
  if (positionals.length > 1) {
    throw new UsageError(`unexpected argument "${positionals[1]}".`);
  }
  if (command === 'add') {
    const name = checkName(positionals[0]);
    const read = values.read as string | undefined;
    if (read === undefined) {
      throw new UsageError('workspace add requires --read <path>.');
    }
    if (values.work !== undefined) {
      throw new FactoryError('work_checkout_retired', '--work is not supported: every job works in a worktree of the checkout.');
    }
    const handoff = values.handoff;
    if (handoff !== undefined && !isHandoffMode(handoff)) {
      throw new UsageError(`--handoff must be ${HANDOFF_MODES.join(' or ')}, got "${String(handoff)}".`);
    }
    const color = values.color;
    if (color !== undefined && !isWorkspaceColor(color)) {
      throw new UsageError(`--color must be one of ${WORKSPACE_COLORS.join(', ')}, got "${String(color)}".`);
    }
    // --label "" removes the label, a text sets it, no --label keeps it.
    const labelGiven = typeof values.label === 'string';
    const label = typeof values.label === 'string' ? checkLabel(values.label) : undefined;
    const registry = await loadRegistry();
    const real = await checkout(read, '--read');
    // Registered: the same checkout with --handoff, --color or --label changes those, the rest stays.
    const existing = Object.hasOwn(registry.workspaces, name) ? registry.workspaces[name] : undefined;
    if (existing !== undefined && (existing.read_checkout !== real || (handoff === undefined && color === undefined && !labelGiven))) {
      throw new FactoryError('workspace_exists', `workspace "${name}" is already registered; remove it first, or give the same --read with --handoff, --color or --label to change those.`);
    }
    const { label: oldLabel, ...others } = existing ?? {};
    const kept = labelGiven ? label : oldLabel;
    const entry: WorkspaceEntry = { ...others, read_checkout: real, ...(handoff !== undefined ? { handoff } : {}), ...(color !== undefined ? { color } : {}), ...(kept !== undefined ? { label: kept } : {}) };
    registry.workspaces[name] = entry;
    await saveRegistry(registry);
    console.log(`${existing === undefined ? 'Registered' : 'Updated'} workspace "${name}" (checkout: ${entry.read_checkout}; hand-over: ${handoffLabel(entry)}; colour: ${colorLabel(name, entry)}${entry.label !== undefined ? `; label: ${entry.label}` : ''}).`);
    return;
  }
  if (command === 'remove') {
    const name = checkName(positionals[0]);
    const registry = await loadRegistry();
    if (!Object.hasOwn(registry.workspaces, name)) {
      throw new FactoryError('workspace_not_found', `workspace "${name}" is not registered.`);
    }
    delete registry.workspaces[name];
    await saveRegistry(registry);
    console.log(`Removed workspace "${name}".`);
    return;
  }
  throw new UsageError(command === undefined ? 'a workspace command is required.' : `unknown workspace command "${command}".`);
}

// The result of a socket command of sf serve; a refusal throws its code and message.
async function request(command: string, args: string[]): Promise<Record<string, unknown>> {
  const response = await callSocket(stateDir(), { command, args, by: requestSender(process.env) });
  if (!response.ok) {
    throw new FactoryError(response.error.code, response.error.message);
  }
  return response.result as Record<string, unknown>;
}

// A command of the table (src/commands.ts): its arguments checked here, then sent as typed to sf
// serve, which checks them again with the same checkArgs; the answer printed.
async function viaServer(command: Command, args: string[]): Promise<void> {
  const { flags } = checkArgs(command, args);
  const { lines, failed, exitCode } = answerLines(command, await request(socketName(command), args), flags);
  console.log(lines.join('\n'));
  if (failed) {
    process.exitCode = exitCode ?? 1;
  }
}

// What every Execution of sf serve, its runners and sf check-task is given: the /proc of a
// test hook (TestHooks.procDir) for the sandbox's config lock check, the real one without
// it; and the run queue's limit for its own starts, max_running of queue.json read at each.
function executionOptions(config: Config, hooks: TestHooks): ExecutionOptions & { visual?: VisualStepOptions } {
  return {
    ...(hooks.procDir !== undefined ? { lockProc: hooks.procDir } : {}),
    // The test hook's selector, the same in sf serve and in every sf run (test-hooks.ts).
    ...(hooks.engine !== undefined ? { engine: () => hooks.engine! } : {}),
    // The test hook's judgement session, held until its file exists (test-hooks.ts).
    ...(hooks.judgement !== undefined ? { visual: { judge: () => heldJudgement(hooks.judgement!) } } : {}),
    maxRunning: async () => (await new QueueStore(config.stateDir, config.maxJobs).read()).max_running,
  };
}

// `sf run <workspace> <ticket>`: the job's runner, started detached by sf serve. Runs the
// queued requests, the turns, the reviews and the gate of the job, notifies like sf serve, and
// ends when nothing is left to run; runner_running when the job has a runner already.
async function run(args: string[]): Promise<void> {
  if (args.length !== 2) {
    throw new UsageError('run needs <workspace> <ticket>.');
  }
  const [workspace, ticket] = checkJob(args, 'run');
  // Registry reads leave unknown entry keys out and log them in runner.log (a runner built before an update added a setting); then the memory policy (runner-memory.ts), before any job work.
  setRegistryReadMode({ runner: runnerLog });
  try {
    await startRunnerMemory(workspace);
    await runJobOf(workspace, ticket);
  } finally {
    setRegistryReadMode('strict');
  }
}

// The body of sf run, with its registry reads in runner mode.
async function runJobOf(workspace: string, ticket: string): Promise<void> {
  const config = loadConfig();
  // The state format: a runner refuses a newer one (state_too_new).
  await checkStateVersion(config.stateDir);
  const handbook = await loadHandbook(undefined, []); // its text alone: a job has no planning method
  const jobs = new JobStore(config.stateDir);
  if ((await jobs.read(workspace, ticket)) === undefined) {
    throw new FactoryError('job_not_found', `There is no job for ${workspace}/${ticket}.`);
  }
  const { notify } = retriedNotifier(stateNotifier(notifyConfig(), jobs, workspaceNotifyMode), jobs, config);
  const sending = new Set<Promise<void>>();
  const onStateChange: StateListener = (job, from, lines) => {
    const sent = notify(job, from, lines);
    sending.add(sent);
    void sent.finally(() => sending.delete(sent));
  };
  const execution = new Execution(config, (name) => resolveWorkspace(name), onStateChange, handbook.text, { runner: { workspace, ticket }, ...executionOptions(config, testHooks()) });
  console.log(`${new Date().toISOString()} runner ${process.pid} for ${workspace}/${ticket} started`);
  await runJob(jobs.dir(workspace, ticket), execution, { settle: async () => void (await Promise.allSettled([...sending])) });
  console.log(`${new Date().toISOString()} runner ${process.pid} for ${workspace}/${ticket} ended`);
}

// sf rules <workspace> [ticket]: the coding rules that would be given, without their text. A
// ticket whose job has its rules stored: the job's own list (rules.json), as its prompts carry them; a job with a base commit
// and nothing stored: its error when it failed at Start (rules_failed, rules_over_budget), else none (it started without them). Else read at
// the Task file's base or continues (fetched as Start does), at the checkout's HEAD without a ticket, ending with a line when a Start would be refused.
async function rules(args: string[]): Promise<void> {
  if (args.length < 1 || args.length > 2) {
    throw new UsageError('rules needs <workspace> [ticket].');
  }
  const name = checkName(args[0]);
  const ticket = args.length === 2 ? checkJob(args, 'rules')[1] : undefined;
  const workspace = await resolveWorkspace(name);
  const checkout = workspace.workCheckout;
  let commit: string;
  if (ticket === undefined) {
    const head = await runGit(checkout, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (head.code !== 0) {
      throw new FactoryError('base_not_found', `The checkout of ${name} has no HEAD commit.`);
    }
    commit = head.stdout.toString('utf8').trim();
  } else {
    const jobs = new JobStore(stateDir());
    const job = await jobs.read(name, ticket);
    if (job?.base_commit != null) {
      const stored = await readJobRulesList(jobs.dir(name, ticket));
      if (stored !== undefined) {
        console.log([...rulesLines(name, stored), "Stored at the job's Start: the rules its prompts carry."].join('\n'));
      } else if (job.error?.code === 'rules_failed' || job.error?.code === 'rules_over_budget') {
        console.log(`The job of ${name}/${ticket} failed at Start: ${job.error.message}`);
      } else {
        console.log(`The job of ${name}/${ticket} has no stored rules (it started before rules were stored): its prompts carry no <rules> block.`);
      }
      return;
    }
    const base = taskStartBranch(parseFrontMatter(await readTask(workspace, ticket)));
    if (base === '' || base.startsWith('-') || (await runGit(checkout, ['check-ref-format', '--branch', base])).code !== 0) {
      throw new FactoryError('base_not_found', `The base "${base}" is not a valid branch name.`);
    }
    commit = (await resolveTarget(checkout, base)).commit;
  }
  const budget = await rulesBudget(name, configDir(), rulesMaxBytes());
  const { list } = await collectRules(checkout, commit, { workspace: name, skip: workspace.rulesSkip ?? [], configDir: configDir(), ...budget });
  console.log([...rulesLines(name, list), ...overBudgetLines(list, budget.file)].join('\n'));
}

// sf check-task <workspace> <ticket>: one Task check in this process, without sf serve;
// the record goes to the state directory, as from the dashboard's Check.
async function checkTask(args: string[]): Promise<void> {
  if (args.length !== 2) {
    throw new UsageError('check-task needs <workspace> <ticket>.');
  }
  const [name, ticket] = checkJob(args, 'check-task');
  const config = loadConfig();
  // It runs in this process, past sf serve's gates.
  refuseWhileUpdating(config.stateDir);
  const workspace = await resolveWorkspace(name);
  const task = await readTask(workspace, ticket);
  refuseDraft(ticket, task);
  const settings = await manualCheckSettings(config, configDir(), name);
  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  console.error(`Checking ${TASK_DIR}/${ticket}.md of ${name}: ${checkerWords(settings)} it and the repository; this takes a few minutes.`);
  // A manual check: always full, never a follow-up.
  const run = await runTaskCheck(workspace, ticket, task, { ...settings, followUp: false, signal: abort.signal });
  const path = await commitCheck(new CheckStore(config.stateDir), run, { model: settings.model, effort: settings.effort });
  console.log([...checkLines(run.record), '', `stored: ${path}`].join('\n'));
  // The check's worktree shared the checkout's Git directory: the config lock its sandbox left
  // goes as after a check of sf serve's, unless a job of the workspace runs.
  await new Execution(config, (workspaceName) => resolveWorkspace(workspaceName), undefined, undefined, executionOptions(config, testHooks())).afterTaskCheck(name, ticket);
  if (run.record.status === 'failed') {
    process.exitCode = 1;
  }
}

// sf smoke [--keep] [--timeout-min N] [--budget-usd N]: the options checked here, the run
// in src/live-smoke.ts. Returns the exit code: 0 when every step passed, 1 otherwise.
async function smoke(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: { keep: { type: 'boolean' }, 'timeout-min': { type: 'string' }, 'budget-usd': { type: 'string' } },
  });
  if (positionals.length !== 0) {
    throw new UsageError('smoke takes no arguments (only --keep, --timeout-min N and --budget-usd N).');
  }
  const decimal = (name: 'timeout-min' | 'budget-usd', fallback: number): number => {
    const raw = values[name];
    if (raw === undefined) {
      return fallback;
    }
    const value = positiveDecimal(raw);
    if (value === undefined) {
      throw new UsageError(`--${name} must be a positive number (for example 0.05), got "${raw}".`);
    }
    return value;
  };
  const timeoutMin = decimal('timeout-min', DEFAULT_TIMEOUT_MIN);
  const budgetUsd = decimal('budget-usd', DEFAULT_BUDGET_USD);
  return runSmoke({ keep: values.keep === true, timeoutMin, budgetUsd });
}

// sf digest [--now], through the socket of sf serve.
async function digest(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { now: { type: 'boolean' } } });
  if (positionals.length > 0) {
    throw new UsageError('digest takes no arguments but --now.');
  }
  if (values.now === true) {
    const result = await request(socketName(COMMANDS.digestRun), []);
    console.log(`digest: ${String(result.path)}\ncost: ${typeof result.cost_usd === 'number' ? `$${result.cost_usd.toFixed(4)}` : 'unknown'}`);
    return;
  }
  const result = await request(socketName(COMMANDS.digestLatest), []);
  if (result.digest === null) {
    console.log('No digest yet: sf digest --now makes one.');
    return;
  }
  const period = result.period as { from: string; to: string };
  const counts = result.counts as { landed: number; live_branches: number; impact: number };
  console.log([
    `digest: ${String(result.digest)}`,
    `period: ${localTime(period.from) ?? period.from} to ${localTime(period.to) ?? period.to}`,
    `landed: ${counts.landed}`, `live branches: ${counts.live_branches}`, `mine need attention: ${counts.impact}`,
    ...(typeof result.error === 'string' ? [`model: failed (${result.error}); the Git data is shown`] : []),
  ].join('\n'));
}

// sf explain <workspace> <ticket>: read from the state directory, without sf serve or a model call.
async function explain(args: string[]): Promise<void> {
  if (args.length !== 2) {
    throw new UsageError('explain needs <workspace> <ticket>.');
  }
  const [workspace, ticket] = checkJob(args, 'explain');
  const jobs = new JobStore(stateDir());
  const job = await jobs.read(workspace, ticket);
  if (job === undefined) {
    throw new FactoryError('job_not_found', `There is no job for ${workspace}/${ticket}.`);
  }
  console.log(explanationLines(await currentExplanation(jobs, job)).join('\n'));
}

async function notifyTest(args: string[]): Promise<void> {
  if (args.length !== 0) {
    throw new UsageError('notify-test takes no arguments.');
  }
  const results = await sendNotification(testNotification(new Date().toISOString()), notifyConfig());
  for (const result of results) {
    console.log(`${result.channel}: ${result.status} (${result.message})`);
  }
  if (results.some((result) => result.status === 'failed')) {
    process.exitCode = 1;
  }
}

// `sf info`: one screen with everything a person asks before the first command. Works without
// sf serve; what needs it says so.
async function info(args: string[]): Promise<void> {
  if (args.length !== 0) {
    throw new UsageError('info takes no arguments.');
  }
  const state = stateDir();
  const lines: string[] = [];
  const row = (name: string, value: string): void => {
    lines.push(`${name.padEnd(14)}${value}`);
  };
  row('version', `${SERVER_NAME} ${await packageVersion()}`);
  row('config', configDir());
  const envFile = envFilePath();
  row('env file', envFile === undefined ? 'off (SF_ENV_FILE is empty)' : `${envFile} (${existsSync(envFile) ? 'read' : 'absent'})`);
  row('state', state);
  const port = await mcpPort().catch((error: unknown) => {
    if (error instanceof FactoryError && error.code === 'mcp_port_unknown') {
      return undefined;
    }
    throw error;
  });
  row('mcp', port === undefined ? 'any free port (SF_PORT=0): sf mcp-url shows the URL while sf serve runs' : `${mcpUrl(port)} (planning tools, loopback only; the URL with the token: sf mcp-url)`);
  const token = dashboardOn() ? await readToken(state) : undefined;
  row('dashboard', !dashboardOn() ? 'off (SF_DASHBOARD=off)' : token === undefined ? 'no token yet (starts with sf serve)' : dashboardUrl(parsePort('SF_DASHBOARD_PORT', DEFAULT_DASHBOARD_PORT), token).href);
  row('model', process.env.SF_MODEL || 'Claude Code default');
  let gate: ReturnType<typeof gateConfig> | undefined;
  try {
    gate = gateConfig();
  } catch (error) {
    row('gate', `invalid: ${(error as Error).message}`);
  }
  if (gate?.on === true) {
    row('gate', await gateInfoRow(gate.codexPath));
  } else if (gate !== undefined) {
    row('gate', `off (${gate.reason})`);
  }
  // The gate level, whatever the gate's state.
  try {
    row('gate level', gateLevelSetting());
  } catch (error) {
    row('gate level', `invalid: ${(error as Error).message}`);
  }
  const notify = notifyConfig();
  row('notify', `ntfy ${notify.ntfyUrl === undefined ? 'off' : 'on'}, desktop ${notify.desktop ? 'on' : 'off'}, iterations ${notify.iterations ? 'on' : 'off'}`);
  // Whether the tokens are set, never their values; SF_GITLAB_URL as checked by forgeSettings (no
  // credentials, query or fragment), or its refusal, which never shows them either.
  const isSet = (name: string): string => (process.env[name] ? 'set' : 'not set');
  try {
    const { gitlabUrl } = forgeSettings();
    row('git hosts', `SF_GITHUB_TOKEN ${isSet('SF_GITHUB_TOKEN')}, SF_GITLAB_TOKEN ${isSet('SF_GITLAB_TOKEN')}${gitlabUrl !== undefined ? `, SF_GITLAB_URL ${gitlabUrl}` : ''}`);
  } catch (error) {
    row('git hosts', `invalid: ${(error as Error).message}`);
  }

  // sf serve answers on its socket; the tunnel on its health port.
  try {
    await callSocket(state, { command: socketName(COMMANDS.ping), args: [] });
    row('serve', `running (${socketPath(state)})`);
  } catch { // no socket or no answer: sf serve is not running
    row('serve', 'not running (npm run serve)');
  }
  const health = tunnelHealthAddress();
  try {
    const reply = await fetch(`http://${health}/readyz`, { signal: AbortSignal.timeout(1500) });
    row('tunnel', `${reply.ok ? 'ready' : `answers ${reply.status}`} (http://${health}/readyz)`);
  } catch { // refused or timed out: the tunnel is not running
    row('tunnel', 'not running (npm run tunnel)');
  }

  const registry = await loadRegistry();
  const names = Object.keys(registry.workspaces).sort();
  row('workspaces', names.length === 0 ? 'none (sf workspace add <name> --read <path>)' : '');
  for (const name of names) {
    const entry = registry.workspaces[name]!;
    lines.push(`  ${name}: ${entry.read_checkout} (hand-over: ${handoffLabel(entry)})`);
  }
  console.log(lines.join('\n'));

  const jobs = new JobStore(state);
  const all = await jobs.list();
  console.log(`\njobs${all.length === 0 ? ': none' : ''}`);
  if (all.length > 0) {
    console.log(table(await statusRows(jobs, all, new Date())));
  }
}

// The Claude CLI the factory runs (for the logins check): SF_CLAUDE, else the Agent SDK's own
// binary for this platform, else claude on PATH.
function claudeExecutable(config: Config): string {
  if (config.claudePath !== undefined) {
    return config.claudePath;
  }
  try {
    return createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
  } catch { // no SDK binary for this platform: claude on PATH
    return 'claude';
  }
}

// What sf serve and sf health each read differently; each adds its own orphan scans (sandboxes).
type HealthSources = Pick<HealthDeps, 'mcp' | 'queue' | 'digests'>;

// The checks' dependencies, the same for sf serve and sf health but for sources.
function healthDeps(config: Config, sources: HealthSources): Omit<HealthDeps, 'sandboxes'> {
  const jobs = new JobStore(config.stateDir);
  return {
    ...sources,
    now: () => new Date(),
    probe: (port, token) => probeMcp(port, token),
    tunnelProfile: tunnelProfile(),
    tunnelAddress: tunnelHealthAddress(),
    fetch: fetchText,
    packageRoot: PACKAGE_ROOT,
    tunnelScript: tunnelScript(),
    jobs: {
      jobs, testTimeoutMs: config.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
      runnerAlive: async (job) => (await liveOwner(lockPath(jobs.dir(job.workspace, job.ticket)))) !== undefined,
    },
    remote: () => {
      const origins = dashboardOn() ? dashboardRemoteOrigins() : [];
      return { origins, port: origins.length > 0 ? parsePort('SF_DASHBOARD_REMOTE_PORT', DEFAULT_DASHBOARD_REMOTE_PORT) : DEFAULT_DASHBOARD_REMOTE_PORT };
    },
    answers: httpAnswers,
    run: runCheckCommand,
    logins: {
      claudePath: claudeExecutable(config),
      // The Codex CLI only when the gate runs it.
      codexPath: config.gate.on ? config.gate.codexPath : undefined,
      forgeTargets: async () => forgeTargets(await loadRegistry(), originUrl, (origin) => chooseForge(origin, config.forge)),
      checkToken: (target) => checkForgeToken(target),
    },
    diskPaths: [config.stateDir, config.worktreeRoot],
    freeSpace,
    configDir: configDir(),
    classicProof: () => readClassicProof(config.stateDir),
  };
}

// The newest job's creation time (a start by hand counts as a start for the queue check).
function newestJob(all: Job[]): string | undefined {
  return all.map((job) => job.created_at).sort().at(-1);
}

// The run queue's plan approval of a queued ticket (sf serve, sf health): checkPlanApproval of its saved Task file, read through history; in a view (through its look's reads), its principle waivers' approval too, in every mode.
const queuePlanApproval = (history: TicketHistory): PlanApprovalCheck => principlesQueueApproval(history, (name) => resolveWorkspace(name), configDir);

// The run queue as sf health sees it: a read-only RunQueue of its own, the plan checks as stored, with the revision's holds and the plan approvals.
async function localQueueFacts(config: Config): Promise<QueueFacts> {
  const store = new QueueStore(config.stateDir, config.maxJobs);
  const jobs = new JobStore(config.stateDir);
  const refused = (): Promise<never> => Promise.reject(new FactoryError('read_only', 'sf health changes nothing.'));
  const setup = new Setup({ configDir: configDir(), jobs, exclusive: refused });
  const checks = new TaskChecks({ ...checkSettings(config, configDir()), resolve: (name) => resolveWorkspace(name) });
  const queue = new RunQueue(store, { start: refused, fetchBase: refused, limitReset: refused }, setup, jobs, {
    planCheck: readOnlyPlanCheck(config.stateDir, checks.store, (name) => resolveWorkspace(name).then(holdable), gateReader(configDir()), (workspace, ticket, reads) => planCheck(checks, undefined, workspace, ticket, gateReader(configDir()), reads)),
    planApproval: queuePlanApproval(new TicketHistory(config.stateDir)),
  });
  return { view: await queue.view(), lastStart: (await store.read()).last_start, newestJob: newestJob(await jobs.list()) };
}

// `sf health [--json]`: the checks computed here once, without asking sf serve; the orphan scan
// twice 10 s apart with the reaper between them. Returns the exit code: 0 all ok or off, 3 any
// recovering and none down, 1 any down. --notify: the watchdog (src/watchdog.ts), the MCP row only.
async function health(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { json: { type: 'boolean' }, notify: { type: 'boolean' }, force: { type: 'boolean' } } });
  if (positionals.length !== 0 || (values.force === true && values.notify !== true) || (values.notify === true && values.json === true)) {
    throw new UsageError('health takes no arguments (only --json, or --notify [--force]).');
  }
  const config = loadConfig();
  const watch = new OrphanWatch(() => factoryRoots(config));
  const deps: HealthDeps = {
    ...healthDeps(config, {
      mcp: async () => ({ port: await mcpPort().catch(() => undefined), token: await readMcpToken(config.stateDir).catch(() => undefined) }),
      queue: () => localQueueFacts(config),
      digests: new DigestStore(config.stateDir),
    }),
    // The reaper between the two scans, as sf serve before each check.
    sandboxes: async () => {
      await watch.scan();
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      return reapThenScan(watch, () => reapOrphanedSandboxes(factoryRoots(config)))();
    },
  };
  if (values.notify === true) {
    return watchdog({ stateDir: config.stateDir, force: values.force === true, check: async () => (await runChecks(deps, ['mcp']))[0]! });
  }
  const checks = await runChecks(deps);
  console.log(values.json === true ? JSON.stringify(checks, null, 2) : healthLines(checks).join('\n'));
  await warnCodexUpgrade(config.gate.on, { model: config.codexModel, effort: config.codexEffort }, (line) => console.error(line));
  return healthExitCode(checks);
}

function table(rows: StatusRow[]): string {
  const cells = [
    ['WORKSPACE', 'TICKET', 'STATE', 'ITER', 'BRANCH', 'SINCE', 'EST_USD', 'ELAPSED', 'ERROR'],
    ...rows.map(({ job, cost, elapsed, since }) => [job.workspace, job.ticket, job.state, String(job.iteration), job.branch, since, cost, elapsed, job.error?.code ?? '']),
  ];
  const widths = cells[0]!.map((_, column) => Math.max(...cells.map((row) => row[column]!.length)));
  return cells.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd()).join('\n');
}

// The dashboard's full URL for sf status (sf serve prints it with <token>), or undefined with
// the dashboard off, before the first sf serve, or when the token file or SF_DASHBOARD_PORT is unusable.
async function dashboardStatusUrl(): Promise<string | undefined> {
  if (!dashboardOn()) {
    return undefined;
  }
  try {
    const token = await readToken(stateDir());
    return token === undefined ? undefined : dashboardUrl(parsePort('SF_DASHBOARD_PORT', DEFAULT_DASHBOARD_PORT), token).href;
  } catch { // an unreadable token file or a bad SF_DASHBOARD_PORT: no URL to show
    return undefined;
  }
}

async function status(args: string[]): Promise<void> {
  const jobs = new JobStore(stateDir());
  // One clock reading for every row.
  const now = new Date();
  // The updating marker, its phase, and what to do when the update was interrupted.
  const update = await markerLines(stateDir());
  if (args.length === 0) {
    if (update.length > 0) {
      console.log(`${update.join('\n')}\n`);
    }
    const all = await jobs.list();
    console.log(all.length === 0 ? 'No jobs.' : table(await statusRows(jobs, all, now)));
    // The jobs whose Implementer went on by itself after a turn limit, one line each.
    // And the jobs parked on a usage limit, with the provider and the reset.
    const turnLimits = all.flatMap((job) => [turnLimitLine(job), limitLine(job)].flatMap((line) => (line === undefined ? [] : [`${job.workspace}/${job.ticket}: ${line}`])));
    if (turnLimits.length > 0) {
      console.log(`\n${turnLimits.join('\n')}`);
    }
    const dashboard = await dashboardStatusUrl();
    if (dashboard !== undefined) {
      console.log(`\ndashboard: ${dashboard}`);
    }
    return;
  }
  if (args.length !== 2) {
    throw new UsageError('status takes no arguments or <workspace> <ticket>.');
  }
  const [workspace, ticket] = checkJob(args, 'status');
  const job = await jobs.read(workspace, ticket);
  if (job === undefined) {
    throw new FactoryError('job_not_found', `There is no job for ${workspace}/${ticket}.`);
  }
  if (update.length > 0) {
    console.log(`${update.join('\n')}\n`);
  }
  console.log(table(await statusRows(jobs, [job], now)));
  if (job.error !== undefined) {
    console.log(`\n${job.error.code}: ${job.error.message}`);
  }
  const turnLimit = turnLimitLine(job);
  if (turnLimit !== undefined) {
    console.log(`\n${turnLimit}`);
  }
  // A job parked on a usage limit.
  const limit = limitLine(job);
  if (limit !== undefined) {
    console.log(`\n${limit}`);
  }
  // The job in the user's checkout, or why it is not.
  const handover = handoverLines(job, (await jobs.readMrText(workspace, ticket))?.split(/\r?\n/)[0]);
  if (handover.length > 0) {
    console.log(`\n${handover.join('\n')}`);
  }
  if (job.worktree !== null) {
    console.log(`\nworktree: ${job.worktree}`);
  }
  // The dashboard's full URL, as for all jobs; before the marked paths, which end the output.
  const dashboard = await dashboardStatusUrl();
  if (dashboard !== undefined) {
    console.log(`${job.worktree !== null ? '' : '\n'}dashboard: ${dashboard}`);
  }
  // The marked paths (sensitive, outside the Task's scope, deleted) of the last published iteration.
  if (job.iteration > 0) {
    try {
      const files = (await jobs.readMeta(workspace, ticket, job.iteration)).files ?? [];
      for (const line of fileSummaryLines(files)) {
        console.log(line);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
}

async function watch(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { once: { type: 'boolean' } } });
  if (positionals.length !== 2) {
    throw new UsageError('watch needs <workspace> <ticket>.');
  }
  const [workspace, ticket] = checkJob(positionals, 'watch');
  const jobs = new JobStore(stateDir());
  if ((await jobs.read(workspace, ticket)) === undefined) {
    throw new FactoryError('job_not_found', `There is no job for ${workspace}/${ticket}.`);
  }
  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  await watchEvents(jobs.eventsPath(workspace, ticket), values.once !== true, (line) => console.log(line), abort.signal);
}

// sf attach: the attachments module's rules on the files directly, without sf serve.
async function attach(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { remove: { type: 'string' } } });
  if (values.remove !== undefined ? positionals.length !== 2 : positionals.length < 3 || positionals.length > 4) {
    throw new UsageError('attach needs <workspace> <ticket> <file> [name], or <workspace> <ticket> --remove <name>.');
  }
  const [name, ticket] = checkJob(positionals, 'attach');
  // It changes the ticket's files in this process, past sf serve's gates.
  refuseWhileUpdating(stateDir());
  const workspace = await resolveWorkspace(name);
  const jobs = new JobStore(stateDir());
  if (values.remove !== undefined) {
    const removed = await removeAttachment(workspace, ticket, values.remove, jobs);
    console.log(`Removed ${TASK_DIR}/${ticket}/${removed.name}.`);
    return;
  }
  const path = positionals[2]!;
  let data: Buffer;
  const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    throw new FactoryError('file_unreadable', `${basename(path)} cannot be read (${error.code ?? 'error'}).`);
  });
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new FactoryError('file_unreadable', `${basename(path)} is not a regular file.`);
    }
    // Never read more than the limit allows: a larger file is refused unread.
    checkSize(stats.size);
    data = await handle.readFile();
  } finally {
    await handle.close();
  }
  const added = await addAttachment(workspace, ticket, data, jobs, positionals[3]);
  console.log(`Attached ${TASK_DIR}/${ticket}/${added.name} (${added.type}, ${added.bytes} bytes).`);
}

async function dashboardCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { open: { type: 'boolean' }, rotate: { type: 'boolean' } } });
  if (positionals.length !== 0) {
    throw new UsageError('dashboard takes no arguments (only --open and --rotate).');
  }
  if (!dashboardOn()) {
    throw new FactoryError('dashboard_off', 'The dashboard is off (SF_DASHBOARD=off).');
  }
  if (values.rotate === true) {
    // The running sf serve keeps its token in memory; the new one appears at the next start.
    await removeToken(stateDir());
    console.log('Dashboard token removed; the next sf serve start creates a new one and prints the new URL.');
    return;
  }
  const port = parsePort('SF_DASHBOARD_PORT', DEFAULT_DASHBOARD_PORT);
  const remoteOrigins = dashboardRemoteOrigins();
  const token = await readToken(stateDir());
  if (token === undefined) {
    throw new FactoryError('no_dashboard_token', 'There is no dashboard token: sf serve has not started with the dashboard on this state directory.');
  }
  const url = dashboardUrl(port, token).href;
  console.log(url);
  for (const remote of remoteDashboardUrls(remoteOrigins, token)) {
    console.log(`Through Tailscale: ${remote.href}`);
  }
  console.log('The token stays the same across sf serve starts; sf dashboard --rotate makes the next start pick a new one.');
  if (values.open === true) {
    // The URL is printed first so it can be opened by hand when the launcher fails.
    await openInBrowser(url);
  }
}

// `sf mcp-url`: the MCP URL with its token for an MCP client, the rotation, and the
// tunnel script's steps that need the token. The token is read from the state directory here and
// is never on a command line; every line but the URL itself and --header shows it as <token>.
const MCP_URL_OPTIONS = ['header', 'rotate', 'port', 'redact', 'probe', 'write-profile', 'check-profile'] as const;

async function mcpUrlCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: {
      header: { type: 'boolean' }, rotate: { type: 'boolean' }, port: { type: 'boolean' }, redact: { type: 'boolean' }, probe: { type: 'boolean' },
      'write-profile': { type: 'string' }, 'check-profile': { type: 'string' },
    },
  });
  const chosen = MCP_URL_OPTIONS.filter((option) => values[option] !== undefined);
  if (positionals.length !== 0 || chosen.length > 1) {
    throw new UsageError(`mcp-url takes no arguments and one option at most: ${MCP_URL_OPTIONS.map((option) => `--${option}`).join(', ')}.`);
  }
  const state = stateDir();
  if (values.port === true) {
    console.log(String(await mcpPort()));
    return;
  }
  if (values.rotate === true) {
    await replaceMcpToken(state);
    console.log('MCP token rotated: a running sf serve answers only the new one from its next request.');
    console.log('Restart the tunnel (restart sf serve, which restarts its own; with SF_TUNNEL=off, npm run tunnel again), and give other MCP clients the new URL from sf mcp-url.');
    return;
  }
  if (values.redact === true) {
    // The filter outlives the tunnel client it reads: a missing token file still hides any token after /mcp/.
    await redactStream(await readMcpToken(state).catch(() => undefined));
    return;
  }
  const token = await requireMcpToken(state);
  if (values.probe === true) {
    await probe(token);
    return;
  }
  const port = await mcpPort();
  const writeProfile = values['write-profile'];
  if (writeProfile !== undefined) {
    // The file a link points at, so the link stays.
    const target = await realpath(writeProfile);
    // The file 0600 and the profile directory 0700, whether or not the URL changes (R4).
    const narrowed = await keepProfilePrivate(target, dirname(resolve(writeProfile)), true);
    const { text, changed } = rewriteProfileUrl(await readFile(target, 'utf8'), mcpUrl(port, token));
    if (changed) {
      await writeFileAtomic(target, Buffer.from(text, 'utf8'), 0o600);
    }
    console.log([`profile MCP url ${changed ? 'set to' : 'is'} ${mcpUrl(port)}`, ...narrowed].join('; '));
    return;
  }
  const checkProfile = values['check-profile'];
  if (checkProfile !== undefined) {
    await keepProfilePrivate(await realpath(checkProfile), dirname(resolve(checkProfile)), false);
    if (!profileHasUrl(await readFile(checkProfile, 'utf8'), mcpUrl(port, token))) {
      throw new FactoryError('profile_mcp_url_mismatch', `profile MCP url is not the factory's URL (/mcp/${TOKEN_LABEL})`);
    }
    return;
  }
  if (values.header === true) {
    console.log(mcpBaseUrl(port));
    console.log(`Authorization: Bearer ${token}`);
    return;
  }
  console.log(mcpUrl(port, token));
}

// The port of the MCP endpoint: SF_PORT, or with SF_PORT=0 (any free port) the one the
// running sf serve bound, asked on its socket; mcp_port_unknown when none answers.
async function mcpPort(): Promise<number> {
  const configured = parsePort('SF_PORT', DEFAULT_PORT);
  if (configured !== 0) {
    return configured;
  }
  const response = await callSocket(stateDir(), { command: socketName(COMMANDS.mcpPort), args: [] }).catch(() => undefined);
  const bound = response?.ok === true ? (response.result as { port?: unknown }).port : undefined;
  if (typeof bound !== 'number' || !Number.isInteger(bound) || bound < 1 || bound > 65535) {
    throw new FactoryError(
      'mcp_port_unknown',
      'SF_PORT is 0 (any free port), so the MCP port is the one the running sf serve bound, and no sf serve answers on this state directory (mcp_port_unknown): start sf serve, or set SF_PORT.',
    );
  }
  return bound;
}

// sf mcp-url --probe: exit 0 when the factory answers the token, 1 when it refuses it (or answers
// something else), 2 when nothing answers (a port that is not known included).
async function probe(token: string): Promise<void> {
  let port: number;
  try {
    port = await mcpPort();
  } catch (error) {
    if (!(error instanceof FactoryError) || error.code !== 'mcp_port_unknown') {
      throw error;
    }
    console.error('factory not reachable: SF_PORT is 0 (any free port) and no sf serve answers on this state directory');
    process.exitCode = 2;
    return;
  }
  const outcome = await probeMcp(port, token);
  if (outcome.result === 'answers') {
    console.log(`factory answers at ${mcpUrl(port)}`);
  } else if (outcome.result === 'refused') {
    console.error(`the factory refused the token at ${mcpUrl(port)}`);
    process.exitCode = 1;
  } else if (outcome.result === 'unreachable') {
    console.error(`factory not reachable at ${mcpUrl(port)}`);
    process.exitCode = 2;
  } else {
    console.error(`the factory at ${mcpUrl(port)} answered HTTP ${outcome.status} without an MCP result`);
    process.exitCode = 1;
  }
}

// sf mcp-url --redact: stdin to stdout, the token shown as <token>. Ignores SIGINT and SIGTERM
// and ends at the end of its input, so the tunnel client's last lines come through. Bytes pass
// as latin1 unchanged; the end of a chunk that may begin a token waits for the next one.
async function redactStream(token: string | undefined): Promise<void> {
  process.on('SIGINT', () => undefined);
  process.on('SIGTERM', () => undefined);
  // A reader that went away ends the filter.
  process.stdout.on('error', () => process.exit(0));
  const hold = `/mcp/`.length + 64;
  const write = async (text: string): Promise<void> => {
    if (text !== '' && !process.stdout.write(Buffer.from(text, 'latin1'))) {
      await new Promise((resolve) => process.stdout.once('drain', resolve));
    }
  };
  process.stdin.setEncoding('latin1');
  let pending = '';
  for await (const chunk of process.stdin as AsyncIterable<string>) {
    pending = redactMcpToken(pending + chunk, token);
    const keep = Math.max(pending.lastIndexOf('\n') + 1, pending.length - hold);
    await write(pending.slice(0, keep));
    pending = pending.slice(keep);
  }
  await write(redactMcpToken(pending, token));
}

// sf guard: the guard's check of a workspace's commits, branch name, MR text or worktree,
// run here; every hit printed with its matched text (a secret's never). Exit 1 on hits. Also
// sf guard install-hook <workspace>: the pre-push hook.
async function guard(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: { remote: { type: 'string' }, branch: { type: 'string' }, mr: { type: 'string' }, worktree: { type: 'string' }, history: { type: 'boolean' } },
  });
  if (positionals.length === 2 && positionals[0] === 'install-hook') {
    if (Object.keys(values).length > 0) {
      throw new UsageError('guard install-hook takes only <workspace>.');
    }
    const name = positionals[1]!;
    checkName(name);
    const workspace = await resolveWorkspace(name);
    const written = await installHook(workspace.workCheckout, workspace.name, INSTALLED_SF);
    console.log(`${written.replaced ? 'Rewrote' : 'Wrote'} ${written.path}.`);
    return;
  }
  if (positionals.length < 1 || positionals.length > 2) {
    throw new UsageError('guard needs <workspace> [<rev> | <a>..<b>], or install-hook <workspace>.');
  }
  const [name, rev] = positionals as [string, string | undefined];
  checkName(name);
  const ticketOf = (option: 'mr' | 'worktree'): string | undefined => {
    const ticket = values[option];
    if (ticket !== undefined && !TICKET_PATTERN.test(ticket)) {
      throw new UsageError(`--${option} must be a ticket: ${TICKET_DESCRIPTION}.`);
    }
    return ticket;
  };
  const mrTicket = ticketOf('mr');
  const worktreeTicket = ticketOf('worktree');
  const range = rev !== undefined && rev.includes('..');
  if (range && values.history === true) {
    throw new UsageError('guard: --history takes a revision, not a range.');
  }
  if (range && values.remote !== undefined) {
    throw new UsageError('guard: --remote takes a revision, not a range.');
  }
  const workspace = await resolveWorkspace(name);
  const guarded = workspace.guard === true;
  if (!guarded) {
    console.error(`sf guard: workspace "${name}" is not guarded ("guard": true in workspaces.json); only secrets are checked.`);
  }
  const { terms, warnings } = await checkTerms({ workspace, guarded, configDir: configDir(), stateDir: stateDir(), envFile: envFilePath() });
  for (const warning of warnings) {
    console.error(`sf guard: warning: ${warning}`);
  }
  const checkout = workspace.workCheckout;
  const spec: CommitSpec = range
    ? { range: rev! }
    : values.history === true ? { rev: rev ?? 'HEAD', history: true } : { rev: rev ?? 'HEAD', remote: values.remote ?? 'origin', history: false };
  const commits = await commitsToCheck(checkout, spec);
  const hits: GuardHit[] = await scanCommits(checkout, commits, terms);
  const jobs = new JobStore(stateDir());
  const jobOf = async (ticket: string): Promise<Job> => {
    const job = await jobs.read(name, ticket);
    if (job === undefined) {
      throw new FactoryError('job_not_found', `No job ${name}/${ticket}.`);
    }
    return job;
  };
  let branch = values.branch;
  if (mrTicket !== undefined) {
    const job = await jobOf(mrTicket);
    const text = await jobs.readMrText(name, mrTicket);
    if (text === undefined) {
      throw new FactoryError('mr_text_missing', `The job ${name}/${mrTicket} has no MR text.`);
    }
    hits.push(...scanMrText(text, terms));
    branch ??= job.branch;
  }
  if (branch !== undefined) {
    hits.push(...scanBranch(branch, terms));
  }
  if (worktreeTicket !== undefined) {
    const job = await jobOf(worktreeTicket);
    if (job.worktree === null || job.base_commit === null || !existsSync(job.worktree)) {
      throw new FactoryError('worktree_missing', `The job ${name}/${worktreeTicket} has no worktree to check.`);
    }
    hits.push(...(await scanChange(job.worktree, job.base_commit, await worktreeTree(job.worktree, job.base_commit), terms)));
  }
  for (const hit of hits) {
    console.log(hitReport(hit, terms));
  }
  if (hits.length > 0) {
    console.log(`${hits.length} hits in ${commits.length} commits.`);
    process.exitCode = 1;
    return;
  }
  console.log(`No hits in ${commits.length} commits.`);
}

// Whether an sf serve answers on the state directory's socket.
async function serveAnswers(): Promise<boolean> {
  try {
    return (await callSocket(stateDir(), { command: socketName(COMMANDS.ping), args: [] })).ok;
  } catch { // no socket or no answer: no sf serve answers
    return false;
  }
}

// The pid the answering sf serve reports in its ping; none when nothing answers, it
// refuses, or it names no pid (the ping of an sf serve built without the pid field).
async function servePid(): Promise<number | undefined> {
  try {
    const response = await callSocket(stateDir(), { command: socketName(COMMANDS.ping), args: [] });
    const pid = response.ok ? (response.result as { pid?: unknown } | null)?.pid : undefined;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch { // no socket or no answer: no pid to report
    return undefined;
  }
}

// The Task checks and hand-overs running inside the answering sf serve, one line each, in the
// texts of sf update's drain (sf service install refuses a restart while any runs).
async function serveBusy(): Promise<string[]> {
  const response = await callSocket(stateDir(), { command: 'serve-busy', args: [] });
  if (!response.ok) {
    throw new FactoryError(response.error.code, response.error.message);
  }
  const result = (response.result ?? {}) as { checks?: Array<{ workspace: string; ticket: string }>; handovers?: Array<{ workspace: string; ticket: string; step: string }> };
  return [
    ...(result.checks ?? []).map((check) => `the Task check of ${check.workspace}/${check.ticket}`),
    ...(result.handovers ?? []).map((handover) => `the ${handover.step} of ${handover.workspace}/${handover.ticket}`),
  ];
}

// The environment of the shell that ran sf, without what auth.env added, for sf service.
function shellEnv(fromEnvFile: readonly string[]): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !fromEnvFile.includes(name)));
}

// sf service install|uninstall|status.
async function service(args: string[], fromEnvFile: readonly string[]): Promise<void> {
  const [command] = args;
  if (args.length !== 1 || (command !== 'install' && command !== 'uninstall' && command !== 'status')) {
    throw new UsageError('service needs install, uninstall or status.');
  }
  // SF_SERVICE_MEMORY_MAX for install's memory drop-in, from the shell or else auth.env (loadEnvFile
  // sets only what the shell did not); an invalid value refuses before anything is written.
  const memoryMax = command === 'install' ? serviceMemoryMax(process.env) : undefined;
  await serviceCommand(command, { env: shellEnv(fromEnvFile), fromEnvFile, serveAnswers, servePid, serveBusy, memoryMax });
}

// This package's root (factory/): dist/src/cli-main.js is two levels below it.
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

// sf update (src/update-command.ts): the install is the Git top level of this package's root. It loads
// the environment file itself, as sf update --auto tells the user of one that cannot be read.
async function update(args: string[]): Promise<void> {
  await updateCommand(args, { loadEnv: () => shellEnv(loadEnvFile()), serveAnswers, servePid, packageRoot: PACKAGE_ROOT });
}

// The environment file as every command reads it, for sf guard: a file that cannot be read
// or parsed is the guard's fail-closed guard_failed, naming the file only (parseEnvFile's message
// gives the line's number, not the file).
function guardEnvFile(): string[] {
  try {
    return loadEnvFile();
  } catch { // unreadable or malformed: guard_failed naming the file, which parseEnvFile's message does not
    throw new FactoryError('guard_failed', `${basename(envFilePath() ?? 'auth.env')} could not be read for the secret check.`);
  }
}

async function main(argv: string[]): Promise<void> {
  applyNetDefaults(); // before any connection: a longer connect attempt (src/net-defaults.ts)
  const [command, ...rest] = argv;
  // The planning copy's hooks never fail the planner's session: an environment file that cannot be
  // read or parsed is one stderr line (naming the file only) and exit 0.
  if (command === 'planner' && isPlannerHook(rest)) {
    await plannerHookCommand(rest, () => {
      try {
        loadEnvFile();
      } catch { // unreadable or malformed: named by the file, which parseEnvFile's message does not name
        throw new Error(`${basename(envFilePath() ?? 'auth.env')} could not be read.`);
      }
      return { env: process.env, configDir: configDir() };
    });
    return;
  }
  if (command === 'workflow') {
    if (rest[0] === 'engine') {
      // sf workflow engine reads and writes the state directory and talks to sf serve: SF_* settings first.
      loadEnvFile();
    }
    // Loaded here: the YAML parser stays out of every other command's start.
    process.exitCode = await (await import('./workflow-cli.js')).workflowCommand(rest);
    return;
  }
  if (command === 'update') {
    await update(rest);
    return;
  }
  // SF_* settings from the environment file (auth.env), for every command below alike; sf guard's own
  // failure never quotes the file's line.
  const fromEnvFile = command === 'guard' ? guardEnvFile() : loadEnvFile();
  if (command === 'service') {
    await service(rest, fromEnvFile);
    return;
  }
  if (command === 'planner') {
    await plannerCommand(rest, { env: process.env, stateDir: stateDir(), configDir: configDir(), mcpPort, print: (line) => console.log(line) });
    return;
  }
  // The commands of the table (src/commands.ts), sent to sf serve.
  const job = cliCommand(argv);
  if (job !== undefined) {
    await viaServer(job.command, job.args);
    return;
  }
  if (command === 'attach') {
    await attach(rest);
    return;
  }
  if (command === 'check-task') {
    await checkTask(rest);
    return;
  }
  if (command === 'rules') {
    await rules(rest);
    return;
  }
  if (command === 'notify-test') {
    await notifyTest(rest);
    return;
  }
  if (command === 'digest') {
    await digest(rest);
    return;
  }
  if (command === 'explain') {
    await explain(rest);
    return;
  }
  if (command === 'info') {
    await info(rest);
    return;
  }
  if (command === 'health') {
    // A request's keep-alive or a check's timer must not hold the exit.
    process.exit(await health(rest));
  }
  if (command === 'metrics') {
    await metrics(rest);
    return;
  }
  if (command === 'budget') {
    await budgetCommand(rest);
    return;
  }
  if (command === 'guard') {
    await guard(rest);
    return;
  }
  if (command === 'smoke') {
    // Its children are stopped and its directory gone; nothing is left to wait for.
    process.exit(await smoke(rest));
  }
  if (command === 'status') {
    await status(rest);
    return;
  }
  if (command === 'wait') {
    return void (process.exitCode = await (await import('./wait-command.js')).waitCommand(rest));
  }
  if (command === 'watch') {
    await watch(rest);
    return;
  }
  if (command === 'dashboard') {
    await dashboardCommand(rest);
    return;
  }
  if (command === 'mcp-url') {
    await mcpUrlCommand(rest);
    return;
  }
  if (command === 'run') {
    await run(rest);
    // Nothing is left to wait for; an idle HTTP keep-alive of a notification must not hold the exit.
    process.exit(0);
  }
  if (command === 'serve' && rest.length === 0) {
    await serve({ fromEnvFile });
    return;
  }
  if (command === 'up') {
    await up(rest);
    return;
  }
  if (command === 'workspace') {
    await workspace(rest);
    return;
  }
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    console.log(USAGE);
    process.exit(command === undefined ? 2 : 0);
  }
  throw new UsageError(command === 'serve' ? 'serve takes no arguments.' : `unknown command "${command}".`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  // parseArgs reports unknown or malformed options with ERR_PARSE_ARGS_* codes.
  const code = (error as NodeJS.ErrnoException).code ?? '';
  if (error instanceof UsageError || code.startsWith('ERR_PARSE_ARGS')) {
    console.error(`sf: ${(error as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (error instanceof FactoryError || (error instanceof Error && 'code' in error)) {
    console.error(`sf: ${error.message}`);
  } else {
    console.error(error);
  }
  process.exit(1);
});
