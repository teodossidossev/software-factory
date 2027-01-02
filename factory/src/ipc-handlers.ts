// Dispatch socket commands using the same argument checks as the CLI.
// The planner hook can notify open pages while an update is in progress.
import { recordActed } from './acted.js';
import { COMMANDS, checkArgs, checkJob, type Serve, socketCommand } from './commands.js';
import { parseSelector } from './decision-commands.js';
import { FactoryError } from './errors.js';
import { issueDecisionAuthority } from './execution/workflow-decisions.js';
import { type IpcHandler, PLANNER_CHANGED } from './ipc.js';
import { JobStore } from './jobs.js';
import type { TestHooks } from './test-hooks.js';
import { refuseWhileUpdating } from './update.js';
import { ensureVisionRoot } from './vision.js';

export interface SocketHandlerOptions extends Serve {
  stateDir: string;
  testHooks: TestHooks;
  onQueueChange(): void;
  onCoordinatorChange(): void;
  onPlannerChanged(workspace: string, ticket: string): void;
}

export function socketHandler(options: SocketHandlerOptions): IpcHandler {
  // Create the vision directory before sessions start so sandbox rules can deny access to it.
  ensureVisionRoot(options.stateDir);
  // Only local commands on this socket get authority to resolve decisions.
  const serve: Serve = { ...options, decisionAuthority: issueDecisionAuthority() };
  const jobs = new JobStore(options.stateDir);
  return async ({ command: name, args, by }) => {
    if (name === PLANNER_CHANGED) {
      if (args.length !== 2) {
        throw new FactoryError('bad_request', `${PLANNER_CHANGED} needs <workspace> <ticket>.`);
      }
      options.onPlannerChanged(...checkJob(args, PLANNER_CHANGED));
      return {};
    }
    const command = socketCommand(name);
    if (command?.openWhileUpdating !== true) {
      refuseWhileUpdating(options.stateDir);
    }
    if (command === undefined || (command.testOnly === true && !options.testHooks.socketCommands)) {
      throw new FactoryError('bad_request', `Unknown command "${name}".`);
    }
    const checked = checkArgs(command, args);
    const [workspace = '', ticket = ''] = checked.args;
    const key = command === COMMANDS.decide ? parseSelector(workspace)! : { workspace, ticket };
    const run = (): Promise<unknown> => command.run(serve, checked.args, checked.flags);
    // Skip the event after archiving because a new job may already occupy that ticket.
    const mergedArchive = command === COMMANDS.handedDone && checked.flags.merged === true;
    const result = await (mergedArchive ? run() : recordActed(jobs, { workspace: key.workspace, ticket: key.ticket, command: name, by }, run));
    const refreshed = command === COMMANDS.planRefresh && (result as { changed?: unknown }).changed === true;
    if ((command.name.startsWith('queue ') && command !== COMMANDS.queueList) || command === COMMANDS.planApprove || refreshed) {
      options.onQueueChange();
    }
    if (command.name.startsWith('coordinator ') && command !== COMMANDS.coordinatorWaitRequest && command !== COMMANDS.coordinatorNews) {
      options.onCoordinatorChange();
    }
    return result;
  };
}
