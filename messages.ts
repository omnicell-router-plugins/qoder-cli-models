import type { ChatMessage, ChatMessageContentPart, Tool, Usage } from '../../backend/src/types/openai.js';
import { BridgeInputError } from './errors.js';
import type { BridgeBlock, BridgeContent, BridgeImageSource, BridgeTool, StepDelta, ToolResultInput } from './session.js';

/**
 * Flatten a chat content field that must be text (system, assistant, tool).
 * A non-text part is refused — dropping it would change the prompt. User turns
 * go through {@link userContent}, which also carries images.
 */
export function messageText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = content as ChatMessageContentPart[];
  const foreign = parts.find((part) => part.type !== 'text');
  if (foreign) {
    throw new BridgeInputError(
      `qoder-cli expects a text-only ${foreign.type} content part here; only a user turn can carry an image`,
    );
  }
  return parts.map((part) => part.text ?? '').join('\n\n');
}

/**
 * A user turn as the SDK accepts it: text + image blocks in client order.
 * Returns a plain string while the turn is text-only (legacy call sites and
 * their logs stay byte-identical) and blocks as soon as one image is present.
 * Unsupported parts are refused, never dropped (prompt integrity).
 */
export function userContent(content: ChatMessage['content']): BridgeContent {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const blocks: BridgeBlock[] = [];
  let hasImage = false;
  for (const part of content as ChatMessageContentPart[]) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text ?? '' });
      continue;
    }
    if (part.type === 'image_url') {
      blocks.push(imageBlock(part.image_url?.url));
      hasImage = true;
      continue;
    }
    throw new BridgeInputError(
      `qoder-cli cannot forward a ${part.type} content part; a user turn accepts text and image_url only`,
    );
  }
  if (hasImage) return blocks;
  return blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n\n');
}

/** Visible text of a user turn. Image blocks contribute nothing. */
export function contentText(content: BridgeContent): string {
  if (typeof content === 'string') return content;
  return content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n');
}

/**
 * OpenAI `image_url` → the SDK's Claude-compatible image block. A base64 data
 * URL becomes `{type:'base64'}`, an http(s) URL becomes `{type:'url'}`; anything
 * else is refused because the CLI has no representation for it.
 */
