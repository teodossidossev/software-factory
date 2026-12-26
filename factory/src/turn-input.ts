// Streams waiting user messages into an Implementer turn.
// Claude Code can answer them within that turn or return a separate result in the same process.
import type { Options, SDKMessage, SDKPermissionDenial, SDKResultMessage, SDKUserMessage, SDKUserMessageReplay } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { type ImageRef, imageContent, type PromptImage, promptInput } from './attachments.js';
import type { PromptSender, ToolCall } from './session.js';

export interface Queued {
  prompt: string;
  disallowedTools: string[];
  // Continuations and resends use factory.
  by: PromptSender;
  // The user text inside a wrapped prompt.
  said?: string | undefined;
  // Held Say request ID and optional continuation ID for the prompt record.
  say?: string | undefined;
  // Journaled continuation launch key. Recovery uses the prompt record as launch evidence.
  launch?: string | undefined;
  images?: ImageRef[] | undefined;
  // Zero for the first prompt in the chain.
  continued: number;
  // One after a stall resend.
  stalls: number;
  // Skip this message when polling for more.
  waited?: string | undefined;
  // Text from earlier turns in this chain goes after the new turn's text.
  report?: string | undefined;
}

const REPLAY_FLAG = 'replay-user-messages';

// IDs sort in request order. say is the delivery marker on the prompt record.
export interface WaitingMessage { id: string; text: string; say: string }

export interface MessageHooks {
  // Oldest first. A failed read logs and leaves messages waiting.
  waiting?(): Promise<WaitingMessage[]>;
  // After the SDK confirms delivery, await told before forwarding the agent's answer.
  told?(message: WaitingMessage, attempt: string): Promise<void>;
  message?(message: SDKMessage, attempt?: string): Promise<void>;
}

export const takesMessages = (hooks: MessageHooks): boolean => hooks.waiting !== undefined && hooks.told !== undefined;

async function waitingNow(hooks: MessageHooks): Promise<WaitingMessage[]> {
  try {
    return takesMessages(hooks) ? await hooks.waiting!() : [];
  } catch (error) {
    console.error(error);
    return [];
  }
}

export async function waitingTurn(hooks: MessageHooks, before: Queued, text: string): Promise<Queued | undefined> {
  const [oldest] = await waitingNow(hooks);
  return oldest === undefined ? undefined
    : { prompt: oldest.text, disallowedTools: before.disallowedTools, by: 'user', say: oldest.say, waited: oldest.id, report: text, continued: 0, stalls: 0 };
}

export const isReplay = (message: SDKMessage): message is SDKUserMessageReplay => message.type === 'user' && 'isReplay' in message && message.isReplay === true;

export interface TurnResult { text: string; denials: string[]; result: SDKResultMessage }

// Put the newest Report first because readers use the first match.
export const joinedTexts = (...texts: string[]): string => texts.filter((text) => text !== '').join('\n\n');

// Omit text from failed results so it cannot be read as a Report.
export const partText = (text: string, result: SDKResultMessage): string => (result.subtype === 'success' && !result.is_error ? text || result.result : '');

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

  instruction(prompt: string): string {
    return this.#begun.length > 0 ? this.#begun.join('\n\n') : prompt;
  }

  get denied(): string[] {
    return this.#denied.map((denial) => denial.tool_name);
  }

  // Keep the live list from TurnInput.beginPart as messages are confirmed.
  add(text: string, result: SDKResultMessage, begun: readonly string[]): void {
    this.#text = joinedTexts(partText(text, result), this.#text);
    this.#denied.push(...result.permission_denials);
    this.#begun = begun;
  }

  // For a repeated tool-use ID, keep the denial from the last result.
  outcome(text: string, result: SDKResultMessage): TurnResult {
    const earlier = this.#denied.filter((denial) => !result.permission_denials.some((last) => last.tool_use_id === denial.tool_use_id));
    return { text: joinedTexts(text, this.#text), denials: [...earlier, ...result.permission_denials].map((denial) => denial.tool_name), result };
  }
}

const userMessage = (content: Array<Record<string, unknown>>, extra: Pick<SDKUserMessage, 'uuid' | 'priority'> = {}): SDKUserMessage =>
  ({ type: 'user', message: { role: 'user', content: content as never }, parent_tool_use_id: null, ...extra });

export class TurnInput implements AsyncIterable<SDKUserMessage> {
  readonly #hooks: MessageHooks;
  readonly #next: SDKUserMessage[];
  // back means delivery was confirmed. passed lets later messages through while this one waits.
  readonly #sent: Array<{ uuid: string; message: WaitingMessage; back: boolean; told: boolean; passed: boolean }> = [];
  // follows counts the sent entries through the last confirmed one.
  readonly #held: Array<{ message: SDKMessage; follows: number }> = [];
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

  // Read image files before opening the SDK query so missing files fail here.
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

  get owed(): boolean {
    return this.#sent.some((entry) => !entry.back);
  }

  // Wait for the first answer so Claude Code cannot join user messages to the initial command.
  wake(): void {
    this.#again = true;
    if (this.#answered && !this.#looking) {
      this.#looking = true;
      void this.#look();
    }
  }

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

  // Call before message(). A replay or a UUID on an answer or result proves delivery.
  // Claude Code can replay only the last of several messages it merges.
  cameBack(message: SDKMessage): boolean {
    const uuids: ReadonlyArray<string | undefined> = message.type === 'assistant' || message.type === 'result' ? message.user_message_uuids ?? [] : isReplay(message) ? [message.uuid] : [];
    const came = this.#sent.filter((entry) => !entry.back && uuids.includes(entry.uuid));
    for (const entry of came) {
      entry.back = true;
    }
    return came.length > 0;
  }

  // Call when delivery is confirmed after a result.
  // The list collects delivered user text until the next answer or result.
  beginPart(): readonly string[] {
    return (this.#begun = []);
  }

  // Report confirmed deliveries before forwarding SDK messages. Skip replays in the message hook.
  // An older unconfirmed entry holds newer deliveries until proof arrives or release skips it.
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

  // Release held messages at a result or when the stream ends.
  // Leave skipped requests pending. Call told if the SDK confirms delivery later in this turn.
  // If a hook throws, the rest of the batch is dropped.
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
