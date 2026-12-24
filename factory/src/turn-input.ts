// What goes into a turn of the Implementer's session (session.ts): the prompt taken from its queue
// (Queued), and the messages of the user that wait while the turn runs (TurnInput); and what the
// session reads of an assistant message (its text, its tool calls).
// Claude Code takes a further user message while its input is open: during a command right after the
// command's result, in the same turn; at the end of the turn as a turn of its own in the same process,
// with a result of its own. With REPLAY_FLAG it sends each one back once the session has it (a replay).
import type { Options, SDKMessage, SDKPermissionDenial, SDKResultMessage, SDKUserMessage, SDKUserMessageReplay } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { type ImageRef, imageContent, type PromptImage, promptInput } from './attachments.js';
import type { PromptSender, ToolCall } from './session.js';

export interface Queued {
  prompt: string;
  disallowedTools: string[];
  // Who sent it: the sender given to send(); 'factory' for a continuation or a resend, whoever sent the turn.
  by: PromptSender;
  // The user's own words in a 'user' prompt the factory wrapped in text of its own before them (a
  // Resume's message after the job's rule blocks); absent otherwise, and on a continuation or resend.
  said?: string | undefined;
  // A held Say's delivery evidence (runner.ts's sayMarker: its request's ID, and the continuation's that
  // sent it), recorded with the prompt as its turn starts; absent otherwise.
  say?: string | undefined;
  // A journaled continuation's launch of this turn (its key), recorded with the prompt: the launch's proof.
  launch?: string | undefined;
  // The image blocks sent after the prompt text; a continuation has none.
  images?: ImageRef[] | undefined;
  // A turn its dequeue admits (sendAdmitted): it runs once, with no continuation and no resend.
  admitted?: true;
  // Continuations sent before this prompt in its chain: 0 for a prompt sent, n for the nth continuation.
  continued: number;
  // Stalls before this prompt in its chain: 0 for a prompt sent, 1 once its instruction was resent.
  stalls: number;
  // The ID of the waiting message this prompt is (WaitingMessage.id), never put into its own turn too.
  waited?: string | undefined;
  // The text of the turns this prompt came after (a Report, perhaps): the outcome's text ends with it (EarlierParts).
  report?: string | undefined;
}

// The flag with which Claude Code sends each user message back once its session has it.
const REPLAY_FLAG = 'replay-user-messages';

// A message of the user that waits for a turn: its request's ID (they sort in the order they were
// sent), its words, and its delivery evidence (runner.ts's sayMarker), recorded with its prompt.
export interface WaitingMessage { id: string; text: string; say: string }

export interface MessageHooks {
  // The messages that wait now, the oldest first; a failure is logged and counts as none, and they wait on.
  waiting?(): Promise<WaitingMessage[]>;
  // A message put into the turn came back: the session has it. Awaited before the agent's answer to it is handled.
  told?(message: WaitingMessage, attempt: string): Promise<void>;
  // The session's own hook of each SDK message (SessionHooks.message), which TurnInput.message calls in its place.
  message?(message: SDKMessage, attempt?: string): Promise<void>;
}

// Whether a session with the hooks takes messages: it has both.
export const takesMessages = (hooks: MessageHooks): boolean => hooks.waiting !== undefined && hooks.told !== undefined;

// The messages that wait; none when they cannot be read, or the session takes none.
async function waitingNow(hooks: MessageHooks): Promise<WaitingMessage[]> {
  try {
    return takesMessages(hooks) ? await hooks.waiting!() : [];
  } catch (error) {
    console.error(error);
    return [];
  }
}

// The oldest message that waits after a turn that succeeded with text, as the turn after it: the
// user's words alone, under the same denied tools. Undefined when none waits.
export async function waitingTurn(hooks: MessageHooks, before: Queued, text: string): Promise<Queued | undefined> {
  const [oldest] = await waitingNow(hooks);
  return oldest === undefined ? undefined
    : { prompt: oldest.text, disallowedTools: before.disallowedTools, by: 'user', say: oldest.say, waited: oldest.id, report: text, continued: 0, stalls: 0 };
}

export const isReplay = (message: SDKMessage): message is SDKUserMessageReplay => message.type === 'user' && 'isReplay' in message && message.isReplay === true;

export interface TurnResult { text: string; denials: string[]; result: SDKResultMessage }

// The texts of one outcome, the newest first, since the readers of a Report take the first match.
export const joinedTexts = (...texts: string[]): string => texts.filter((text) => text !== '').join('\n\n');

