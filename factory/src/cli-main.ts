// Implement the sf CLI. Socket commands share their argument rules with sf serve in commands.ts.
import { basename, dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { open, readFile, realpath } from 'node:fs/promises';
import { addAttachment, checkSize, removeAttachment } from './attachments.js';
import { openInBrowser } from './browser.js';
import { type Config, DEFAULT_TEST_TIMEOUT_MS, gateConfig, gateLevelSetting, handoffSetting, healthSetting, keepAwakeSetting, loadConfig, planningDir, rulesMaxBytes, serviceMemoryMax, stateDir, tunnelSetting } from './config.js';
import { DigestStore, Digests } from './digest-run.js';
import { serveTimers } from './serve-timers.js';
import {
  checkDashboardPorts, DEFAULT_DASHBOARD_PORT, DEFAULT_DASHBOARD_REMOTE_PORT, dashboardRemoteLogins, dashboardRemoteOrigins, dashboardUrl, readToken, remoteDashboardUrls, removeToken,
  type RunningDashboard, startDashboard,
} from './dashboard.js';
import { EnvFileError, envFilePaths, loadEnvFile } from './env-file.js';
import { FactoryError } from './errors.js';
import { currentExplanation, Explainer, explanationLines } from './explain.js';
import { issueImporter } from './planning-source.js';
import { Execution, type ExecutionOptions, MERGED_EVERY_MS, MERGED_FIRST_MS, type Retired, type StateListener } from './execution.js';
import { heldJudgement } from './execution/screenshot-judgement.js';
import type { VisualStepOptions } from './execution/workflow-visual.js';
import { startFindingsRefresh } from './findings-checklist.js';
import { checkForgeToken, chooseForge, forgeSettings } from './forge.js';
import { findBwrap, gateInfoRow, warnCodexUpgrade } from './gate.js';
import { PlanRevisions, prepareRevision } from './plan-revision.js';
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
import { type CheckRecord, checkerWords, CheckStore, checkLines, checkSettings, codexSettings, commitCheck, drainCheckAttempts, gateReader, manualCheckSettings, recordVerdict, refuseDraft, runTaskCheck, TaskChecks } from './task-check.js';
import { rulesBudget } from './task-check-settings.js';
import { workflowFileLines } from './task-check-flow.js';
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
import { INSTALLED_SF, serveBusyLines, serviceCommand } from './service.js';
import { isPlannerHook, plannerCommand, plannerHookCommand } from './planning-copy.js';
import { plannerSession, startPlanner, stopPlanner } from './planner-session.js';
import { prototypesRoot } from './prototypes.js';
import { watchdog } from './watchdog.js';
import { Watcher } from './watcher.js';
import { checkStateVersion } from './state-version.js';
import { answerLines, checkArgs, checkJob, checkName, cliCommand, type Command, COMMANDS, socketName, UsageError } from './commands.js';
import { DEFAULT_PORT, parsePort, USAGE } from './cli-usage.js';
import { socketHandler } from './ipc-handlers.js';
import { endRequestWaits } from './coordinator.js';
import {
  MARKER_POLL_MS, markerAtServeStart, markerLines, MarkerWatch, readSkippedChecks, recordSkippedCheck, refuseWhileUpdating, removeSkippedChecks, updateMarked,
} from './update.js';

const dashboardOn = (): boolean => process.env.SF_DASHBOARD !== 'off';

async function serve(options: { tunnel?: 'off'; fromEnvFile?: readonly string[] } = {}): Promise<{ dashboard: URL | undefined }> {
  const port = parsePort('SF_PORT', DEFAULT_PORT);
  const dashboardPort = parsePort('SF_DASHBOARD_PORT', DEFAULT_DASHBOARD_PORT);
  const remoteOrigins = dashboardOn() ? dashboardRemoteOrigins() : [];
  // Check the remote listener settings before starting either listener.
  const remoteLogins = dashboardRemoteLogins(remoteOrigins);
  const remotePort = remoteOrigins.length > 0 ? parsePort('SF_DASHBOARD_REMOTE_PORT', DEFAULT_DASHBOARD_REMOTE_PORT) : DEFAULT_DASHBOARD_REMOTE_PORT;
  if (remoteOrigins.length > 0) {
    checkDashboardPorts(dashboardPort, remotePort);
  }
  const config = loadConfig();
  const healthOn = healthSetting();
  const keepAwakeOn = keepAwakeSetting();
  const tunnelOn = tunnelSetting() === 'auto' && options.tunnel !== 'off';
  await limitProcesses(); // Set the limit before spawning programs so they inherit it.
  const handbook = await prepareStateDir(config.stateDir).then(() => rolesWarning(config.stateDir)).then((line) => void (line === undefined || console.error(line))).then(() => loadHandbook(undefined, []));
  await plannerMethod(configDir()); // Check the planner method before recovery can start jobs.
  // Fail on an invalid registry before serving requests or starting jobs.
  const registry = await loadRegistry();
  registryWarnings(registry).forEach((line) => console.error(line));
  // An unsafe Task check directory blocks checks. Warn here so the service can still start.
  await prepareTaskChecksDir().catch((error: unknown) => console.error(`warning: ${error instanceof Error ? error.message : String(error)}`));
  const queueStore = new QueueStore(config.stateDir, config.maxJobs);
  await queueStore.read();
  const jobs = new JobStore(config.stateDir);
  // Hold notifications for technical stops while an automatic retry is planned or running.
  const { notify, settled: notified } = retriedNotifier(stateNotifier(notifyConfig(), jobs, workspaceNotifyMode), jobs, config);
  let dashboard: RunningDashboard | undefined;
  let scheduling = false;
  const reschedule = (job: Job, from: JobState | null): void => {
    if (scheduling && passWanted(job, from)) {
      void runQueue.schedule();
      void revisions.wake();
    }
  };
  let autoChecks: AutoChecks | undefined;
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
  // Archive an active Task file together with its job through Setup.
  const archiveTicket = async (workspace: string, ticket: string, landingId?: string): Promise<Retired | undefined> => (await setup.archiveTicket(workspace, ticket, landingId)).retired;
  const execution = new Execution(config, (name) => resolveWorkspace(name), onStateChange, handbook.text, { ...executionOptions(config, tests), archiveTicket });
  const history = new TicketHistory(config.stateDir);
  const importer = issueImporter({ configDir: configDir(), claudePath: config.claudePath, model: config.reviewModel });
  // Share the Execution lock so a job cannot start while Setup archives or deletes its Task.
  const setup = new Setup({ configDir: configDir(), jobs, exclusive: (work) => execution.exclusive(work), history, handoffDefault: config.handoff, importer, withTicket: (w, t, work) => runQueue.withTicket(w, t, work) });
  const digests = new Digests({
    stateDir: config.stateDir, configDir: configDir(), claudePath: config.claudePath,
    notify: (notification) => sendNotification(notification, notifyConfig()),
  });
  const timers = serveTimers({ stateDir: config.stateDir, configDir: configDir(), digests, exclusive: (work) => execution.exclusive(work), onChange: () => dashboard?.refreshSetup(),
    claudePath: config.claudePath, model: config.reviewModel });
  const explainer = new Explainer({ jobs, configDir: configDir(), claudePath: config.claudePath, onWritten: (workspace, ticket) => dashboard?.refreshJob(workspace, ticket) });
  const watcher = new Watcher({ jobs, stateDir: config.stateDir, configDir: configDir(), claudePath: config.claudePath, onWritten: (workspace, ticket) => dashboard?.refreshJob(workspace, ticket) });
  const runQueue = new RunQueue(queueStore, execution, setup, jobs, {
    onChange: () => dashboard?.refreshSetup(),
    notify: (notification) => sendNotification(notification, notifyConfig()),
    planCheck: (workspace, ticket, entry, reads) => revisions.planCheck(workspace, ticket, entry, reads),
    planApproval: queuePlanApproval(history),
    onQueueChanged: () => void revisions.wake(),
    onAdded: (workspace, ticket) => void autoChecks?.triggerIfUnchecked(workspace, ticket),
    onUnchecked: (workspace, ticket) => void autoChecks?.triggerIfUnchecked(workspace, ticket),
    updating: () => updateMarked(config.stateDir),
    history,
    resourceCheck: createQueueResourceCheck({ stateDir: config.stateDir, maxLoad: config.queueMaxLoad, minMemoryGb: config.queueMinMemoryGb, minDiskGb: config.queueMinDiskGb }),
  });
  // Recheck the gate and the checked Task version under the queue's locks before auto-queueing.
  const queueByItself = (workspace: string, ticket: string, record: CheckRecord): void => {
    void runQueue.addByItself(workspace, ticket, record.sha256, gateReader(configDir())).catch((error: unknown) => console.error(error));
  };
  const checks: TaskChecks = new TaskChecks({
    ...checkSettings(config, configDir()), resolve: (name) => resolveWorkspace(name),
    onSettled: (workspace, ticket, settled) => {
      dashboard?.refreshSetup([workspace, ticket]);
      // Another check in this workspace may still need the shared Git config lock.
      if (!checks.runningIn(workspace)) {
        void execution.afterTaskCheck(workspace, ticket);
      }
      if (!settled.auto && settled.record !== undefined && recordVerdict(settled.record) === 'ready') {
        queueByItself(workspace, ticket, settled.record);
      }
      void runQueue.schedule();
      void revisions.wake();
    },
  });
  const revisions = new PlanRevisions({
    stateDir: config.stateDir, enabled: config.taskCheckAuto, gate: gateReader(configDir()), resolve: (name) => resolveWorkspace(name), entries: async () => (await queueStore.read()).entries,
    queue: runQueue, checks, auto: () => autoChecks, jobs, history, questions: coordinatorQuestions(config.stateDir), codex: { ...codexSettings(config), sensitivePaths: config.sensitivePaths },
    sandboxMissing: () => (config.sandbox === undefined ? 'SF_SANDBOX is off.' : findBwrap() === undefined ? 'there is no bwrap on PATH.' : undefined),
    revise: (target, settings, signal) => runRevision({
      ...target, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot, configDir: configDir(), sandbox: config.sandbox !== undefined, signal, prepare: () => prepareRevision(target),
    }, settings),
    updating: () => updateMarked(config.stateDir),
    onChange: () => {
      dashboard?.refreshSetup();
      dashboard?.coordinatorChanged();
    },
    onAnswered: () => void runQueue.schedule(),
  });
  if (config.taskCheckAuto) {
    autoChecks = new AutoChecks({
      checks, jobs, resolve: (name) => resolveWorkspace(name), parallel: config.taskCheckParallel,
      queued: async () => (await queueStore.read()).entries.map((entry) => ({ ...entry, force: entry.force === true })),
      ...(tests.taskCheckDelayMs !== undefined ? { delayMs: tests.taskCheckDelayMs } : {}),
      workspaces: async () => Object.entries((await loadRegistry()).workspaces).map(([name, entry]) => ({ name, workCheckout: entry.read_checkout })),
      onCheckEnded: (record) => {
        dashboard?.refreshSetup();
        void notifyTaskCheck(record, notifyConfig(), workspaceNotifyMode);
      },
      onReady: queueByItself,
      // The pending start held the plan. Without its check no result brings the next look.
      onDropped: () => {
        dashboard?.refreshSetup();
        void runQueue.schedule();
        void revisions.wake();
      },
      // The note of a revision awaits a check, full unless it allows a follow-up. Suppress managed not-ready notices.
      fullDue: revisions.boundaryPending, followUpAllowed: revisions.followUpAllowed, unanswered: revisions.unanswered, managed: (workspace, ticket) => revisions.managed(workspace, ticket),
      startGate: (workspace, ticket, start) => revisions.startGate(workspace, ticket, start),
      onTaskChanged: () => void revisions.wake(), gate: gateReader(configDir()),
      // Save skipped checks so catch-up can schedule them when the update ends.
      update: { updating: () => updateMarked(config.stateDir), skipped: (workspace, ticket) => recordSkippedCheck(config.stateDir, { workspace, ticket }) },
    });
  }
  // With SF_PORT=0, IPC reports the actual MCP port once it is bound.
  let boundMcpPort: number | undefined;
  // Claim the socket before recovery so two servers cannot recover the same state.
  const socket = await listenSocket(config.stateDir, socketHandler({
    execution, queue: runQueue, checks, revisions, digests, worklog: timers.worklog, setup, mcpPort: () => boundMcpPort, toInstall: async () => landing?.updates.waiting(),
    stateDir: config.stateDir, testHooks: tests, onQueueChange: () => dashboard?.refreshSetup(), onCoordinatorChange: () => dashboard?.coordinatorChanged(),
    onPlannerChanged: (workspace, ticket) => dashboard?.refreshSetup([workspace, ticket]),
  }));
  let server;
  let atStart: Awaited<ReturnType<typeof markerAtServeStart>>;
  try {
    // Refuse newer job state before recovery reads or changes it.
    await checkStateVersion(config.stateDir);
    const narrowed = await ensureMcpToken(config.stateDir);
    if (narrowed !== undefined) {
      console.error(`warning: ${narrowed}`);
    }
    // Read the update marker without clearing it so a failed start leaves it for the next start.
    atStart = await markerAtServeStart(config.stateDir);
    // Update catch-up starts any runners held here.
    await execution.recover({ startRunners: !atStart.gated && atStart.finish === undefined });
    server = await startServer(port, config.stateDir, handbook, await packageVersion(), execution, checks, history, runQueue, autoChecks, configDir());
    boundMcpPort = server.port;
  } catch (error) {
    await socket.close();
    throw error;
  }
  const tunnel = tunnelOn && existsSync(tunnelProfile()) ? new TunnelChild({
    script: tunnelScript(), stateDir: config.stateDir, address: tunnelHealthAddress(), token: () => readMcpToken(config.stateDir),
  }) : undefined;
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
  const preview = servePreview({ jobs, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot, configDir: configDir(), sandboxOn: config.sandbox !== undefined, onChange: (w, t) => dashboard?.refreshJob(w, t) });
  try {
    // Start watchers before opening the dashboard so they catch its first Task edit.
    await autoChecks?.start();
    if (dashboardOn()) {
      const sessionDeps = { env: process.env, stateDir: config.stateDir, configDir: configDir() };
      let prototypes: string | undefined;
      try {
        prototypes = prototypesRoot(planningDir());
      } catch (error) {
        console.error(`warning: ${error instanceof Error ? error.message : String(error)} The dashboard shows no prototypes.`);
      }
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
    await Promise.all([server.close(), socket.close(), preview.close(), autoChecks?.close()]);
    throw error;
  }
  preview.start();
  // Keep the dashboard token out of the service journal. sf dashboard prints the full URL.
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
  // Runners write their state to disk. Follow their changes so they can free queue slots
  // and unblock hand-over without a request to this server.
  // A checkpoint write alone can change the confirmation panel without changing the job state.
  const followed = followJobs(jobs, (job, from) => {
    autoChecks?.jobChanged(job);
    explainer.jobChanged(job);
    watcher.jobChanged(job, from);
    dashboard?.onStateChange(job, from);
    execution.afterJobChange(job, from).catch((error: unknown) => console.error(error));
    reschedule(job, from);
    landingPass(job);
  }, undefined, { onPreparationEvent: () => dashboard?.refreshJobs(), onCheckpoint: (w, t) => dashboard?.refreshJob(w, t) });
  execution.handOverLocked().catch((error: unknown) => console.error(error));
  // Restore saved checks before the queue can schedule tickets.
  await autoChecks?.recover().catch((error: unknown) => console.error(error));
  scheduling = true;
  void runQueue.schedule();
  void revisions.wake();
  // Let the updater reload SF_SERVICE_MEMORY_MAX from disk if the shell did not set it.
  const updaterEnv = shellEnv((options.fromEnvFile ?? []).filter((name) => name === 'SF_SERVICE_MEMORY_MAX'));
  landing = startAutoLand(execution, { stateDir: config.stateDir, queueStore, runQueue, setup, checks, revisions, digests, worklog: timers.worklog, packageRoot: PACKAGE_ROOT, updaterEnv, cli: fileURLToPath(new URL('./cli.js', import.meta.url)) });
  timers.start();
  // After the update marker clears, resume the work the update held back.
  const catchUp = async (): Promise<void> => {
    void revisions.wake();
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
  if (atStart.finish !== undefined) {
    markerWatch.finish(atStart.finish).catch((error: unknown) => console.error(error)).finally(() => markerWatch.start());
  } else {
    markerWatch.start();
  }
  explainer.start().catch((error: unknown) => console.error(error));
  watcher.start().catch((error: unknown) => console.error(error));
  const archiveMerged = (): void => void execution.archiveMergedJobs().then((done) => done.forEach((job) => dashboard?.onStateChange(job, job.state)), (error: unknown) => console.error(error));
  const findingsRefresh = startFindingsRefresh(config);
  const keepAwake = keepAwakeOn ? new KeepAwake({ intervalMs: KEEP_AWAKE_EVERY_MS, jobs: () => jobs.list(), command: KEEP_AWAKE_COMMAND }) : undefined;
  keepAwake?.start();
  // Start the tunnel after MCP is listening so the tunnel's startup check can reach it.
  if (tunnel !== undefined) {
    process.once('exit', () => tunnel.stopNow());
    await tunnel.start();
  } else {
    console.log(`tunnel: not started (${tunnelOn ? `no tunnel profile: ${tunnelProfile()}` : options.tunnel === 'off' ? '--no-tunnel' : 'SF_TUNNEL=off'})`);
  }
  upkept.start();
  const retries = technicalRetryLook({ jobs, config, execution, notify: stateNotifier(notifyConfig(), jobs, workspaceNotifyMode), refresh: () => dashboard?.refreshJobs() });
  // Install the signal handlers before yielding so shutdown can wait for the first retry pass.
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
    const savedChecks = autoChecks?.close();
    timers.close();
    explainer.close();
    const watched = watcher.close();
    upkept.close();
    keepAwake?.stop();
    passTimers.forEach((timer) => clearTimeout(timer));
    landing?.stop();
    findingsRefresh?.close();
    // End coordinator waits before closing IPC or their connections can hold shutdown open.
    // Wait for retries and their notifications even if another close fails.
    endRequestWaits();
    Promise.all([server.close(), socket.close(), dashboard?.close(), tunnel?.stop(), drainCheckAttempts(), preview.close(), savedChecks, watched, retries.close()]).finally(() => Promise.all([retries.close(), notified()])).then(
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

async function up(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { 'no-open': { type: 'boolean' }, 'no-tunnel': { type: 'boolean' } } });
  if (positionals.length !== 0) {
    throw new UsageError('up takes no arguments (only --no-open and --no-tunnel).');
  }
  const { dashboard } = await serve(values['no-tunnel'] === true ? { tunnel: 'off' } : {});
  if (values['no-open'] === true || dashboard === undefined) {
    return;
  }
  try {
    await openInBrowser(dashboard.href);
  } catch (error) {
    // The printed URL uses a token placeholder. Send the user to sf dashboard for the full URL.
    const reason = (error instanceof Error ? error.message : String(error)).replace(/; open the URL above by hand\.$/, '');
    console.error(`sf: ${reason}; run sf dashboard for the URL and open it by hand.`);
  }
}

// The CLI label uses this shell's SF_HANDOFF. The running service has its own environment.
function handoffLabel(entry: WorkspaceEntry): string {
  if (entry.handoff !== undefined) {
    return `${entry.handoff} (this workspace)`;
  }
  try {
    return `${handoffSetting()} (SF_HANDOFF)`;
  } catch { // Show an invalid SF_HANDOFF in the workspace row.
    return 'SF_HANDOFF (invalid)';
  }
}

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
      const notify = workspaceNotify(entry);
      const label = entry.label !== undefined ? `\n  label: ${entry.label}` : '';
      const autoPlanner = entry.auto_planner === true ? '\n  auto-planner: on' : '';
      const lastReview = entry.last_review_skill !== undefined ? `\n  last review: ${entry.last_review_skill}` : '';
      console.log(`${name}\n  checkout: ${entry.read_checkout}\n  hand-over: ${handoffLabel(entry)}\n  colour: ${colorLabel(name, entry)}${label}${notify !== 'full' ? `\n  notify: ${notify}` : ''}${autoPlanner}${lastReview}`);
    }
    return;
  }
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
    // An empty --label clears the label. An omitted --label preserves it.
    const labelGiven = typeof values.label === 'string';
    const label = typeof values.label === 'string' ? checkLabel(values.label) : undefined;
    const registry = await loadRegistry();
    const real = await checkout(read, '--read');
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

async function request(command: string, args: string[]): Promise<Record<string, unknown>> {
  const response = await callSocket(stateDir(), { command, args, by: requestSender(process.env) });
  if (!response.ok) {
    throw new FactoryError(response.error.code, response.error.message);
  }
  return response.result as Record<string, unknown>;
}

// Forward the original arguments so the server validates them with the same rules.
async function viaServer(command: Command, args: string[]): Promise<void> {
  const { flags } = checkArgs(command, args);
  const { lines, failed, exitCode } = answerLines(command, await request(socketName(command), args), flags);
  console.log(lines.join('\n'));
  if (failed) {
    process.exitCode = exitCode ?? 1;
  }
}

function executionOptions(config: Config, hooks: TestHooks): ExecutionOptions & { visual?: VisualStepOptions } {
  return {
    ...(hooks.procDir !== undefined ? { lockProc: hooks.procDir } : {}),
    // The test judgement waits for its release file.
    ...(hooks.judgement !== undefined ? { visual: { judge: () => heldJudgement(hooks.judgement!) } } : {}),
    maxRunning: async () => (await new QueueStore(config.stateDir, config.maxJobs).read()).max_running,
  };
}

async function run(args: string[]): Promise<void> {
  if (args.length !== 2) {
    throw new UsageError('run needs <workspace> <ticket>.');
  }
  const [workspace, ticket] = checkJob(args, 'run');
  // Let detached runners log and skip registry keys they do not recognize.
  setRegistryReadMode({ runner: runnerLog });
  try {
    await startRunnerMemory(workspace);
    await runJobOf(workspace, ticket);
  } finally {
    setRegistryReadMode('strict');
  }
}

async function runJobOf(workspace: string, ticket: string): Promise<void> {
  const config = loadConfig();
  await checkStateVersion(config.stateDir);
  const handbook = await loadHandbook(undefined, []);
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

// Once a job has a base commit, use its Start record. Live rules could give a different list.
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
        console.log([...rulesLines(name, stored), "Stored at the job's Start."].join('\n'));
      } else if (job.error?.code === 'rules_failed' || job.error?.code === 'rules_over_budget') {
        console.log(`The job of ${name}/${ticket} failed at Start: ${job.error.message}`);
      } else {
        console.log(`The job of ${name}/${ticket} has no stored rules.`);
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

async function checkTask(args: string[]): Promise<void> {
  if (args.length !== 2) {
    throw new UsageError('check-task needs <workspace> <ticket>.');
  }
  const [name, ticket] = checkJob(args, 'check-task');
  const config = loadConfig();
  // Check the update marker here because this command bypasses the service.
  refuseWhileUpdating(config.stateDir);
  const workspace = await resolveWorkspace(name);
  const task = await readTask(workspace, ticket);
  refuseDraft(ticket, task);
  // Before the settings, so that a file that changes after this leaves a record that is stale at once.
  const workflowFiles = await workflowFileLines(workspace, task);
  const settings = await manualCheckSettings(config, configDir(), name);
  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  console.error(`Checking ${TASK_DIR}/${ticket}.md of ${name}: ${checkerWords(settings)} it and the repository; this takes a few minutes.`);
  const run = await runTaskCheck(workspace, ticket, task, { ...settings, workflowFiles, followUp: false, signal: abort.signal });
  const path = await commitCheck(new CheckStore(config.stateDir), run, { model: settings.model, effort: settings.effort });
  console.log([...checkLines(run.record), '', `stored: ${path}`].join('\n'));
  // Clear a stale Git config lock left by the check only if no job in this workspace needs it.
  await new Execution(config, (workspaceName) => resolveWorkspace(workspaceName), undefined, undefined, executionOptions(config, testHooks())).afterTaskCheck(name, ticket);
  if (run.record.status === 'failed') {
    process.exitCode = 1;
  }
}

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
  const envFiles = envFilePaths().map((path) => `${path} (${existsSync(path) ? 'read' : 'absent'})`);
  for (const shown of envFiles.length > 0 ? envFiles : ['off (SF_ENV_FILE is empty)']) {
    row('env file', shown);
  }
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
  try {
    row('gate level', gateLevelSetting());
  } catch (error) {
    row('gate level', `invalid: ${(error as Error).message}`);
  }
  const notify = notifyConfig();
  row('notify', `ntfy ${notify.ntfyUrl === undefined ? 'off' : 'on'}, desktop ${notify.desktop ? 'on' : 'off'}, iterations ${notify.iterations ? 'on' : 'off'}`);
  // Show whether tokens are set. Validate the GitLab URL so error output redacts credentials.
  const isSet = (name: string): string => (process.env[name] ? 'set' : 'not set');
  try {
    const { gitlabUrl } = forgeSettings();
    row('git hosts', `SF_GITHUB_TOKEN ${isSet('SF_GITHUB_TOKEN')}, SF_GITLAB_TOKEN ${isSet('SF_GITLAB_TOKEN')}${gitlabUrl !== undefined ? `, SF_GITLAB_URL ${gitlabUrl}` : ''}`);
  } catch (error) {
    row('git hosts', `invalid: ${(error as Error).message}`);
  }

  try {
    await callSocket(state, { command: socketName(COMMANDS.ping), args: [] });
    row('serve', `running (${socketPath(state)})`);
  } catch { // With no socket reply, show the service as stopped.
    row('serve', 'not running (npm run serve)');
  }
  const health = tunnelHealthAddress();
  try {
    const reply = await fetch(`http://${health}/readyz`, { signal: AbortSignal.timeout(1500) });
    row('tunnel', `${reply.ok ? 'ready' : `answers ${reply.status}`} (http://${health}/readyz)`);
  } catch { // On a failed request, show the tunnel as stopped.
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

// The login check prefers the configured Claude executable, then the SDK's bundled binary.
function claudeExecutable(config: Config): string {
  if (config.claudePath !== undefined) {
    return config.claudePath;
  }
  try {
    return createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
  } catch { // With no SDK binary, use claude on PATH.
    return 'claude';
  }
}

type HealthSources = Pick<HealthDeps, 'mcp' | 'queue' | 'digests'>;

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
      codexPath: config.gate.on ? config.gate.codexPath : undefined,
      forgeTargets: async () => forgeTargets(await loadRegistry(), originUrl, (origin) => chooseForge(origin, config.forge)),
      checkToken: (target) => checkForgeToken(target),
    },
    diskPaths: [config.stateDir, config.worktreeRoot],
    freeSpace,
    configDir: configDir(),
  };
}

