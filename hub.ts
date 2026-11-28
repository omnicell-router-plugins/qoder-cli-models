import { createHash } from 'node:crypto';
import type { ChatMessage, Tool } from '../../backend/src/types/openai.js';
import { BridgeInputError, BridgeTimeoutError } from './errors.js';
import { bridgeTools, decideTurn, fingerprint, seedPrompt, systemText } from './messages.js';
import type { BridgeRegion } from './cli-path.js';
import type { SessionMap } from './session-map.js';
import type { BridgeContent, BridgeSession, BridgeStep, SessionOpener, StepDelta, ToolResultInput } from './session.js';

/**
 * A live query is a cache over the persisted Qoder id, not a lease: closing it
 * loses no transcript, because the next request resumes the stored UUID.
 */
const LIVE_IDLE_MS = 30 * 60_000;
const LIVE_SLOT_LIMIT = 256;

interface Slot {
  fingerprint: string;
  session: BridgeSession;
  lastUsed: number;
  idle?: ReturnType<typeof setTimeout>;
  /** Signature of the request that produced `lastStep`, so a client retry replays it. */
  lastRequest?: string;
  lastStep?: BridgeStep;
}

export interface HubOptions {
  cwd: string;
  region?: BridgeRegion;
  cliPath?: string;
  timeoutMs: number;
  /** Survives a gateway restart. Absent in tests that only exercise the live slot. */
  sessionMap?: SessionMap;
  /** Idle lifetime of a live query in ms. Defaults to LIVE_IDLE_MS; 0 disables eviction. */
  idleMs?: number;
  /** Cap on live queries. Defaults to LIVE_SLOT_LIMIT; 0 disables the cap. */
  maxSlots?: number;
}

/**
 * One OCR session → one Qoder session. Requests for the same key run one at
 * a time. The live query is the in-process binding; `sessionMap` records the
 * Qoder UUID so the next process resumes that transcript and sends only the
 * new user message. A fingerprint change closes the live query and reopens
 * from the persisted id, unless a client tool call is still parked — that
 * call can only be settled by the live query that owns it.
 *
 * A user turn (or an incomplete tool-result set) arriving over parked calls
 * means the harness aborted or interjected: the binding is dropped and this
 * request seeds a fresh session from its own messages. Tool results that
 * arrive after such a rebuild are handed to the new query as context rather
 * than failing. A byte-identical repeat of the previous request replays its
 * step, so a retry is never pushed into the transcript twice.
 */
export class SessionHub {
  private readonly slots = new Map<string, Slot>();
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly active = new Set<string>();

  constructor(
    private readonly opener: SessionOpener,
    private readonly options: () => HubOptions,
  ) {}

  handle(
    sessionId: string,
    messages: ChatMessage[],
    tools: Tool[] | undefined,
    model: string,
    onDelta?: (delta: StepDelta) => void,
  ): Promise<BridgeStep> {
    const id = sessionId.trim();
    if (!id) throw new BridgeInputError('qoder-cli needs an OCR session id; this request has none');
    const region = this.options().region ?? 'intl';
    const key = `${region}:${id}`;
    const upstream = model.trim();
    if (!upstream) throw new BridgeInputError('qoder-cli needs model.upstreamModel');
    return this.exclusive(key, () => this.step(key, messages, tools, upstream, onDelta));
  }

