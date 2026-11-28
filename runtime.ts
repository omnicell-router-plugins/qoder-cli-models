import { createSdkMcpServer, qodercliAuth, query, startDaemon, tool } from '@qoder-ai/qoder-agent-sdk';
import { resolveCliPath, type BridgeRegion } from './cli-path.js';
import { BridgeAuthError } from './errors.js';
import { ToolLatch } from './latch.js';
import { partialDelta, readAssistantContent, usageFromSdk } from './messages.js';
import { jsonSchemaToShape } from './schema.js';
import { assistantStop, ToolBatch } from './tool-batch.js';
import type { BridgeModelInfo } from './catalog.js';
import type { BridgeBlock, BridgeContent, BridgeSession, BridgeStep, OpenSpec, SessionOpener, StepDelta, ToolResultInput } from './session.js';

const PLUGIN_VERSION = '0.1.6';

/** In-process MCP server that carries the calling harness's tools. The name is not a client. */
const CLIENT_MCP = 'client';

/**
 * Built-in names the SDK's tool-input types correspond to. `tools: []` is
 * what actually removes the preset; this list is a second lock so a CLI that
 * treats an empty tools array as "default" still cannot run them. A name the
 * CLI does not know is ignored.
 */
const BUILTIN_TOOLS = [
  'Agent', 'Bash', 'Read', 'Edit', 'Write', 'FileRead', 'FileEdit', 'FileWrite',
  'Glob', 'Grep', 'WebFetch', 'WebSearch', 'NotebookEdit', 'TodoWrite',
  'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop',
  'ExitPlanMode', 'AskUserQuestion', 'AskUserQuestionAsync', 'Sleep',
  'Config', 'EnterWorktree', 'ExitWorktree', 'ListMcpResources', 'ReadMcpResource', 'Skill',
  // These dispatch through the CLI's own MCP registry. The harness tools live
  // in the in-process server and are not visible to them, so a call here never
  // reaches the client.
  'mcp_list', 'mcp_call', 'mcp_get',
];

type Daemon = Awaited<ReturnType<typeof startDaemon>>;

const daemons = new Map<string, Promise<Daemon>>();

export function ensureDaemon(region: BridgeRegion, explicitCli?: string): Promise<Daemon> {
  const cli = resolveCliPath(region, explicitCli);
  if (region === 'cn' && !cli) {
    throw new Error('qoderclicn was not found. Install the China CLI under ~/.qoder-cn/bin/qoderclicn/, or set cliPathCn / QODERCLICN_PATH.');
  }
  // One daemon per binary. International and China stay logged into their own accounts.
  const key = `${region}:${cli ?? 'sdk-default'}`;
  const existing = daemons.get(key);
  if (existing) return existing;
  const label = region === 'cn' ? 'qoderclicn' : 'qodercli';
  // No `business` payload: qodercli 1.1.86 rejects the SDK object
  // (`business only accepts product`) and the daemon never comes up.
  const pending = startDaemon({
    auth: qodercliAuth(),
    ...(cli ? { pathToQoderCLIExecutable: cli } : {}),
  }).catch((err: unknown) => {
    daemons.delete(key);
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`qoder-cli could not start ${label} (${cli ?? 'SDK default path'}): ${why}`);
  });
  daemons.set(key, pending);
  return pending;
}

export async function listDaemonModels(region: BridgeRegion, explicitCli?: string): Promise<BridgeModelInfo[]> {
  const daemon = await ensureDaemon(region, explicitCli);
  const authed = await daemon.auth();
  if (!authed) throw authError(region);
  return daemon.getModels();
}

function authError(region: BridgeRegion): BridgeAuthError {
  const cmd = region === 'cn' ? 'qoderclicn' : 'qodercli';
  return new BridgeAuthError(`${cmd} is not logged in on this machine. Run \`${cmd} login\`, then retry.`);
}

export function sdkOpener(): SessionOpener {
  return { open: (spec) => openSdkSession(spec) };
}

export async function openSdkSession(spec: OpenSpec): Promise<{ session: BridgeSession; first: Promise<BridgeStep> }> {
  const daemon = await ensureDaemon(spec.region, spec.cliPath);
  const authed = await daemon.auth();
  if (!authed) throw authError(spec.region);
  const session = new SdkBridgeSession(spec, daemon);
  return { session, first: session.firstStep() };
}