// A manual start counts for the queue health check.
function newestJob(all: Job[]): string | undefined {
  return all.map((job) => job.created_at).sort().at(-1);
}

const queuePlanApproval = (history: TicketHistory): PlanApprovalCheck => principlesQueueApproval(history, (name) => resolveWorkspace(name), configDir);

async function localQueueFacts(config: Config): Promise<QueueFacts> {
  const store = new QueueStore(config.stateDir, config.maxJobs);
  const jobs = new JobStore(config.stateDir);
  const refused = (): Promise<never> => Promise.reject(new FactoryError('read_only', 'sf health changes nothing.'));
  const setup = new Setup({ configDir: configDir(), jobs, exclusive: refused });
  const checks = new TaskChecks({ ...checkSettings(config, configDir()), resolve: (name) => resolveWorkspace(name) });
  const queue = new RunQueue(store, { start: refused, fetchBase: refused, limitReset: refused }, setup, jobs, {
    planCheck: readOnlyPlanCheck(config.stateDir, checks.store, (name) => resolveWorkspace(name), gateReader(configDir()), (workspace, ticket, reads) => planCheck(checks, undefined, workspace, ticket, gateReader(configDir()), reads), config.taskCheckAuto),
    planApproval: queuePlanApproval(new TicketHistory(config.stateDir)),
  });
  return { view: await queue.view(), lastStart: (await store.read()).last_start, newestJob: newestJob(await jobs.list()) };
}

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
    // Scan twice with a reap between scans to distinguish persistent orphans.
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

