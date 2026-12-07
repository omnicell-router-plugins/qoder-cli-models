import { createHash } from 'node:crypto';
import type { ChatMessage, Tool } from '../../backend/src/types/openai.js';
import { BridgeInputError, BridgeTimeoutError } from './errors.js';
import { credentialFor } from './credential.js';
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
/**
 * How long a step may go without a single SDK frame before it is treated as
 * wedged. A working turn keeps producing `stream_event` frames — text,
 * reasoning, tool-input JSON — so silence means the CLI is not going to
 * answer. Without this, a lost `result` frame parks the session (and every
 * request queued behind it) for the whole provider timeout.
 */
const STEP_IDLE_TIMEOUT_MS = 3 * 60_000;

interface Slot {
  fingerprint: string;
  /** Account whose credentials opened this query. */
  account?: string;
  /** Which credential door opened this query; a switch releases its own door only. */
  door: string;
  /** Outbound egress this query opened under (`undefined` = direct). A child cannot
   *  re-dial, so a changed egress releases the query exactly like a changed account. */
  proxy?: string;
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
  /**
   * The operator's outbound egress for this region, read from `host.egressProxyFor`:
   * `undefined` = direct. A CLI child dials where it was started, so this is read at
   * OPEN time; changing the split starts a daemon on the new egress (the cache key
   * includes it) and releases the query that was opened under the old one.
   */
  proxy?: string;
  timeoutMs: number;
  /** Survives a gateway restart. Absent in tests that only exercise the live slot. */
  sessionMap?: SessionMap;
  /**
   * Account the CLI is logged into right now, so a binding is only resumed by
   * the account that wrote it. Resolving it may start (or switch) the daemon.
   * `undefined` means the identity cannot be proven — then any binding is worth
   * one resume attempt, and a rejected one re-seeds. Absent in tests.
   */
  account?: (credential?: string) => Promise<string | undefined>;
  /** Idle lifetime of a live query in ms. Defaults to LIVE_IDLE_MS; 0 disables eviction. */
  idleMs?: number;
  /** Cap on live queries. Defaults to LIVE_SLOT_LIMIT; 0 disables the cap. */
  maxSlots?: number;
  /**
   * How long a step may go without a single SDK frame before it is abandoned,
   * in ms. Defaults to STEP_IDLE_TIMEOUT_MS; a test lowers it rather than
   * waiting three minutes for the watchdog.
   */
  stepIdleMs?: number;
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
    credential?: string,
    onDelta?: (delta: StepDelta) => void,
  ): Promise<BridgeStep> {
    const id = sessionId.trim();
    if (!id) throw new BridgeInputError('qoder-cli needs an OCR session id; this request has none');
    const region = this.options().region ?? 'intl';
    // One credential is one CLI process, so a session under one account never
    // borrows another account's live query. The secret itself is not a key: the
    // door digest is.
    const door = credentialFor(region, credential).id;
    const key = `${region}:${door}:${id}`;
    // The persisted binding is keyed by the OCR session alone, not by the door:
    // an operator who moves a session from the terminal login to a console
    // credential of the SAME account keeps the transcript they own. Which account
    // wrote a row is recorded on the row, and that is what decides a resume.
    const mapKey = `${region}:${id}`;
    const upstream = model.trim();
    if (!upstream) throw new BridgeInputError('qoder-cli needs model.upstreamModel');
    return this.exclusive(key, () => this.step(key, mapKey, door, messages, tools, upstream, credential, onDelta));
  }

  private async step(
    key: string,
    mapKey: string,
    door: string,
    messages: ChatMessage[],
    tools: Tool[] | undefined,
    model: string,
    credential?: string,
    onDelta?: (delta: StepDelta) => void,
  ): Promise<BridgeStep> {
    const declared = bridgeTools(tools);
    const system = systemText(messages);
    const fp = fingerprint(model, system, declared);
    // Resolved before the replay check: a step answered under the old credential
    // is not the answer to a retry under a new one.
    const account = await this.options().account?.(credential);
    const signature = requestSignature(fp, account, messages);
    let slot = this.slots.get(key);

    // A client that retries a request whose response it lost must not push the
    // same user message (or tool results) into the transcript a second time.
    if (slot?.lastStep && slot.lastRequest === signature) {
      this.touch(key, slot);
      return slot.lastStep;
    }

    // The machine login changed. This query is bound to the account that opened
    // it (and after a daemon restart it is not even alive), so it goes. Its
    // persisted id stays tagged with the old account: `qoderclicn login` back and
    // the transcript resumes where it stopped.
    if (slot && slot.account !== account) {
      await this.dropSlot(key, slot);
      slot = undefined;
    }

    // The outbound egress changed for the same reason and with the same consequence: a
    // CLI child dials the egress it was started on and cannot be redirected, so a query
    // opened under another proxy would keep using it. Same treatment as an account
    // change — release the live query, keep the persisted id (a transcript is not
    // bound to an egress), and the next open starts on the new egress.
    const proxy = this.options().proxy;
    if (slot && slot.proxy !== proxy) {
      await this.dropSlot(key, slot);
      slot = undefined;
    }

    // A harness that aborts a turn (Esc / stop) or interjects never answers the
    // tool calls Qoder already handed back, and it cannot resume a query parked
    // inside those handlers. The client transcript is the only truth left, so
    // rebuild the session from it instead of failing every later turn.
    if (slot && abandonedTurn(messages, slot.session.pendingIds())) {
      await this.discard(key, mapKey, slot);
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
      const resume = resumable ? opts.sessionMap?.resumeId(mapKey, account) : undefined;
      if (!resume) opts.sessionMap?.forget(mapKey, account);
      const base = {
        model,
        system,
        tools: declared,
        cwd: opts.cwd,
        region: opts.region ?? 'intl',
        ...(opts.cliPath ? { cliPath: opts.cliPath } : {}),
        ...(credential ? { credential } : {}),
        ...(opts.proxy ? { proxy: opts.proxy } : {}),
      };
      let acceptBind = true;
      const opened = await this.opener.open({
        ...base,
        firstUser: resume && userTurn ? (userTurn.blocks ?? userTurn.text) : seedPrompt(messages),
        ...(resume ? { resume } : {}),
        ...(opts.sessionMap
          ? { onQoderSessionId: (id: string) => { if (acceptBind) opts.sessionMap?.bind(mapKey, id, fp, account); } }
          : {}),
      });
      slot = { fingerprint: fp, account, door, ...(proxy ? { proxy } : {}), session: opened.session, lastUsed: Date.now() };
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
        opts.sessionMap?.forget(mapKey);
        this.release(key, slot);
        const seeded = await this.opener.open({
          ...base,
          firstUser: seedPrompt(messages),
          ...(opts.sessionMap
            ? { onQoderSessionId: (id: string) => opts.sessionMap?.bind(mapKey, id, fp, account) }
            : {}),
        });
        slot = { fingerprint: fp, account, door, ...(proxy ? { proxy } : {}), session: seeded.session, lastUsed: Date.now() };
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
    // Every frame renews the idle window; a silent stream is what a wedged
    // session looks like, and it must not hold the session's queue open until
    // the hard provider timeout.
    const idleMs = this.options().stepIdleMs ?? STEP_IDLE_TIMEOUT_MS;
    const watch = withStepTimeout(step, Math.min(timeoutMs, idleMs), timeoutMs, () =>
      session.interrupt(),
    );
    session.setDeltaListener(onDelta ? (delta) => { watch.progress(); onDelta(delta); } : null);
    session.setProgressListener?.(watch.progress);
    try {
      return await watch.promise;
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
      session.setProgressListener?.(null);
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
  private async discard(key: string, mapKey: string, slot: Slot): Promise<void> {
    this.release(key, slot);
    this.options().sessionMap?.forget(mapKey, slot.account);
    await slot.session.close().catch(() => undefined);
  }

  /**
   * Release every live query of this region. Called when the machine login
   * switches: those queries are bound to the outgoing account, and after a
   * daemon restart the transport under them is gone. Persisted ids stay — a live
   * query is a cache over them, not a lease.
   */
  async releaseAll(): Promise<void> {
    const live = [...this.slots.entries()];
    for (const [key, slot] of live) await this.dropSlot(key, slot);
  }

  /**
   * Release the live queries opened on ONE credential door. A terminal login
   * switch invalidates only the machine door's queries: a daemon started on a
   * console credential keeps serving its own, and dropping those would cost a
   * needless re-seed for an account that did not move.
   */
  async releaseDoor(doorId: string): Promise<void> {
    const live = [...this.slots.entries()].filter(([, slot]) => slot.door === doorId);
    for (const [key, slot] of live) await this.dropSlot(key, slot);
  }

  /**
   * True while any live query is bound to this credential door.
   *
   * Two consumers: the console reorder, which releases the doors it moved traffic
   * AWAY from, and the daemon reaper, which must never stop a CLI that is
   * mid-turn. "Live" means the slot exists — a parked tool call or an in-flight
   * step both keep it, and both would fail loudly if the process went away.
   */
  hasLiveDoor(doorId: string): boolean {
    for (const slot of this.slots.values()) if (slot.door === doorId) return true;
    return false;
  }

  /**
   * True while any live query is bound to this credential (a hub belongs to one
   * region, so the id alone is enough).
   *
   * The daemon reaper's guard: a CLI with an open query is mid-turn, and stopping
   * it would reach the client as a transport fault.
   */
  hasLiveCredential(credentialId: string): boolean {
    for (const slot of this.slots.values()) if (slot.door === credentialId) return true;
    return false;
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
function requestSignature(fingerprint: string, account: string | undefined, messages: ChatMessage[]): string {
  return createHash('sha256').update(fingerprint).update('\n').update(account ?? '').update('\n').update(JSON.stringify(messages)).digest('hex');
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

/**
 * Race a step against two clocks: an INACTIVITY window the session renews
 * with every frame it emits, and the operator's hard provider timeout. No
 * timer at all when the caller disabled timeouts (`ms <= 0`), which is what
 * the hub's tests do.
 */
function withStepTimeout<T>(
  p: Promise<T>,
  idleMs: number,
  hardMs: number,
  onTimeout: () => void,
): { promise: Promise<T>; progress: () => void } {
  let settled = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let renew = (): void => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    const clear = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      idleTimer = undefined;
      hardTimer = undefined;
    };
    const expire = (ms: number, idle: boolean): void => {
      if (settled) return;
      settled = true;
      clear();
      try {
        onTimeout();
      } catch {
        /* the timeout still wins if interrupt itself throws */
      }
      reject(
        new BridgeTimeoutError(
          idle ? `qoder-cli sent nothing for ${ms}ms; the step was abandoned` : `qoder-cli timed out after ${ms}ms`,
        ),
      );
    };
    const armIdle = (): void => {
      if (settled || !(idleMs > 0)) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => expire(idleMs, true), idleMs);
      (idleTimer as { unref?: () => void }).unref?.();
    };
    renew = armIdle;
    armIdle();
    if (hardMs > 0) {
      hardTimer = setTimeout(() => expire(hardMs, false), hardMs);
      (hardTimer as { unref?: () => void }).unref?.();
    }
    p.then(
      (value) => {
        if (settled) return;
        settled = true;
        clear();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clear();
        reject(err);
      },
    );
  });
  return { promise, progress: () => renew() };
}