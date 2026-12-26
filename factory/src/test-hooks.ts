// Test hooks require SF_TEST_HOOKS=on. testHooks reads them once per process.
// SF_TEST_TIMEOUT_MS, SF_TEST_CONCURRENCY and SF_TEST_NICE are regular settings.
export interface TestHooks {
  // Enable the check, fix and clean socket commands.
  readonly socketCommands: boolean;
  // Delay after the last automatic Task check trigger. Undefined uses the default.
  readonly taskCheckDelayMs: number | undefined;
  // Poll interval for the updating marker. Undefined uses the default.
  readonly markerPollMs: number | undefined;
  // Use a test /proc for the sandbox config lock check so host processes cannot hold its lock.
  // Undefined uses the real /proc.
  readonly procDir: string | undefined;
  // The fake screenshot judgement waits for the file, then returns the parsed JSON reply.
  // The reply defaults to '{}'. An undefined hook uses Codex.
  readonly judgement: { wait: string; reply: string } | undefined;
}

const wholeNumber = (raw: string | undefined): number | undefined => (raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined);

export function readTestHooks(env: NodeJS.ProcessEnv): TestHooks {
  const on = env.SF_TEST_HOOKS === 'on';
  const procDir = env.SF_TEST_PROC_DIR;
  const wait = env.SF_TEST_JUDGEMENT_WAIT;
  return Object.freeze({
    socketCommands: on,
    taskCheckDelayMs: on ? wholeNumber(env.SF_TEST_TASK_CHECK_DELAY_MS) : undefined,
    markerPollMs: on ? wholeNumber(env.SF_TEST_MARKER_POLL_MS) : undefined,
    procDir: on && procDir !== undefined && procDir !== '' ? procDir : undefined,
    judgement: on && wait !== undefined && wait !== '' ? { wait, reply: env.SF_TEST_JUDGEMENT_REPLY ?? '{}' } : undefined,
  });
}

let processHooks: TestHooks | undefined;

export function testHooks(): TestHooks {
  processHooks ??= readTestHooks(process.env);
  return processHooks;
}
