import type { ChatMessage, ChatMessageContentPart, Tool, Usage } from '../../backend/src/types/openai.js';
import { BridgeInputError } from './errors.js';
import type { BridgeTool, StepDelta } from './session.js';

/** Flatten a chat content field to text. Non-text parts are refused — dropping them would change the prompt. */
export function messageText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = content as ChatMessageContentPart[];
  const foreign = parts.find((part) => part.type !== 'text');
  if (foreign) {
    throw new BridgeInputError(
      `qoder-cli forwards text only; a ${foreign.type} content part cannot be sent to qodercli`,
    );
  }
  return parts.map((part) => part.text ?? '').join('\n\n');
}

/** Leading system/developer run, joined the same way the gateway joins system blocks. */
export function systemText(messages: ChatMessage[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role !== 'system' && message.role !== 'developer') break;
    const text = messageText(message.content).trim();
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

export function bridgeTools(tools: Tool[] | undefined): BridgeTool[] {
  if (!tools?.length) return [];
  return tools
    .filter((tool) => tool.type === 'function' && tool.function?.name)
    .map((tool) => ({
      name: tool.function.name,
      ...(tool.function.description ? { description: tool.function.description } : {}),
      parameters: tool.function.parameters ?? {},
    }));
}

/** Session identity. A tool-list or system change means the Qoder session must be opened again. */
export function fingerprint(model: string, system: string, tools: BridgeTool[]): string {
  const norm = tools
    .map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? {},
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify({ model, system, tools: norm });
}

export type TurnAction =
  | { type: 'user'; text: string }
  | { type: 'tools'; results: { id: string; content: string; isError: boolean }[] }
  | { type: 'error'; message: string };

/**
 * Text for a Qoder session that has no transcript of its own. A single user
 * message stays verbatim. A longer client transcript is included, because
 * opening on the last line alone would drop the conversation the client sent.
 */
export function seedPrompt(messages: ChatMessage[]): string {
  const turns = messages.filter((message) => message.role !== 'system' && message.role !== 'developer');
  const only = turns[0];
  if (turns.length === 1 && only?.role === 'user') return messageText(only.content);
  const blocks: string[] = [];
  for (const message of turns) {
    if (message.role === 'user') {
      blocks.push(`User:\n${messageText(message.content)}`);
      continue;
    }
    if (message.role === 'assistant') {
      const text = messageText(message.content).trim();
      const calls = (message.tool_calls ?? [])
        .map((call) => `${call.function.name} ${call.function.arguments}`)
        .join('\n');
      const body = [text, calls].filter((part) => part.length > 0).join('\n');
      if (body) blocks.push(`Assistant:\n${body}`);
      continue;
    }
    if (message.role === 'tool') blocks.push(`Tool result:\n${messageText(message.content)}`);
  }
  return blocks.join('\n\n');
}

/**
 * What this HTTP request contributes to an already-open Qoder session.
 * Pending tool calls must be answered in full. Otherwise only the latest
 * user message is forwarded — the Qoder transcript already holds the earlier turns.
 */
export function decideTurn(messages: ChatMessage[], pendingIds: readonly string[]): TurnAction {
  if (pendingIds.length > 0) {
    const pending = new Set(pendingIds);
    const results: { id: string; content: string; isError: boolean }[] = [];
    for (const message of messages) {
      if (message.role !== 'tool' || !message.tool_call_id || !pending.has(message.tool_call_id)) continue;
      results.push({ id: message.tool_call_id, content: messageText(message.content), isError: false });
      pending.delete(message.tool_call_id);
    }
    if (results.length === 0) {
      return { type: 'error', message: 'Qoder is waiting for tool results; this request has none of them' };
    }
    if (pending.size > 0) {
      return { type: 'error', message: `missing tool results: ${[...pending].join(', ')}` };
    }
    return { type: 'tools', results };
  }

  let last: ChatMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role === 'system' || message.role === 'developer') continue;
    last = message;
    break;
  }
  if (!last || last.role !== 'user') {
    return {
      type: 'error',
      message: 'qoder-cli is idle and this request has no new user message to forward',
    };
  }
  return { type: 'user', text: messageText(last.content) };
}

/** Anthropic-shaped usage (cache read is separate from input) → OpenAI chat usage. */
export function usageFromSdk(usage: {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
} | undefined): Usage | undefined {
  if (!usage) return undefined;
  const cached = num(usage.cache_read_input_tokens);
  const created = num(usage.cache_creation_input_tokens);
  const prompt = num(usage.input_tokens) + cached + created;
  const completion = num(usage.output_tokens);
  // This CLI build can attach an all-zero usage skeleton. Reporting it would
  // book the call as free.
  if (prompt === 0 && completion === 0) return undefined;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cached },
  };
}

function num(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Anthropic `content_block_delta` from an SDK `stream_event`. Other blocks are not client text. */
export function partialDelta(event: unknown): StepDelta | null {
  if (!event || typeof event !== 'object') return null;
  const row = event as Record<string, unknown>;
  if (row.type !== 'content_block_delta') return null;
  const delta = row.delta;
  if (!delta || typeof delta !== 'object') return null;
  const piece = delta as Record<string, unknown>;
  if (piece.type === 'text_delta' && typeof piece.text === 'string' && piece.text) return { kind: 'text', text: piece.text };
  if (piece.type === 'thinking_delta' && typeof piece.thinking === 'string' && piece.thinking) {
    return { kind: 'reasoning', text: piece.thinking };
  }
  return null;
}

/** Assistant message content → the text the client should see and the tool_use blocks, in order. */
export function readAssistantContent(content: unknown): {
  text: string;
  tools: { id: string; name: string; input: unknown }[];
} {
  if (typeof content === 'string') return { text: content, tools: [] };
  if (!Array.isArray(content)) return { text: '', tools: [] };
  let text = '';
  const tools: { id: string; name: string; input: unknown }[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const row = block as Record<string, unknown>;
    if (row.type === 'text' && typeof row.text === 'string') text += (text ? '\n\n' : '') + row.text;
    if (row.type === 'tool_use' && typeof row.name === 'string' && row.name) {
      const id = typeof row.id === 'string' && row.id ? row.id : crypto.randomUUID();
      tools.push({ id, name: row.name, input: row.input ?? {} });
    }
  }
  return { text, tools };
}