async function dashboardStatusUrl(): Promise<string | undefined> {
  if (!dashboardOn()) {
    return undefined;
  }
  try {
    const token = await readToken(stateDir());
    return token === undefined ? undefined : dashboardUrl(parsePort('SF_DASHBOARD_PORT', DEFAULT_DASHBOARD_PORT), token).href;
  } catch { // An unreadable token or invalid port leaves no URL.
    return undefined;
  }
}

// A note can have several lines. Return them apart so the list of all jobs can name the job on each.
function workflowLines(job: Job): string[] {
  if (job.state === 'running_step') {
    return ['Running a workflow step.'];
  }
  return job.state === 'completed' ? ['Workflow completed.', ...(job.completion_note?.split(/\r?\n/) ?? [])] : [];
}

async function status(args: string[]): Promise<void> {
  const jobs = new JobStore(stateDir());
  // Use one clock reading so the status rows agree on elapsed times.
  const now = new Date();
  const update = await markerLines(stateDir());
  if (args.length === 0) {
    if (update.length > 0) {
      console.log(`${update.join('\n')}\n`);
    }
    const all = await jobs.list();
    console.log(all.length === 0 ? 'No jobs.' : table(await statusRows(jobs, all, now)));
    const notes = all.flatMap((job) => [...workflowLines(job), turnLimitLine(job), limitLine(job)].flatMap((line) => (line === undefined ? [] : [`${job.workspace}/${job.ticket}: ${line}`])));
    if (notes.length > 0) {
      console.log(`\n${notes.join('\n')}`);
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
  const workflow = workflowLines(job);
  if (workflow.length > 0) {
    console.log(`\n${workflow.join('\n')}`);
  }
  if (job.error !== undefined) {
    console.log(`\n${job.error.code}: ${job.error.message}`);
  }
  const turnLimit = turnLimitLine(job);
  if (turnLimit !== undefined) {
    console.log(`\n${turnLimit}`);
  }
  const limit = limitLine(job);
  if (limit !== undefined) {
    console.log(`\n${limit}`);
  }
  const handover = handoverLines(job, (await jobs.readMrText(workspace, ticket))?.split(/\r?\n/)[0]);
  if (handover.length > 0) {
    console.log(`\n${handover.join('\n')}`);
  }
  if (job.worktree !== null) {
    console.log(`\nworktree: ${job.worktree}`);
  }
  const dashboard = await dashboardStatusUrl();
  if (dashboard !== undefined) {
    console.log(`${job.worktree !== null ? '' : '\n'}dashboard: ${dashboard}`);
  }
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

async function attach(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { remove: { type: 'string' } } });
  if (values.remove !== undefined ? positionals.length !== 2 : positionals.length < 3 || positionals.length > 4) {
    throw new UsageError('attach needs <workspace> <ticket> <file> [name], or <workspace> <ticket> --remove <name>.');
  }
  const [name, ticket] = checkJob(positionals, 'attach');
  // Check the update marker here because this command bypasses the service.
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
    // Check the file size before allocating a buffer for its contents.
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
    // The running dashboard keeps its token in memory until restart.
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
    // Print the URL first so the user can open it by hand if the launcher fails.
    await openInBrowser(url);
  }
}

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
    // Without the token file, redact 64-digit lowercase hex tokens in MCP URL paths.
    await redactStream(await readMcpToken(state).catch(() => undefined));
    return;
  }
  // Read the token here so the tunnel script never has to pass it as an argument.
  const token = await requireMcpToken(state);
  if (values.probe === true) {
    await probe(token);
    return;
  }
  const port = await mcpPort();
  const writeProfile = values['write-profile'];
  if (writeProfile !== undefined) {
    // Resolve the symlink so the atomic rewrite replaces its target.
    const target = await realpath(writeProfile);
    // Fix file and directory permissions even when the profile URL is unchanged.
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

// SF_PORT=0 needs the actual port from the running service's socket.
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

// Probe exit codes are 0 for an MCP result, 1 for other replies, and 2 when unreachable.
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

// Ignore shutdown signals so the tunnel client's final output can drain.
// Use latin1 to preserve bytes and hold a partial line's tail for tokens split across chunks.
async function redactStream(token: string | undefined): Promise<void> {
  process.on('SIGINT', () => undefined);
  process.on('SIGTERM', () => undefined);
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

// Guard output must never include the text of a matched secret.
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
  const { terms, warnings } = await checkTerms({ workspace, guarded, configDir: configDir(), stateDir: stateDir(), envFiles: envFilePaths() });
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

async function serveAnswers(): Promise<boolean> {
  try {
    return (await callSocket(stateDir(), { command: socketName(COMMANDS.ping), args: [] })).ok;
  } catch { // A failed socket call counts as no service.
    return false;
  }
}

async function servePid(): Promise<number | undefined> {
  try {
    const response = await callSocket(stateDir(), { command: socketName(COMMANDS.ping), args: [] });
    const pid = response.ok ? (response.result as { pid?: unknown } | null)?.pid : undefined;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch { // A failed ping leaves the PID unknown.
    return undefined;
  }
}

const serveBusy = async (): Promise<string[]> => serveBusyLines(await request(socketName(COMMANDS.serveBusy), []));

function shellEnv(fromEnvFile: readonly string[]): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !fromEnvFile.includes(name)));
}

