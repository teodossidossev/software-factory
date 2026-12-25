// The test hooks: the settings only the factory's own tests set, read here and nowhere
// else, once per process. Every hook is off unless SF_TEST_HOOKS=on; production code takes them
// from the TestHooks object it is given, by default the process's own (testHooks) where it reads a
// workspace's engine (src/workspace-engine.ts). SF_TEST_TIMEOUT_MS, SF_TEST_CONCURRENCY and SF_TEST_NICE
// are real settings, not hooks (src/config.ts, src/run-tests.ts).
export interface TestHooks {
  // The socket's test-only commands (check, fix, clean; src/commands.ts testOnly) answer.
  readonly socketCommands: boolean;
  // SF_TEST_TASK_CHECK_DELAY_MS: a shorter time from the last trigger to an automatic Task check;
  // undefined: the factory's own.
  readonly taskCheckDelayMs: number | undefined;
  // SF_TEST_MARKER_POLL_MS: a shorter poll of the updating marker; undefined: the
  // factory's own.
  readonly markerPollMs: number | undefined;
  // SF_TEST_PROC_DIR: a /proc of the test's own that the sandbox's config lock check
  // scans instead of the real one, so that the machine's other processes cannot keep a test's
  // lock; sf run inherits it with the environment. undefined: the real /proc.
  readonly procDir: string | undefined;
  // SF_TEST_ENGINE=workflow: every job runs on the workflow engine (ExecutionOptions.engine), in sf
  // serve and in each sf run it starts, which inherits it with the environment; undefined: the
  // factory's own selector (classic).
  readonly engine: 'workflow' | undefined;
  // SF_TEST_DEFAULT_ENGINE=workflow: a workspace without an engine file is on the workflow engine
  // (src/workspace-engine.ts readEngineSettings), in every sf process that inherits it with the
  // environment; undefined: such a workspace is classic. An engine file decides either way.
  readonly defaultEngine: 'workflow' | undefined;
  // SF_TEST_JUDGEMENT_WAIT (a file) with SF_TEST_JUDGEMENT_REPLY (Codex's JSON reply): each paired screenshots' judgement
  // session waits until that file exists, then answers the reply (src/execution/screenshot-judgement.ts heldJudgement), in
  // every sf run, which inherits them with the environment; undefined: the configured Codex's session.
  readonly judgement: { wait: string; reply: string } | undefined;
}

// The hooks whose values are ordinary words of the factory's texts: the redaction keeps them
// (src/redact.ts). Redacted, the word workflow would go from every recorded stop, and the factory
// would not know its own stop again.
export const PUBLIC_HOOK_NAMES: readonly string[] = ['SF_TEST_DEFAULT_ENGINE'];

const wholeNumber = (raw: string | undefined): number | undefined => (raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined);

// The hooks of an environment: all off unless SF_TEST_HOOKS=on; a delay that is not a whole number
// and an empty directory count as unset.
export function readTestHooks(env: NodeJS.ProcessEnv): TestHooks {
  const on = env.SF_TEST_HOOKS === 'on';
  const procDir = env.SF_TEST_PROC_DIR;
  const wait = env.SF_TEST_JUDGEMENT_WAIT;
  return Object.freeze({
    socketCommands: on,
    taskCheckDelayMs: on ? wholeNumber(env.SF_TEST_TASK_CHECK_DELAY_MS) : undefined,
    markerPollMs: on ? wholeNumber(env.SF_TEST_MARKER_POLL_MS) : undefined,
    procDir: on && procDir !== undefined && procDir !== '' ? procDir : undefined,
    engine: on && env.SF_TEST_ENGINE === 'workflow' ? 'workflow' : undefined,
    defaultEngine: on && env.SF_TEST_DEFAULT_ENGINE === 'workflow' ? 'workflow' : undefined,
    judgement: on && wait !== undefined && wait !== '' ? { wait, reply: env.SF_TEST_JUDGEMENT_REPLY ?? '{}' } : undefined,
  });
}

let processHooks: TestHooks | undefined;

// This process's hooks, read from its environment on the first call.
export function testHooks(): TestHooks {
  processHooks ??= readTestHooks(process.env);
  return processHooks;
}
