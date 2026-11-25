import type { ChatMessage, Tool } from '../../backend/src/types/openai.js';
import { BridgeInputError, BridgeTimeoutError } from './errors.js';
import { bridgeTools, decideTurn, fingerprint, seedPrompt, systemText } from './messages.js';
import type { BridgeRegion } from './cli-path.js';
import type { SessionMap } from './session-map.js';
import type { BridgeSession, BridgeStep, SessionOpener, StepDelta } from './session.js';

interface Slot {
  fingerprint: string;
  session: BridgeSession;
}

export interface HubOptions {
  cwd: string;
  region?: BridgeRegion;
  cliPath?: string;
  timeoutMs: number;
  /** Survives a gateway restart. Absent in tests that only exercise the live slot. */
  sessionMap?: SessionMap;
}

/**
 * One OCR session → one Qoder session. Requests for the same key run one at
 * a time. The live query is the in-process binding. `sessionMap` records the
 * Qoder UUID so the next process resumes that transcript and sends only the
 * new user message. A fingerprint change closes the live query, then resumes
 * the same transcript. With no transcript to resume, the messages on this
 * request seed the new session.
 */
export class SessionHub {
  private readonly slots = new Map<string, Slot>();
  private readonly tails = new Map<string, Promise<unknown>>();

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
    let slot = this.slots.get(key);
    if (slot && slot.fingerprint !== fp) {
      const pending = slot.session.pendingIds();
      await slot.session.close().catch(() => undefined);
      this.slots.delete(key);
      slot = undefined;
      if (pending.length > 0) {
        throw new BridgeInputError('Pi tool definitions changed while Qoder was waiting for tool results; retry the user turn');
      }
    }

    const pending = slot?.session.pendingIds() ?? [];
    const action = decideTurn(messages, pending);
    if (action.type === 'error') throw new BridgeInputError(action.message);

    if (!slot) {
      if (action.type !== 'user') {
        throw new BridgeInputError('qoder-cli has no session for these tool results; retry the user turn');
      }
      const opts = this.options();
      const resume = opts.sessionMap?.resumeId(key);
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
        firstUser: resume ? action.text : seedPrompt(messages),
        ...(resume ? { resume } : {}),
        ...(opts.sessionMap
          ? { onQoderSessionId: (id: string) => { if (acceptBind) opts.sessionMap?.bind(key, id, fp); } }
          : {}),
      });
      slot = { fingerprint: fp, session: opened.session };
      this.slots.set(key, slot);
      try {
        return await this.awaitStep(opened.first, opts.timeoutMs, opened.session, onDelta);
      } catch (err) {
        // A rejected resume has no transcript. Continuing that id would be an
        // empty session. Drop it and seed from the messages the client still sent.
        if (!(resume && isStaleResume(err))) throw err;
        acceptBind = false;
        opts.sessionMap?.forget(key);
        this.slots.delete(key);
        const seeded = await this.opener.open({
          ...base,
          firstUser: seedPrompt(messages),
          ...(opts.sessionMap
            ? { onQoderSessionId: (id: string) => opts.sessionMap?.bind(key, id, fp) }
            : {}),
        });
        slot = { fingerprint: fp, session: seeded.session };
        this.slots.set(key, slot);
        return await this.awaitStep(seeded.first, opts.timeoutMs, seeded.session, onDelta);
      }
    }

    const opts = this.options();
    const pendingStep = action.type === 'user' ? slot.session.pushUser(action.text) : slot.session.settleTools(action.results);
    return this.awaitStep(pendingStep, opts.timeoutMs, slot.session, onDelta);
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
      // id stays, so the next user message resumes the transcript. Input
      // errors (a missing tool result, a schema change) leave the session
      // where it is. A resume the CLI rejects is forgotten by the caller.
      if (err instanceof BridgeInputError) throw err;
      this.drop(session);
      throw err;
    } finally {
      session.setDeltaListener(null);
    }
  }

  private drop(session: BridgeSession): void {
    for (const [key, slot] of this.slots) {
      if (slot.session === session) this.slots.delete(key);
    }
    void session.close().catch(() => undefined);
  }

  private exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.tails.set(key, run.then(() => undefined, () => undefined));
    return run;
  }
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