class SdkBridgeSession implements BridgeSession {
  private readonly latch = new ToolLatch();
  private readonly inbox = new PromptInbox();
  private deltaListener: ((delta: StepDelta) => void) | null = null;
  private readonly q: ReturnType<typeof query>;
  private waiter: Deferred<BridgeStep> | null = null;
  private buffered: BridgeStep | null = null;
  private failed: Error | null = null;
  private pendingText: string | null = null;
  /** Set by interrupt so the late result of the cancelled turn is not the next step. */
  private suppress = false;
  private readonly opened: Promise<BridgeStep>;
  private notedSession = false;
  private readonly onQoderSessionId: ((id: string) => void) | undefined;
  private readonly batch = new ToolBatch();
  private readonly ownedNames: Set<string>;

  constructor(spec: OpenSpec, daemon: Daemon) {
    this.onQoderSessionId = spec.onQoderSessionId;
    this.ownedNames = new Set(spec.tools.map((item) => item.name));
    this.latch.onReady((armed) => {
      this.deliver({ kind: 'tools', text: armed.text, calls: armed.calls });
    });
    // A string prompt is single-turn: the SDK closes stdin on the first
    // result, and the next tool result or user message finds a dead session.
    // One iterable that stays open is the multi-turn prompt. Later user text
    // is pushed into it; it is not a second streamInput(), which would close
    // stdin again when that iterable ended.
    this.inbox.push(spec.firstUser);
    this.q = query({
      prompt: this.inbox,
      options: {
        daemon,
        model: spec.model,
        cwd: spec.cwd,
        systemPrompt: spec.system,
        tools: [],
        disallowedTools: BUILTIN_TOOLS,
        skills: [],
        settingSources: [],
        strictMcpConfig: true,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        persistSession: true,
        includePartialMessages: true,
        ...(spec.resume ? { resume: spec.resume } : {}),
        mcpServers: {
          [CLIENT_MCP]: createSdkMcpServer({
            name: CLIENT_MCP,
            version: PLUGIN_VERSION,
            tools: spec.tools.map((item) =>
              tool(
                item.name,
                item.description ?? item.name,
                jsonSchemaToShape(item.parameters ?? {}),
                async () => {
                  const result = await this.latch.call(item.name);
                  return { content: result.content, ...(result.isError ? { isError: true } : {}) };
                },
                { alwaysLoad: true, permissionPolicy: 'always_allow' },
              ),
            ),
          }),
        },
      },
    });
    this.opened = this.expectStep();
    void this.pump();
  }

  firstStep(): Promise<BridgeStep> {
    return this.opened;
  }

  pendingIds(): string[] {
    return this.latch.pendingIds();
  }

  setDeltaListener(listener: ((delta: StepDelta) => void) | null): void {
    this.deltaListener = listener;
  }

  pushUser(content: BridgeContent): Promise<BridgeStep> {
    const step = this.expectStep();
    this.inbox.push(content);
    return step;
  }

  settleTools(results: ToolResultInput[]): Promise<BridgeStep> {
    const step = this.expectStep();
    try {
      for (const result of results) this.latch.settle(result.id, result.content, result.isError);
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
    }
    return step;
  }

  interrupt(): void {
    this.suppress = true;
    void this.q.interrupt().catch(() => undefined);
    const err = new Error('qoder-cli interrupted the in-flight step');
    this.cancelWait(err);
    // A tool batch that lost the race with the timeout was never returned to the client.
    this.latch.failParked(err);
  }

  async close(): Promise<void> {
    this.fail(new Error('qoder-cli session closed'));
    this.inbox.close();
    await this.q.close().catch(() => undefined);
  }

