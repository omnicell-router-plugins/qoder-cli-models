import { BridgeInputError } from './errors.js';
import type { BridgeToolCall } from './session.js';

export interface ArmedTools {
  text: string | null;
  calls: BridgeToolCall[];
}

interface ExpectedCall {
  id: string;
  name: string;
  input: unknown;
}

interface ParkedHandler {
  name: string;
  resolve: (result: ToolHandlerResult) => void;
}

interface Slot {
  id: string;
  name: string;
  input: unknown;
  delivered: boolean;
  settled: boolean;
  handlerName: string | null;
  resolve: ((result: ToolHandlerResult) => void) | null;
  result: ToolHandlerResult | null;
}

export interface ToolHandlerResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/**
 * Pairs model `tool_use` blocks with the in-process MCP handlers the CLI
 * invokes for them. The CLI asks for those handlers one at a time and will
 * not ask for the next until the previous promise resolves, so the step is
 * handed to the calling harness as soon as the turn's tool list is closed. A
 * result that arrives before its handler is stored and resolved when the
 * handler enters. A CLI builtin in the same batch is not handed to the client
 * and does not borrow another tool's handler.
 */
export class ToolLatch {
  private slots: Slot[] = [];
  private text: string | null = null;
  /** Tool names the calling harness declared. Null means every armed call is the client's. */
  private owned: Set<string> | null = null;
  private open = false;
  private unmatched: ParkedHandler[] = [];
  private ready: ((armed: ArmedTools) => void) | null = null;

  onReady(cb: (armed: ArmedTools) => void): void {
    this.ready = cb;
  }

  /** True while a client tool_use has been announced and not handed over yet. */
  isWaitingForHandlers(): boolean {
    return this.slots.some((slot) => !slot.delivered && this.isOwned(slot.name));
  }

  /**
   * The CLI finished a tool_use without entering our handler. A client call
   * stays armed. A builtin-only batch is dropped so the assistant text can be
   * the step. Returns false when a delivered call or a waiting handler must
   * be kept.
   */
  abandonUnstarted(): boolean {
    if (this.unmatched.length > 0) return false;
    if (this.pendingIds().length > 0) return false;
    // A result stored for a handler that has not entered yet still belongs to this turn.
    if (this.slots.some((slot) => slot.result !== null)) return false;
    if (this.slots.some((slot) => !slot.delivered && this.isOwned(slot.name))) return false;
    this.slots = [];
    this.text = null;
    this.owned = null;
    this.open = false;
    return true;
  }

  pendingIds(): string[] {
    return this.slots.filter((slot) => slot.delivered && !slot.settled).map((slot) => slot.id);
  }

  /**
   * The model turn is over, so nothing still held here can reach the client
   * anymore: a handler whose call was never announced, a result stored for a
   * handler that never entered, or a call the harness will never answer. Left
   * alone they park the session — and every request queued behind it — until
   * the step timeout. Release them with an error and forget the batch.
   */
  dropTurnState(err: Error): void {
    this.failParked(err);
    this.slots = [];
    this.text = null;
    this.owned = null;
    this.open = false;
  }

  arm(tools: ExpectedCall[], text: string | null, ownedNames?: ReadonlySet<string>): void {
    if (!this.open) {
      if (tools.length === 0) return;
      this.open = true;
      this.text = text?.trim() ? text : null;
      this.owned = ownedNames ? new Set(ownedNames) : null;
    } else if (text?.trim() && !this.text) {
      this.text = text.trim();
    }
    for (const tool of tools) {
      if (this.slots.some((slot) => slot.id === tool.id)) continue;
      this.slots.push({
        id: tool.id,
        name: tool.name,
        input: tool.input,
        delivered: false,
        settled: false,
        handlerName: null,
        resolve: null,
        result: null,
      });
    }
    this.bind();
    this.release();
  }

  /** Entered by the SDK `tool()` handler. Resolves when the client's result is stored. */
  call(name: string): Promise<ToolHandlerResult> {
    return new Promise((resolve) => {
      const slot = this.slots.find((item) =>
        item.delivered && item.resolve === null && namesMatch(item.name, name) && (item.result !== null || !item.settled));
      if (slot?.result) {
        const result = slot.result;
        slot.result = null;
        resolve(result);
        return;
      }
      if (slot && !slot.settled) {
        slot.resolve = resolve;
        slot.handlerName = name;
        return;
      }
      this.unmatched.push({ name, resolve });
      this.bind();
    });
  }

