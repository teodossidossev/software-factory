// sf serve's socket handler: each request is a command of the table in src/commands.ts,
// its arguments checked with the CLI's own checkArgs, refused while sf update drains or builds
// unless the command stays open, then run. The planning copy's planner-changed is no command of
// the table: it only tells the open pages, so it is answered while an update runs too.
import { COMMANDS, checkArgs, checkJob, type Serve, socketCommand } from './commands.js';
import { FactoryError } from './errors.js';
import { issueDecisionAuthority } from './execution/workflow-decisions.js';
import { type IpcHandler, PLANNER_CHANGED } from './ipc.js';
import type { TestHooks } from './test-hooks.js';
import { refuseWhileUpdating } from './update.js';
import { ensureVisionRoot } from './vision.js';

export interface SocketHandlerOptions extends Serve {
  stateDir: string;
  // The test hooks (src/test-hooks.ts): with socketCommands, the tests' commands (check, fix,
  // clean) answer.
  testHooks: TestHooks;
  // After a queue command that changed the queue, after sf plan approve (the ticket's History) and
  // after an sf plan refresh that changed the Task file.
  onQueueChange(): void;
  // After an sf coordinator command that wrote the coordinator's state (all but the read and
  // wait-request, which write nothing).
  onCoordinatorChange(): void;
  // After the planning copy's hook changed a ticket's planner session record (planner-changed).
  onPlannerChanged(workspace: string, ticket: string): void;
}

export function socketHandler(options: SocketHandlerOptions): IpcHandler {
  // <state>/vision before sf serve listens or resumes a job: each session started later denies it.
  ensureVisionRoot(options.stateDir);
  // The local CLI's authority for sf decision resolve (Execution.resolveDecision): this handler's
  // commands alone carry it; the dashboard's and MCP's calls do not.
  const serve: Serve = { ...options, decisionAuthority: issueDecisionAuthority() };
  return async ({ command: name, args }) => {
    if (name === PLANNER_CHANGED) {
      if (args.length !== 2) {
        throw new FactoryError('bad_request', `${PLANNER_CHANGED} needs <workspace> <ticket>.`);
      }
      options.onPlannerChanged(...checkJob(args, PLANNER_CHANGED));
      return {};
    }
    const command = socketCommand(name);
    // The updating marker's gate: every command that changes something is refused before
    // it does, an unknown one too.
    if (command?.openWhileUpdating !== true) {
      refuseWhileUpdating(options.stateDir);
    }
    if (command === undefined || (command.testOnly === true && !options.testHooks.socketCommands)) {
      throw new FactoryError('bad_request', `Unknown command "${name}".`);
    }
    const checked = checkArgs(command, args);
    const result = await command.run(serve, checked.args, checked.flags);
    const refreshed = command === COMMANDS.planRefresh && (result as { changed?: unknown }).changed === true;
    if ((command.name.startsWith('queue ') && command !== COMMANDS.queueList) || command === COMMANDS.planApprove || refreshed) {
      options.onQueueChange();
    }
    if (command.name.startsWith('coordinator ') && command !== COMMANDS.coordinatorWaitRequest) {
      options.onCoordinatorChange();
    }
    return result;
  };
}