async function service(args: string[], fromEnvFile: readonly string[]): Promise<void> {
  const [command] = args;
  if (args.length !== 1 || (command !== 'install' && command !== 'uninstall' && command !== 'status')) {
    throw new UsageError('service needs install, uninstall or status.');
  }
  // Validate the service memory limit before install can write anything.
  const memoryMax = command === 'install' ? serviceMemoryMax(process.env) : undefined;
  await serviceCommand(command, { env: shellEnv(fromEnvFile), fromEnvFile, serveAnswers, servePid, serveBusy, memoryMax });
}

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

// Let update handle settings errors so --auto can report them as update failures.
async function update(args: string[]): Promise<void> {
  await updateCommand(args, { loadEnv: () => shellEnv(loadEnvFile()), serveAnswers, servePid, packageRoot: PACKAGE_ROOT });
}

// Preserve instructions for actionable settings errors. Other settings errors name only the file.
function envFailure(error: unknown, words: (file: string) => Error): unknown {
  return error instanceof EnvFileError && !error.actionable ? words(error.file) : error;
}

// Stop the guard if settings cannot be loaded for secret checks.
function guardEnvFile(): string[] {
  try {
    return loadEnvFile();
  } catch (error) {
    throw envFailure(error, (file) => new FactoryError('guard_failed', `${file} could not be read for the secret check.`));
  }
}