  settle(id: string, text: string, isError: boolean): void {
    const slot = this.slots.find((item) => item.id === id && item.delivered && !item.settled);
    if (!slot) throw new BridgeInputError(`unknown tool call ${id}`);
    slot.settled = true;
    const result: ToolHandlerResult = { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
    if (slot.resolve) {
      const resolve = slot.resolve;
      slot.resolve = null;
      resolve(result);
      return;
    }
    slot.result = result;
  }

  /** Handlers that have not been handed to the client yet. Already-delivered calls stay. */
  failUnarmed(err: Error): void {
    const failed = this.unmatched.splice(0);
    // A handler can be bound to a call that was never released to the client
    // (a builtin the deny list missed, or a call from a turn the harness never
    // saw). Dropping the slot without resolving it leaves the CLI — and the
    // turn — parked on a promise nobody will settle.
    const dropped = this.slots.filter((slot) => !slot.delivered);
    this.slots = this.slots.filter((slot) => slot.delivered);
    this.text = null;
    if (this.slots.length === 0) {
      this.owned = null;
      this.open = false;
    }
    for (const handler of failed) handler.resolve(errorResult(err));
    for (const slot of dropped) {
      const resolve = slot.resolve;
      slot.resolve = null;
      slot.result = null;
      resolve?.(errorResult(err));
    }
  }

  failParked(err: Error): void {
    this.failUnarmed(err);
    for (const slot of this.slots) {
      if (slot.settled) continue;
      slot.settled = true;
      const resolve = slot.resolve;
      slot.resolve = null;
      slot.result = null;
      resolve?.(errorResult(err));
    }
  }

  private bind(): void {
    const rest: ParkedHandler[] = [];
    for (const handler of this.unmatched) {
      const slot = this.slots.find((item) =>
        namesMatch(item.name, handler.name) && item.resolve === null && item.result === null && !item.settled);
      if (!slot) {
        rest.push(handler);
        continue;
      }
      slot.resolve = handler.resolve;
      slot.handlerName = handler.name;
    }
    this.unmatched = rest;
  }

  private release(): void {
    const fresh = this.slots.filter((slot) => !slot.delivered && this.isOwned(slot.name));
    if (fresh.length === 0) return;
    for (const slot of fresh) slot.delivered = true;
    const text = this.text;
    this.text = null;
    this.ready?.({
      text,
      calls: fresh.map((slot) => ({
        id: slot.id,
        name: slot.handlerName || clientName(slot.name, this.owned),
        arguments: argsJson(slot.input),
      })),
    });
  }

  private isOwned(name: string): boolean {
    if (!this.owned) return true;
    return [...this.owned].some((declared) => namesMatch(name, declared));
  }
}

function errorResult(err: Error): ToolHandlerResult {
  return { content: [{ type: 'text', text: err.message }], isError: true };
}

function namesMatch(expected: string, handler: string): boolean {
  if (expected === handler) return true;
  const left = stripMcpServer(expected);
  const right = stripMcpServer(handler);
  return left === handler || right === expected || left === right;
}

/** Drop one CLI server prefix (`mcp__<server>__`). The rest of the name is the harness tool, even when that name itself contains `__`. */
function stripMcpServer(name: string): string {
  const parts = name.split('__');
  if (parts.length >= 3 && parts[0] === 'mcp') return parts.slice(2).join('__');
  return name;
}

function clientName(name: string, owned: Set<string> | null): string {
  if (owned) {
    for (const declared of owned) {
      if (namesMatch(name, declared)) return declared;
    }
  }
  return stripMcpServer(name);
}

function argsJson(input: unknown): string {
  const inner = unwrapToolArgs(input);
  if (typeof inner === 'string') return inner;
  return JSON.stringify(inner ?? {});
}

/** Some CLI builds wrap the MCP call as `{toolName, arguments}` inside tool_use.input. */
function unwrapToolArgs(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const row = input as Record<string, unknown>;
  if (typeof row.toolName === 'string' && row.arguments && typeof row.arguments === 'object') return row.arguments;
  return input;
}