// The text of a part of a turn that a message followed: the last one before its result, else the result's.
// A failed result's text (a turn cut off at its limit) is no Report: it is left out, as before a continuation.
export const partText = (text: string, result: SDKResultMessage): string => (result.subtype === 'success' && !result.is_error ? text || result.result : '');

// What a turn has before its last part: the text it came after (Queued.report), and the text and the
// denied tools of its own results that a message followed; and the messages that began that last part.
export class EarlierParts {
  #text: string;
  readonly #denied: SDKPermissionDenial[] = [];
  #begun: readonly string[] = [];

  constructor(text = '') {
    this.#text = text;
  }

  get text(): string {
    return this.#text;
  }

  // What the turn's last part was asked: the messages that began it, else the turn's own prompt.
  instruction(prompt: string): string {
    return this.#begun.length > 0 ? this.#begun.join('\n\n') : prompt;
  }

  // The denied tools of the results a message followed; outcome() has them too.
  get denied(): string[] {
    return this.#denied.map((denial) => denial.tool_name);
  }

  // A result a message followed, text the last text before it; begun: the messages that begin the next
  // part (TurnInput.beginPart's list, which grows as each is told).
  add(text: string, result: SDKResultMessage, begun: readonly string[]): void {
    this.#text = joinedTexts(partText(text, result), this.#text);
    this.#denied.push(...result.permission_denials);
    this.#begun = begun;
  }

