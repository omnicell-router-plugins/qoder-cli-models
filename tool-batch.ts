export interface AnnouncedTool {
  id: string;
  name: string;
  input: unknown;
}

export interface ClosedToolBatch {
  tools: AnnouncedTool[];
  text: string | null;
}

/**
 * Qoder emits one assistant message per tool_use block, and only the last
 * block carries `stop_reason: tool_use`. Arming the first block alone drops
 * the rest and leaves their handlers parked forever.
 */
export class ToolBatch {
  private tools: AnnouncedTool[] = [];
  private text: string | null = null;
  private emitted = new Set<string>();
  private readonly open = new Map<number, { id: string; name: string; json: string }>();

  /**
   * Streamed tool blocks. The CLI dispatches the handlers after these events,
   * so the batch has to be armed here, before the assistant snapshot is replayed.
   */
  observe(event: unknown): ClosedToolBatch | null {
    if (!event || typeof event !== 'object') return null;
    const row = event as Record<string, unknown>;
    if (row.type === 'content_block_start') {
      const block = row.content_block;
      if (!block || typeof block !== 'object') return null;
      const tool = block as Record<string, unknown>;
      if (tool.type !== 'tool_use' || typeof tool.id !== 'string' || typeof tool.name !== 'string') return null;
      const index = typeof row.index === 'number' ? row.index : this.open.size;
      this.open.set(index, { id: tool.id, name: tool.name, json: '' });
      return null;
    }
    if (row.type === 'content_block_delta') {
      const delta = row.delta;
      if (!delta || typeof delta !== 'object') return null;
      const piece = delta as Record<string, unknown>;
      if (piece.type !== 'input_json_delta' || typeof piece.partial_json !== 'string') return null;
      const index = typeof row.index === 'number' ? row.index : 0;
      const current = this.open.get(index);
      if (current) current.json += piece.partial_json;
      return null;
    }
    if (row.type === 'content_block_stop') {
      const index = typeof row.index === 'number' ? row.index : -1;
      const current = this.open.get(index);
      if (!current) return null;
      this.open.delete(index);
      let input: unknown = {};
      if (current.json) {
        try {
          input = JSON.parse(current.json);
        } catch {
          input = {};
        }
      }
      return this.add([{ id: current.id, name: current.name, input }], null, null);
    }
    const stop = streamStop(event);
    if (!stop) return null;
    return this.add([], null, stop);
  }

  /**
   * Append this assistant snapshot. Returns the closed batch once the turn
   * says it is done calling tools. The same tool id is kept once.
   */
  add(tools: AnnouncedTool[], text: string | null, stopReason: string | null): ClosedToolBatch | null {
    for (const tool of tools) {
      if (!tool.id || !tool.name) continue;
      if (this.emitted.has(tool.id) || this.tools.some((seen) => seen.id === tool.id)) continue;
      this.tools.push(tool);
    }
    const extra = text?.trim();
    if (extra) this.text = this.text ? `${this.text}\n\n${extra}` : extra;
    if (!isToolStop(stopReason)) return null;
    return this.take();
  }

  /** The model turn ended before a stop_reason closed the batch. */
  take(): ClosedToolBatch | null {
    if (this.tools.length === 0) return null;
    const tools = this.tools;
    const text = this.text;
    this.tools = [];
    this.text = null;
    for (const tool of tools) this.emitted.add(tool.id);
    return { tools, text };
  }
}

export function isToolStop(stopReason: string | null): boolean {
  return stopReason === 'tool_use' || stopReason === 'end_turn';
}

export function assistantStop(message: unknown): string | null {
  if (!message || typeof message !== 'object') return null;
  const row = message as Record<string, unknown>;
  const inner = row.message;
  const nested = inner && typeof inner === 'object' ? (inner as Record<string, unknown>).stop_reason : undefined;
  const stop = typeof nested === 'string' ? nested : row.stop_reason;
  return typeof stop === 'string' && stop ? stop : null;
}

/** `message_delta` is where a stream often stamps stop_reason. */
export function streamStop(event: unknown): string | null {
  if (!event || typeof event !== 'object') return null;
  const row = event as Record<string, unknown>;
  if (row.type !== 'message_delta') return null;
  const delta = row.delta;
  if (!delta || typeof delta !== 'object') return null;
  const stop = (delta as Record<string, unknown>).stop_reason;
  return typeof stop === 'string' && stop ? stop : null;
}
