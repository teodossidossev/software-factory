// Builds ticket planning and result messages and validates saved planning chat links.
import { FactoryError } from './errors.js';

export const TICKET_OWNERS = ['chatgpt', 'claude_code'] as const;
export type TicketOwner = (typeof TICKET_OWNERS)[number];

// A missing or unrecognized .owner file value defaults to ChatGPT.
export function ownerOf(text: string | null): TicketOwner {
  return text?.trim() === 'claude_code' ? 'claude_code' : 'chatgpt';
}

const connection = (owner: TicketOwner): string => (owner === 'claude_code' ? 'Use the software-factory MCP server.' : 'Use the Software Factory connector.');

export function ticketConversation(workspace: string, ticket: string, request?: string, attachments: string[] = [], owner: TicketOwner = 'chatgpt'): string {
  const words = request === undefined || request.trim() === '' ? '' : `Here is what I want, in my words:\n\n${request.trim()}\n\n`;
  const images = attachments.length === 0
    ? ''
    : `The ticket has images: ${attachments.join(', ')}. Read each with read_attachment (workspace "${workspace}", ticket "${ticket}", name). ` +
      `In the Task file, refer to the images the Task needs as ![what it shows](${ticket}/<name>). `;
  const claude = owner === 'claude_code';
  const prototype = claude
    ? 'If a design question is best settled by seeing it, you may build a throwaway prototype (the prototype skill) outside the factory\'s worktrees; ' +
      'the Implementer cannot read it, so write what I chose into the Task file (structure, names, states). '
    : '';
  return (
    `${connection(owner)} Call guide. This conversation is for ticket ${ticket} in workspace ${workspace}.\n\n` +
    words +
    'Investigate it: read the repository with read_file and search, and grill me on it in rounds: number your questions, give your recommended answer to each, look facts up yourself, and write the Task file only after I confirm we agree. ' +
    `Write it with write_task (workspace "${workspace}", ticket "${ticket}"), replacing the skeleton ` +
    `.software-factory/${ticket}.md, with a ## Review brief for the reviewers, and show me the plan. ` +
    'Then tell me the Task file is ready; I start the job on the dashboard. ' +
    images +
    prototype +
    'You only plan: you do not start, review or approve jobs.'
  );
}

// Above this URL length, offer the message for copying instead.
export const MAX_CONVERSATION_URL = 7500;

// Keep in sync with CHATGPT_PREFILL_URL in web/core.ts, which checks outgoing links.
export const CHATGPT_PREFILL_URL = 'https://chatgpt.com/?q=';

export function conversationUrl(message: string): string {
  return `${CHATGPT_PREFILL_URL}${encodeURIComponent(message)}`;
}

export function resultConversation(workspace: string, ticket: string, owner: TicketOwner = 'chatgpt'): string {
  return (
    `${connection(owner)} Call guide. ` +
    `This conversation is about the result of ticket ${ticket} in workspace ${workspace}: its job waits for me. ` +
    `Read the Task file with read_file (workspace "${workspace}", path ".software-factory/${ticket}.md"), ` +
    `then the job's latest Report and reviews with read_job (workspace "${workspace}", ticket "${ticket}"). ` +
    'Tell me in a few lines what was built, what the reviewers found and what is open, then discuss with me what should change. ' +
    'When we agree, I give the Implementer the change myself. ' +
    'The Task file cannot be rewritten while the job is live. You do not start, review or approve jobs.'
  );
}

export const MAX_CHAT_LINK = 2048;

// Keep in sync with PLANNING_CLAUDE_LINK in web/core.ts.
const CLAUDE_SESSION_LINK = /^https:\/\/claude\.ai\/code\/[A-Za-z0-9_-]{1,128}$/;

// ChatGPT links are normalized. Claude session links must match the generated form after trimming.
export function planningChatUrl(text: string): string {
  const invalid = new FactoryError('invalid_chat_link', 'Only a https://chatgpt.com/ conversation link or a https://claude.ai/code/<session> link can be saved.');
  if (text.length > MAX_CHAT_LINK) {
    throw invalid;
  }
  const trimmed = text.trim();
  const url = URL.parse(trimmed);
  if (url !== null && url.protocol === 'https:' && url.hostname === 'chatgpt.com' && url.port === '' && url.username === '' && url.password === '' && url.href.length <= MAX_CHAT_LINK) {
    return url.href;
  }
  if (CLAUDE_SESSION_LINK.test(trimmed)) {
    return trimmed;
  }
  throw invalid;
}

export function storedChatUrl(text: string | null): string | null {
  if (text === null) {
    return null;
  }
  try {
    return planningChatUrl(text);
  } catch { // Invalid stored links read as absent.
    return null;
  }
}