async function main(argv: string[]): Promise<void> {
  applyNetDefaults(); // Set connection defaults before opening any sockets.
  const [command, ...rest] = argv;
  // The planner hook reports a settings error on stderr and returns successfully.
  if (command === 'planner' && isPlannerHook(rest)) {
    await plannerHookCommand(rest, () => {
      try {
        loadEnvFile();
      } catch (error) {
        throw envFailure(error, (file) => new Error(`${file} could not be read.`));
      }
      return { env: process.env, configDir: configDir() };
    });
    return;
  }
  if (command === 'workflow') {
    if (rest[0] === 'validate' && (rest.length === 2 || rest.length === 3)) {
      loadEnvFile(); // Validation uses the loaded SF_* settings.
    }
    // Load the workflow CLI here to keep its YAML parser out of other commands' startup.
    process.exitCode = await (await import('./workflow-cli.js')).workflowCommand(rest);
    return;
  }
  if (command === 'update') {
    await update(rest);
    return;
  }
  const fromEnvFile = command === 'guard' ? guardEnvFile() : loadEnvFile();
  if (command === 'service') {
    await service(rest, fromEnvFile);
    return;
  }
  if (command === 'planner') {
    await plannerCommand(rest, { env: process.env, stateDir: stateDir(), configDir: configDir(), mcpPort, print: (line) => console.log(line) });
    return;
  }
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
    // Exit after smoke cleans up its children. The directory can be kept for inspection.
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
    // After notifications settle, their idle HTTP connections must not hold the exit.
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