  // The turn's outcome from its last result, text the last text before it. Each denied call counts once.
  outcome(text: string, result: SDKResultMessage): TurnResult {
    const earlier = this.#denied.filter((denial) => !result.permission_denials.some((last) => last.tool_use_id === denial.tool_use_id));
    return { text: joinedTexts(text, this.#text), denials: [...earlier, ...result.permission_denials].map((denial) => denial.tool_name), result };
  }
}

const userMessage = (content: Array<Record<string, unknown>>, extra: Pick<SDKUserMessage, 'uuid' | 'priority'> = {}): SDKUserMessage =>
  ({ type: 'user', message: { role: 'user', content: content as never }, parent_tool_use_id: null, ...extra });

// The open input of one turn's query(), its prompt first. From the turn's first answer on it takes the
// messages that wait, the oldest first and each once, and it stays open until done().
export class TurnInput implements AsyncIterable<SDKUserMessage> {
  readonly #hooks: MessageHooks;
  // The messages Claude Code has not taken from the input yet.
  readonly #next: SDKUserMessage[];
  // All messages put in, in their order: back once Claude Code has shown that its session has it, told once the
  // hook has it, passed once a newer one was told without it (message()).
  readonly #sent: Array<{ uuid: string; message: WaitingMessage; back: boolean; told: boolean; passed: boolean }> = [];
  // The SDK messages the hooks have not got yet, each with how many of #sent it follows (message()).
  readonly #held: Array<{ message: SDKMessage; follows: number }> = [];
  // The words of the messages that begin a part of the turn (beginPart()), until the first answer to them.
  #begun: string[] | undefined;
  #answered = false;
  #looking = false;
  #again = false;
  #ended = false;
  #ring: (() => void) | undefined;

  private constructor(first: SDKUserMessage, hooks: MessageHooks) {
    this.#next = [first];
    this.#hooks = hooks;
  }

  // The images' files are read now, so a missing one fails here, not inside the SDK (as promptInput).
  static async of(prompt: string, images: readonly PromptImage[] | undefined, hooks: MessageHooks): Promise<TurnInput> {
    return new TurnInput(userMessage(await imageContent(prompt, images ?? [])), hooks);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (!this.#ended) {
      const message = this.#next.shift();
      if (message !== undefined) {
        yield message;
      } else {
        await new Promise<void>((resolve) => (this.#ring = resolve));
      }
    }
  }

  // Whether a message put in has not come back.
  get owed(): boolean {
    return this.#sent.some((entry) => !entry.back);
  }

  // Looks for waiting messages and puts them in; before the turn's first answer nothing (Claude Code
  // could join them to the prompt, which may be a command), and that answer looks by itself.
  wake(): void {
    this.#again = true;
    if (this.#answered && !this.#looking) {
      this.#looking = true;
      void this.#look();
    }
  }

  // Ends the input: what still waits is not put in any more.
  done(): void {
    this.#ended = true;
    this.#ring?.();
  }

  async #look(): Promise<void> {
    while (this.#again && !this.#ended) {
      this.#again = false;
      for (const message of await waitingNow(this.#hooks)) {
        if (!this.#ended && !this.#sent.some((entry) => entry.message.id === message.id)) {
          const uuid = randomUUID();
          this.#sent.push({ uuid, message, back: false, told: false, passed: false });
          this.#next.push(userMessage([{ type: 'text', text: message.text }], { uuid, priority: 'next' }));
          this.#ring?.();
        }
      }
    }
    this.#looking = false;
  }

  // Each SDK message of the turn, before anything else reads it: marks as back the messages put in that it shows
  // to be in the session, and answers whether there was one: a replay of one, or its uuid among those the answer's turn has taken (messages
  // joined into one turn are replayed only once, by the last of them). message() is called next.
  cameBack(message: SDKMessage): boolean {
    const uuids: ReadonlyArray<string | undefined> = message.type === 'assistant' || message.type === 'result' ? message.user_message_uuids ?? [] : isReplay(message) ? [message.uuid] : [];
    const came = this.#sent.filter((entry) => !entry.back && uuids.includes(entry.uuid));
    for (const entry of came) {
      entry.back = true;
    }
    return came.length > 0;
  }

  // A message came back after a result, so the turn has a new part: the words of the messages that begin it,
  // each added as it is told, up to the first answer.
  beginPart(): readonly string[] {
    return (this.#begun = []);
  }

  // Hands an SDK message cameBack() saw to the hooks: first the messages it shows to be in the session are
  // told, in the order they were put in, then it goes to the message hook, unless it is a replay. Claude Code takes
  // messages in their order and replays only the last of those it joins into one turn; the turn's lists name the
  // others, perhaps only its result's. So when one came back before an older one, nothing goes to the hooks
  // until the older one is back too, or the turn's part ends without it (release()): no message is told unproved.
  async message(message: SDKMessage, attempt: string): Promise<void> {
    if (message.type === 'assistant' && message.error === undefined && !this.#answered) {
      this.#answered = true;
      this.wake();
    }
    const follows = this.#sent.findLastIndex((entry) => entry.back) + 1;
    this.#held.push({ message, follows });
    if (message.type === 'result' || this.#sent.slice(0, follows).every(({ back, passed }) => back || passed)) {
      await this.release(attempt);
    }
  }

  // Hands on what message() holds, also at the turn's end however it ended. An older message that is still not
  // back is passed: it waits on, told only if it comes back later in the turn, and nothing is held for it again. A
  // hook that fails drops the rest.
  async release(attempt: string): Promise<void> {
    for (const { message, follows } of this.#held.splice(0)) {
      for (const entry of this.#sent.slice(0, follows).filter(({ told }) => !told)) {
        if (!entry.back) {
          entry.passed = true;
          continue;
        }
        entry.told = true;
        this.#begun?.push(entry.message.text);
        await this.#hooks.told?.(entry.message, attempt);
      }
      if (isReplay(message)) {
        continue;
      }
      if (message.type === 'assistant' || message.type === 'result') {
        this.#begun = undefined;
      }
      await this.#hooks.message?.(message, attempt);
    }
  }
}

// The prompt of a turn's query(), with the options it needs. A session that takes messages gets an open
// input (own), which never puts in the message that is the turn's own prompt (waited: Queued's); any other
// one its prompt as promptInput gives it, and no option.
export async function turnInput(prompt: string, images: readonly PromptImage[] | undefined, hooks: MessageHooks, waited: string | undefined): Promise<Awaited<ReturnType<typeof promptInput>> & { own?: TurnInput; options?: Pick<Options, 'extraArgs'> }> {
  if (!takesMessages(hooks)) {
    return promptInput(prompt, images);
  }
  const own = await TurnInput.of(prompt, images, {
    waiting: async () => (await hooks.waiting!()).filter(({ id }) => id !== waited),
    told: (message, attempt) => hooks.told!(message, attempt),
    message: async (message, attempt) => hooks.message?.(message, attempt),
  });
  return { prompt: own, done: () => own.done(), own, options: { extraArgs: { [REPLAY_FLAG]: null } } };
}

// The tool calls of an assistant message of the main thread (a subagent's are its own).
export function toolCalls(message: SDKMessage): ToolCall[] {
  if (message.type !== 'assistant' || message.parent_tool_use_id !== null) {
    return [];
  }
  const content = message.message.content as unknown;
  if (!Array.isArray(content)) {
    return [];
  }
  return content
    .filter((block): block is { type: 'tool_use'; name: string; input: unknown } => block?.type === 'tool_use' && typeof block.name === 'string')
    .map((block) => ({ name: block.name, input: block.input }));
}

export function assistantText(message: SDKMessage): string {
  if (message.type !== 'assistant') {
    return '';
  }
  const content = message.message.content as unknown;
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}