  private async step(
    key: string,
    messages: ChatMessage[],
    tools: Tool[] | undefined,
    model: string,
    onDelta?: (delta: StepDelta) => void,
  ): Promise<BridgeStep> {
    const declared = bridgeTools(tools);
    const system = systemText(messages);
    const fp = fingerprint(model, system, declared);
    const signature = requestSignature(fp, messages);
    let slot = this.slots.get(key);

    // A client that retries a request whose response it lost must not push the
    // same user message (or tool results) into the transcript a second time.
    if (slot?.lastStep && slot.lastRequest === signature) {
      this.touch(key, slot);
      return slot.lastStep;
    }

    // A harness that aborts a turn (Esc / stop) or interjects never answers the
    // tool calls Qoder already handed back, and it cannot resume a query parked
    // inside those handlers. The client transcript is the only truth left, so
    // rebuild the session from it instead of failing every later turn.
    if (slot && abandonedTurn(messages, slot.session.pendingIds())) {
      await this.discard(key, slot);
      slot = undefined;
    }

    // A system/tool/model change reopens the transcript — but only when no
    // client call is parked. With one parked, the changed schemas cannot
    // settle it, so keep the live query; it is the only owner of that call id.
    if (slot && slot.fingerprint !== fp && slot.session.pendingIds().length === 0) {
      await this.dropSlot(key, slot);
      slot = undefined;
    }

    const opts = this.options();
    const pending = slot?.session.pendingIds() ?? [];
    const action = decideTurn(messages, pending);
    // Nothing new to send and no replayable step: a request that only repeats
    // the transcript it already answered. A live slot has no step for it.
    if (action.type === 'error') throw new BridgeInputError(action.message);
    const userTurn = action.type === 'user' ? action : undefined;

    if (!slot) {
      // Results with no live query belong to a transcript a previous process
      // left parked. Resuming it would replay the same wait, so the binding is
      // dropped and the results are part of the seeded transcript instead.
      const resumable = userTurn && userTurn.stale.length === 0 && !unansweredCalls(messages);
      const resume = resumable ? opts.sessionMap?.resumeId(key) : undefined;
      if (!resume) opts.sessionMap?.forget(key);
      const base = {
        model,
        system,
        tools: declared,
        cwd: opts.cwd,
        region: opts.region ?? 'intl',
        ...(opts.cliPath ? { cliPath: opts.cliPath } : {}),
      };
      let acceptBind = true;
      const opened = await this.opener.open({
        ...base,
        firstUser: resume && userTurn ? (userTurn.blocks ?? userTurn.text) : seedPrompt(messages),
        ...(resume ? { resume } : {}),
        ...(opts.sessionMap
          ? { onQoderSessionId: (id: string) => { if (acceptBind) opts.sessionMap?.bind(key, id, fp); } }
          : {}),
      });
      slot = { fingerprint: fp, session: opened.session, lastUsed: Date.now() };
      this.slots.set(key, slot);
      this.touch(key, slot);
      this.enforceLimit();
      try {
        return await this.record(key, slot, signature, opened.first, opts.timeoutMs, onDelta);
      } catch (err) {
        // A rejected resume has no transcript. Continuing that id would be an
        // empty session. Drop it and seed from the messages the client still sent.
        if (!(resume && isStaleResume(err))) throw err;
        acceptBind = false;
        opts.sessionMap?.forget(key);
        this.release(key, slot);
        const seeded = await this.opener.open({
          ...base,
          firstUser: seedPrompt(messages),
          ...(opts.sessionMap
            ? { onQoderSessionId: (id: string) => opts.sessionMap?.bind(key, id, fp) }
            : {}),
        });
        slot = { fingerprint: fp, session: seeded.session, lastUsed: Date.now() };
        this.slots.set(key, slot);
        this.touch(key, slot);
        this.enforceLimit();
        return this.record(key, slot, signature, seeded.first, opts.timeoutMs, onDelta);
      }
    }

    const live = slot;
    const pendingStep = action.type === 'tools'
      ? live.session.settleTools(action.results)
      : live.session.pushUser(
          action.type === 'user'
            ? withStale(action.stale, action.blocks ?? action.text)
            : staleText(action.results),
        );
    const step = await this.awaitStep(pendingStep, opts.timeoutMs, live.session, onDelta);
    live.lastRequest = signature;
    live.lastStep = step;
    this.touch(key, live);
    return step;
  }

  /** Await one step and remember it as the replayable answer for this request. */
  private async record(
    key: string,
    slot: Slot,
    signature: string,
    step: Promise<BridgeStep>,
    timeoutMs: number,
    onDelta?: (delta: StepDelta) => void,
  ): Promise<BridgeStep> {
    const value = await this.awaitStep(step, timeoutMs, slot.session, onDelta);
    slot.lastRequest = signature;
    slot.lastStep = value;
    this.touch(key, slot);
    return value;
  }

  private async awaitStep(
    step: Promise<BridgeStep>,
    timeoutMs: number,
    session: BridgeSession,
    onDelta?: (delta: StepDelta) => void,
  ): Promise<BridgeStep> {
    session.setDeltaListener(onDelta ?? null);
    try {
      return await withTimeout(step, timeoutMs, () => session.interrupt());
    } catch (err) {
      // A timed-out or broken live query is not reusable. The persisted Qoder
      // id stays, so the next user message resumes the transcript. An input
      // error leaves the live query where it is; a resume the CLI rejects is
      // forgotten by the caller.
      if (err instanceof BridgeInputError) throw err;
      this.drop(session);
      throw err;
    } finally {
      session.setDeltaListener(null);
    }
  }

  private drop(session: BridgeSession): void {
    for (const [key, slot] of this.slots) {
      if (slot.session === session) void this.dropSlot(key, slot);
    }
  }

  /** Release a live query but keep its persisted id: the transcript is still resumable. */
  private async dropSlot(key: string, slot: Slot): Promise<void> {
    this.release(key, slot);
    await slot.session.close().catch(() => undefined);
  }