  private async pump(): Promise<void> {
    try {
      for await (const message of this.q) this.onMessage(message as unknown);
      this.fail(new Error('qoder-cli session ended'));
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private onMessage(message: unknown): void {
    if (!message || typeof message !== 'object') return;
    const row = message as Record<string, unknown>;
    this.noteSession(row);
    if (row.type === 'assistant') {
      this.onAssistant(row);
      return;
    }
    if (row.type === 'stream_event') {
      this.onPartial(row);
      return;
    }
    if (row.type === 'result') this.onResult(row);
  }

  private noteSession(row: Record<string, unknown>): void {
    if (this.notedSession) return;
    const id = row.session_id ?? row.sessionId;
    if (typeof id !== 'string' || !id) return;
    this.notedSession = true;
    this.onQoderSessionId?.(id);
  }

  private onPartial(message: { [key: string]: unknown }): void {
    if (message.parent_tool_use_id) return;
    this.armClosed(this.batch.observe(message.event));
    const delta = partialDelta(message.event);
    if (delta) this.deltaListener?.(delta);
  }

  private onAssistant(message: { [key: string]: unknown }): void {
    if (message.parent_tool_use_id || message.isVisibleInTranscriptOnly) return;
    const inner = message.message;
    const content = inner && typeof inner === 'object' ? (inner as { content?: unknown }).content : undefined;
    const parsed = readAssistantContent(content);
    if (message.isApiErrorMessage || message.aborted) {
      this.fail(new Error(parsed.text || 'qodercli returned an error instead of a model step'));
      return;
    }
    if (parsed.tools.length > 0) {
      this.pendingText = null;
      this.armClosed(this.batch.add(parsed.tools, parsed.text, assistantStop(message)));
      return;
    }
    if (parsed.text) this.pendingText = parsed.text;
    this.armClosed(this.batch.add([], null, assistantStop(message)));
  }

  private armClosed(closed: { tools: { id: string; name: string; input: unknown }[]; text: string | null } | null): void {
    if (!closed) return;
    this.latch.arm(closed.tools, closed.text, this.ownedNames);
  }

  private onResult(message: { [key: string]: unknown }): void {
    if (this.suppress) {
      this.suppress = false;
      this.pendingText = null;
      this.batch.take();
      return;
    }
    const errored = message.subtype !== 'success' || message.is_error === true;
    if (errored) {
      const errors = Array.isArray(message.errors) ? message.errors.map(String).join('; ') : '';
      this.fail(new Error(errors || (typeof message.error_message === 'string' ? message.error_message : 'qodercli step failed')));
      return;
    }
    // A turn can end without stop_reason on the last tool block. Close the
    // batch before deciding whether the text is the step.
    this.armClosed(this.batch.take());
    // A builtin the deny list missed (mcp_list) is executed by the CLI itself.
    // No client handler enters, so the final assistant text is the step. A call
    // already handed to the harness stays parked until its result comes back.
    if (this.latch.pendingIds().length > 0) return;
    if (!this.latch.abandonUnstarted()) return;
    const fallback = typeof message.result === 'string' ? message.result : '';
    const text = this.pendingText ?? fallback;
    this.pendingText = null;
    const usage = usageFromSdk(message.usage as Parameters<typeof usageFromSdk>[0]);
    this.deliver(usage ? { kind: 'text', text, usage } : { kind: 'text', text });
  }

  private expectStep(): Promise<BridgeStep> {
    if (this.failed) return Promise.reject(this.failed);
    if (this.buffered) {
      const step = this.buffered;
      this.buffered = null;
      return Promise.resolve(step);
    }
    const waiter = defer<BridgeStep>();
    this.waiter = waiter;
    return waiter.promise;
  }

  private deliver(step: BridgeStep): void {
    if (this.suppress) return;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.resolve(step);
      return;
    }
    this.buffered = step;
  }

  private cancelWait(err: Error): void {
    this.pendingText = null;
    this.latch.failUnarmed(err);
    if (!this.waiter) return;
    const waiter = this.waiter;
    this.waiter = null;
    waiter.reject(err);
  }

  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = err;
    this.pendingText = null;
    this.buffered = null;
    this.latch.failParked(err);
    if (!this.waiter) return;
    const waiter = this.waiter;
    this.waiter = null;
    waiter.reject(err);
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PromptMessage {
  type: 'user';
  message: { role: 'user'; content: BridgeBlock[] };
  parent_tool_use_id: null;
  uuid: string;
}

/**
 * The prompt iterable passed to query(). It must not complete between turns:
 * streamInput closes stdin once its iterable ends, and a later user message
 * cannot reopen it.
 */
class PromptInbox implements AsyncIterable<PromptMessage> {
  private readonly queued: PromptMessage[] = [];
  private readonly waiters: Array<(result: IteratorResult<PromptMessage>) => void> = [];
  private closed = false;

  push(content: BridgeContent): void {
    const message: PromptMessage = {
      type: 'user',
      message: { role: 'user', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content },
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
    };
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: message, done: false });
    else this.queued.push(message);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as unknown as PromptMessage, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<PromptMessage> {
    return {
      next: () => {
        const message = this.queued.shift();
        if (message) return Promise.resolve({ value: message, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as unknown as PromptMessage, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}