function imageBlock(url: string | undefined): { type: 'image'; source: BridgeImageSource } {
  if (!url) throw new BridgeInputError('qoder-cli received an image_url part with no url');
  if (url.startsWith('data:')) {
    const match = /^data:([^;,]+);base64,(.*)$/su.exec(url);
    if (!match) {
      throw new BridgeInputError('qoder-cli cannot forward this image data URL; only base64 image data URLs are supported');
    }
    return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
  }
  if (/^https?:\/\//iu.test(url)) return { type: 'image', source: { type: 'url', url } };
  throw new BridgeInputError('qoder-cli cannot forward this image_url; only http(s) URLs and base64 data URLs are supported');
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
  | { type: 'user'; text: string; blocks?: BridgeBlock[]; stale: ToolResultInput[] }
  /** `text` is a user message queued in the same request as the results (an interjection). */
  | { type: 'tools'; results: ToolResultInput[]; text?: string; blocks?: BridgeBlock[] }
  | { type: 'stale-tools'; results: ToolResultInput[] }
  | { type: 'error'; message: string };

/**
 * Text for a Qoder session that has no transcript of its own. A single user
 * message stays verbatim. A longer client transcript is included, because
 * opening on the last line alone would drop the conversation the client sent.
 * Tool calls and their results keep their ids so the model can pair them.
 */
export function seedPrompt(messages: ChatMessage[]): BridgeContent {
  const turns = messages.filter((message) => message.role !== 'system' && message.role !== 'developer');
  const only = turns[0];
  if (turns.length === 1 && only?.role === 'user') return userContent(only.content);
  const blocks: BridgeBlock[] = [];
  for (const message of turns) {
    if (message.role === 'user') {
      const content = userContent(message.content);
      blocks.push({ type: 'text', text: `User:\n${contentText(content)}` });
      if (typeof content !== 'string') {
        for (const block of content) if (block.type === 'image') blocks.push(block);
      }
      continue;
    }
    if (message.role === 'assistant') {
      const text = messageText(message.content).trim();
      const calls = (message.tool_calls ?? [])
        .map((call) => `${call.id ? `[${call.id}] ` : ''}${call.function.name} ${call.function.arguments}`)
        .join('\n');
      const body = [text, calls].filter((part) => part.length > 0).join('\n');
      if (body) blocks.push({ type: 'text', text: `Assistant:\n${body}` });
      continue;
    }
    if (message.role === 'tool') {
      const id = message.tool_call_id ? `[${message.tool_call_id}] ` : '';
      const mark = isErrorResult(message) ? '(error) ' : '';
      blocks.push({ type: 'text', text: `Tool result:\n${id}${mark}${messageText(message.content)}` });
    }
  }
  if (blocks.some((block) => block.type === 'image')) return blocks;
  return blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n\n');
}

/**
 * What this HTTP request contributes to an already-open Qoder session.
 * Pending tool calls must be answered in full. Otherwise only the latest
 * user message is forwarded — the Qoder transcript already holds the earlier
 * turns. Tool results with nothing parked belong to a turn this session never
 * owned; they are reported so the caller can hand them over as context.
 */
export function decideTurn(messages: ChatMessage[], pendingIds: readonly string[]): TurnAction {
  if (pendingIds.length > 0) {
    const pending = new Set(pendingIds);
    const results: ToolResultInput[] = [];
    for (const message of messages) {
      if (message.role !== 'tool' || !message.tool_call_id || !pending.has(message.tool_call_id)) continue;
      results.push(toolResult(message));
      pending.delete(message.tool_call_id);
    }
    if (results.length === 0) {
      return { type: 'error', message: 'Qoder is waiting for tool results; this request has none of them' };
    }
    if (pending.size > 0) {
      return { type: 'error', message: `missing tool results: ${[...pending].join(', ')}` };
    }
    // Results and a fresh user turn in one request: the harness queued an
    // interjection. The caller cannot hand that text to a query that is still
    // finishing the tool cycle, so it rebuilds from the client transcript.
    const content = lastUserContent(messages);
    return content === undefined
      ? { type: 'tools', results }
      : {
          type: 'tools',
          results,
          text: contentText(content),
          ...(typeof content === 'string' ? {} : { blocks: content }),
        };
  }

  const tail = trailingConversation(messages);
  const last = tail.at(-1);
  if (!last) {
    return {
      type: 'error',
      message: 'qoder-cli is idle and this request has no new user message to forward',
    };
  }
  const stale = tail.filter((message) => message.role === 'tool').map(toolResult);
  if (last.role === 'user') {
    const content = userContent(last.content);
    return {
      type: 'user',
      text: contentText(content),
      ...(typeof content === 'string' ? {} : { blocks: content }),
      stale,
    };
  }
  if (last.role === 'tool') return { type: 'stale-tools', results: stale };
  return {
    type: 'error',
    message: 'qoder-cli is idle and this request has no new user message to forward',
  };
}

/** The contiguous run of user/tool messages after the last assistant message. */
function trailingConversation(messages: ChatMessage[]): ChatMessage[] {
  const tail: ChatMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role === 'system' || message.role === 'developer') continue;
    if (message.role !== 'user' && message.role !== 'tool') break;
    tail.unshift(message);
  }
  return tail;
}

function lastUserContent(messages: ChatMessage[]): BridgeContent | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role === 'system' || message.role === 'developer') continue;
    return message.role === 'user' ? userContent(message.content) : undefined;
  }
  return undefined;
}

function toolResult(message: ChatMessage): ToolResultInput {
  return {
    id: message.tool_call_id ?? '',
    content: messageText(message.content),
    isError: isErrorResult(message),
  };
}

/**
 * The chat wire has no `is_error` field, but an IR conversion that carries one
 * must not be flattened back to success. Read it if a carrier extension left it.
 */
function isErrorResult(message: ChatMessage): boolean {
  return (message as { is_error?: unknown }).is_error === true;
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