  /** Release a live query and its binding: it is parked on results that will never come. */
  private async discard(key: string, slot: Slot): Promise<void> {
    this.release(key, slot);
    this.options().sessionMap?.forget(key);
    await slot.session.close().catch(() => undefined);
  }

  private release(key: string, slot: Slot): void {
    if (this.slots.get(key) !== slot) return;
    this.slots.delete(key);
    if (slot.idle) {
      clearTimeout(slot.idle);
      slot.idle = undefined;
    }
  }

  private touch(key: string, slot: Slot): void {
    slot.lastUsed = Date.now();
    if (slot.idle) clearTimeout(slot.idle);
    const idleMs = this.options().idleMs ?? LIVE_IDLE_MS;
    if (!(idleMs > 0)) return;
    const timer = setTimeout(() => {
      slot.idle = undefined;
      if (this.slots.get(key) !== slot) return;
      // A parked call still has a result coming, and a step in flight is not
      // ours to abandon; both keep the query alive until the next check.
      if (this.active.has(key) || slot.session.pendingIds().length > 0) {
        this.touch(key, slot);
        return;
      }
      void this.dropSlot(key, slot);
    }, idleMs);
    (timer as { unref?: () => void }).unref?.();
    slot.idle = timer;
  }

  /** Evict the least recently used live queries. A running step is never dropped. */
  private enforceLimit(): void {
    const limit = this.options().maxSlots ?? LIVE_SLOT_LIMIT;
    if (!(limit > 0) || this.slots.size <= limit) return;
    const evictable = [...this.slots.entries()]
      .filter(([key]) => !this.active.has(key))
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    // Idle queries go first. A parked one is still safe to drop: its next
    // request is seeded from the client transcript instead of resuming the
    // parked wait (see `unansweredCalls`), so the cap stays a hard bound.
    const ordered = [
      ...evictable.filter(([, slot]) => slot.session.pendingIds().length === 0),
      ...evictable.filter(([, slot]) => slot.session.pendingIds().length > 0),
    ];
    for (const [key, slot] of ordered) {
      if (this.slots.size <= limit) break;
      void this.dropSlot(key, slot);
    }
  }

  private exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const run = prev.then(() => this.runActive(key, fn), () => this.runActive(key, fn));
    const tail = run.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return run;
  }

  private async runActive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    this.active.add(key);
    try {
      return await fn();
    } finally {
      this.active.delete(key);
    }
  }
}

/**
 * True when this request cannot be delivered to the query parked on its tool
 * calls: a new user turn (abort or interjection), a partial result set, or
 * results carrying a queued user message. A pure settle is the only shape a
 * parked query can consume.
 */
function abandonedTurn(messages: ChatMessage[], pending: readonly string[]): boolean {
  if (pending.length === 0) return false;
  const action = decideTurn(messages, pending);
  return action.type !== 'tools' || action.text !== undefined;
}

/**
 * True when the last assistant turn called tools the client transcript never
 * answered — an aborted or interjected turn. A persisted Qoder id for that
 * transcript is parked inside those handlers, so resuming it replays the wait.
 */
function unansweredCalls(messages: ChatMessage[]): boolean {
  const answered = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === 'tool') {
      if (message.tool_call_id) answered.add(message.tool_call_id);
      continue;
    }
    if (message.role === 'assistant') {
      return (message.tool_calls ?? []).some((call) => !answered.has(call.id));
    }
  }
  return false;
}

/** Request identity for replay. A retry repeats every message byte for byte. */
function requestSignature(fingerprint: string, messages: ChatMessage[]): string {
  return createHash('sha256').update(fingerprint).update('\n').update(JSON.stringify(messages)).digest('hex');
}

/** Results that arrived after a rebuild, as context for the next Qoder turn. */
function staleText(results: ToolResultInput[]): string {
  const lines = results.map((result) => `[${result.id}]${result.isError ? ' (error)' : ''} ${result.content}`);
  return `Tool results returned after that turn was interrupted:\n${lines.join('\n')}`;
}

function withStale(stale: ToolResultInput[], content: BridgeContent): BridgeContent {
  if (stale.length === 0) return content;
  const prefix = staleText(stale);
  return typeof content === 'string' ? `${prefix}\n\n${content}` : [{ type: 'text', text: prefix }, ...content];
}

function isStaleResume(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /resume|session/i.test(err.message) && /not found|unknown|missing|reject|invalid|no such|failed/i.test(err.message);
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  if (!(ms > 0)) return p;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try {
        onTimeout();
      } catch {
        /* the timer still wins if interrupt itself throws */
      }
      finish(() => reject(new BridgeTimeoutError(`qoder-cli timed out after ${ms}ms`)));
    }, ms);
    p.then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
}