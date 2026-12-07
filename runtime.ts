import { readFileSync } from 'node:fs';
import { createSdkMcpServer, query, startDaemon, tool } from '@qoder-ai/qoder-agent-sdk';
import { accountFrom, credentialStamp, describeAccount, isAccountSwitch, type BridgeAccount } from './account.js';
import { resolveCliPath, type BridgeRegion } from './cli-path.js';
import { credentialFor, describeDoor, doorKey, watchesMachineLogin, type BridgeCredential } from './credential.js';

import { BridgeAuthError, BridgeEntitlementError, BridgeInputError, BridgeQuotaError, BridgeTimeoutError, classifyRefusal, authAdvice, patHint, pricingUrlOf, switchHint, tokenRefusal } from './errors.js';
import { ToolLatch } from './latch.js';
import { partialDelta, readAssistantContent, usageFromSdk } from './messages.js';
import { jsonSchemaToShape } from './schema.js';
import { assistantStop, ToolBatch } from './tool-batch.js';
import type { BridgeModelInfo } from './catalog.js';
import type { CliUsage } from './quota.js';
import { creditLine, creditsSpent } from './quota.js';
import type { BridgeBlock, BridgeContent, BridgeSession, BridgeStep, OpenSpec, SessionOpener, StepDelta, ToolResultInput } from './session.js';

/**
 * Release number the in-process MCP server advertises, READ from the manifest
 * rather than repeated as a literal: `plugin.json` is the one declared version
 * (ADR-0017 §6), and a copy here went stale on the first release after it was
 * written. The manifest ships beside the bundle, so the same read works for a
 * dev tree and a packaged plugin; an unreadable one simply leaves the SDK's
 * default in place.
 */
function pluginVersion(): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(new URL('./plugin.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    return typeof manifest.version === 'string' && manifest.version ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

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

/**
 * Stops that end the model step. `tool_use` hands the turn to the tools and
 * `pause_turn` asks the CLI to continue; neither is an answer on its own.
 */
const TERMINAL_STOPS = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'refusal']);

/**
 * Per-request usage carried by the assistant snapshot. It lets a step be
 * answered from the model's terminal stop without waiting for the CLI's
 * `result` frame; that frame remains the meter when no snapshot usage is given.
 */
function usageOfAssistant(message: { [key: string]: unknown }) {
  const inner = message.message;
  const usage = inner && typeof inner === 'object' ? (inner as { usage?: unknown }).usage : undefined;
  return usageFromSdk(usage as Parameters<typeof usageFromSdk>[0]);
}

/** The daemon the cache holds. Exported so a test can type a fake against it. */
export type Daemon = Awaited<ReturnType<typeof startDaemon>>;

/**
 * The slice of the SDK query a live session drives: the message stream plus the
 * two control calls. Narrower than the SDK's `Query` so a test can feed frames
 * without a CLI process.
 */
export interface SessionStream extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>;
  close(): Promise<unknown>;
}

/**
 * One CLI binary under one credential, the daemon it owns, and the account that
 * daemon answers with. A login switch keeps the same binary and the same
 * credential, so the entry is UPDATED, never replaced by an id — while a second
 * credential is a second entry, because it is a second CLI process.
 */
interface DaemonEntry {
  readonly region: BridgeRegion;
  readonly cli: string | undefined;
  /** Which door this daemon's credential came through. Never the secret. */
  readonly credential: BridgeCredential;
  /** `doorKey` of this entry's door — the listener an account switch reaches. */
  readonly door: string;
  daemon: Daemon;
  /** Account `daemon` serves. `undefined` while the CLI will not name it. */
  account?: BridgeAccount;
  /**
   * Login-file signature `account` was read under, on a machine-login daemon
   * only. A credential handed over by the console or the environment is not in
   * those files, so a terminal `login` must not re-authenticate or restart it.
   */
  stamp?: string;
  /** Single-flight re-ask, so concurrent requests switch the login once. */
  refreshing?: Promise<void>;
  /**
   * Outbound egress this daemon was started on (`undefined` = direct). Part of the cache
   * KEY, so moving the operator's split starts a daemon on the new egress instead of
   * reusing one that dials the old one.
   */
  readonly proxy?: string;
  /** Last time a caller asked for this daemon — the reaper's only input. */
  lastUsed: number;
}

/**
 * What the cache needs from outside itself: find the CLI, bring a daemon up for
 * it on a chosen credential, and read the signature of the login this machine's
 * CLI holds. Production wires the real ones; a test hands in fakes so the login
 * watch is exercised without a CLI on the machine. (`SessionOpener` is the same
 * seam one level up.)
 */
export interface DaemonSource {
  cliFor: (region: BridgeRegion, explicitCli?: string) => string | undefined;
  /**
   * Start a daemon. `proxy` is the operator's outbound egress for this region, read from
   * `host.egressProxyFor` (ADR-0022): `undefined` = direct, a URL = dial through it. A
   * child process does its own networking, so this option is the ONLY way the split
   * reaches it.
   */
  start: (
    region: BridgeRegion,
    cli: string | undefined,
    credential: BridgeCredential,
    proxy: string | undefined,
  ) => Promise<Daemon>;
  stampOf: (region: BridgeRegion) => string | undefined;
}

const sdkSource: DaemonSource = {
  cliFor: (region, explicitCli) => resolveCliPath(region, explicitCli),
  // No `business` payload: qodercli 1.1.86 rejects the SDK object
  // (`business only accepts product`) and the daemon never comes up.
  start: (_region, cli, credential, proxy) => startDaemon({
    auth: credential.auth,
    ...(cli ? { pathToQoderCLIExecutable: cli } : {}),
    // The handshake proxy (`daemon_proxy_v1`), applied to the daemon's account plane
    // AND every session. Measured: the child really dials it (a logging proxy sees
    // `CONNECT <vendor-host>:443`).
    ...(proxy ? { proxy } : {}),
    // A child inherits this process's environment, and a stray `HTTP_PROXY` /
    // `NO_PROXY` would silently override — or exempt — the egress the operator chose.
    // Clearing them makes the handshake option the single source, and matches the
    // fact that core itself never sets these variables.
    env: { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, http_proxy: undefined, https_proxy: undefined, NO_PROXY: undefined, no_proxy: undefined },
  }),
  stampOf: (region) => credentialStamp(region),
};

/** One listener per door, replaced (not added) so a plugin reload cannot stack hubs. */
type SwitchListener = (account: BridgeAccount | undefined) => void;

/**
 * How many daemons this process keeps at once. Each one is a CLI child process,
 * so N credentials on N regions is N processes; the cap bounds the worst case an
 * operator can build from the console's credential list. The least recently used
 * daemon is stopped to make room — its live queries belong to it and are
 * released with it, and the next request for that pair starts a fresh daemon.
 */
const DAEMON_LIMIT = 8;

/**
 * One daemon per (binary, credential), each tagged with the account it answers
 * for.
 *
 * The cache is keyed by credential IDENTITY, not by secret: switching the login
 * keeps the same binary and the same credential, so the entry is updated in
 * place — or restarted on the same key when the CLI will not take new
 * credentials on a live daemon. That is what makes `qoderclicn login`, or
 * activating another credential in the console, take effect without a restart.
 */
export class DaemonCache {
  private readonly entries = new Map<string, Promise<DaemonEntry>>();
  private readonly listeners = new Map<string, SwitchListener>();

  constructor(
    private readonly source: DaemonSource = sdkSource,
    /** Clock seam so the idle window is testable without sleeping. */
    private readonly now: () => number = Date.now,
  ) {}

  /** Bind one credential door's live queries so an account switch can release them. */
  onAccountSwitch(region: BridgeRegion, secret: string | undefined, listener: SwitchListener): void {
    this.listeners.set(doorKey(region, credentialFor(region, secret)), listener);
  }

  async entry(region: BridgeRegion, explicitCli?: string, secret?: string, proxy?: string): Promise<DaemonEntry> {
    const cli = this.source.cliFor(region, explicitCli);
    if (region === 'cn' && !cli) {
      throw new Error('qoderclicn was not found. Install the China CLI under ~/.qoder-cn/bin/qoderclicn/, or set cliPathCn / QODERCLICN_PATH.');
    }
    const credential = credentialFor(region, secret);
    // One daemon per binary, credential AND outbound egress. International and China, one
    // account and the next, and two proxy settings never share a CLI process — a child
    // process cannot change where it dials after it starts, so the egress is part of the
    // identity or a split change would silently keep using the old one.
    const key = `${region}:${cli ?? 'sdk-default'}:${credential.id}:${proxy ?? 'direct'}`;
    const existing = this.entries.get(key);
    if (!existing) {
      const label = region === 'cn' ? 'qoderclicn' : 'qodercli';
      const pending = this.startEntry(region, cli, credential, proxy).catch((err: unknown) => {
        if (this.entries.get(key) === pending) this.entries.delete(key);
        const why = err instanceof Error ? err.message : String(err);
        throw new Error(`qoder-cli could not start ${label} (${cli ?? 'SDK default path'}) on ${describeDoor(credential, region)}: ${why}`);
      });
      this.entries.set(key, pending);
      this.enforceLimit(key);
      return pending;
    }
    // Read-most-recent order, so eviction takes the daemon nobody asked for.
    this.entries.delete(key);
    this.entries.set(key, existing);
    const entry = await existing;
    entry.lastUsed = this.now();
    await this.refresh(entry);
    return entry;
  }

  /**
   * Account id behind one door's daemon, or `undefined` when it cannot be
   * proven. Never throws: this runs to choose which persisted transcript to
   * resume, and a daemon that will not start reports itself on the open that
   * follows.
   */
  async accountId(region: BridgeRegion, explicitCli?: string, secret?: string, proxy?: string): Promise<string | undefined> {
    try {
      return (await this.entry(region, explicitCli, secret, proxy)).account?.accountId;
    } catch {
      return undefined;
    }
  }

  /**
   * Forget the login signature a region was read under, so the next request
   * re-asks. A remote refusal may mean the account (or its plan) just moved,
   * even where the credential files look unchanged.
   */
  forgetStamp(region: BridgeRegion): void {
    for (const [key, pending] of [...this.entries]) {
      if (!key.startsWith(`${region}:`)) continue;
      void pending.then((live) => { live.stamp = undefined; }, () => undefined);
    }
  }

  /** Forget every cached daemon, so the next request starts one from the current config. */
  async stopAll(): Promise<void> {
    const pending = [...this.entries.values()];
    this.entries.clear();
    for (const settled of await Promise.allSettled(pending)) {
      if (settled.status === 'fulfilled') await stopQuietly(settled.value.daemon);
    }
  }

  /**
   * Stop daemons nobody has asked for in `idleMs`.
   *
   * A multi-credential provider is a pool of CLI processes: every key the spread
   * lands on gets its own, and each one is a real child process with its own
   * login/handshake. The pool cap bounds the worst case, but a laptop that used
   * five accounts last week should not still be holding five CLIs. Only the DOOR
   * recency decides — a credential that is merely the active head is not exempt,
   * because "active" says which one new placements prefer, not that the others
   * must stay warm.
   *
   * `isLive` is the guard that matters: a daemon with an open query on it is
   * mid-turn, and stopping it would surface as a transport fault to a client that
   * asked for nothing. The hub owns that knowledge, so the caller supplies it.
   */
  async reapIdle(idleMs: number, isLive: (region: BridgeRegion, credentialId: string) => boolean): Promise<string[]> {
    if (!(idleMs > 0)) return [];
    const cutoff = this.now() - idleMs;
    const reaped: string[] = [];
    for (const [key, pending] of [...this.entries]) {
      const entry = await pending.catch(() => undefined);
      if (!entry) continue;
      if (entry.lastUsed > cutoff) continue;
      if (entry.refreshing) continue;
      // `credential.id`, not `door`: the hub binds slots by credential id inside a
      // region, and comparing against the region-qualified door key would never
      // match — the guard would silently always pass and stop a mid-turn CLI.
      if (isLive(entry.region, entry.credential.id)) continue;
      if (this.entries.get(key) !== pending) continue;
      this.entries.delete(key);
      reaped.push(entry.door);
      await stopQuietly(entry.daemon);
    }
    return reaped;
  }

  private async startEntry(
    region: BridgeRegion,
    cli: string | undefined,
    credential: BridgeCredential,
    proxy?: string,
  ): Promise<DaemonEntry> {
    const daemon = await this.source.start(region, cli, credential, proxy);
    return {
      region,
      cli,
      credential,
      door: doorKey(region, credential),
      ...(proxy ? { proxy } : {}),
      daemon,
      account: await readAccount(daemon),
      lastUsed: this.now(),
      // A credential that did not come from the CLI's own files records no stamp:
      // re-asking would silently replace it with the machine's login.
      ...(watchesMachineLogin(credential) ? { stamp: this.source.stampOf(region) } : {}),
    };
  }

  /** Stop the least recently asked-for daemon over the cap. */
  private enforceLimit(justAdded: string): void {
    while (this.entries.size > DAEMON_LIMIT) {
      const oldest = [...this.entries.keys()].find((key) => key !== justAdded);
      if (!oldest) return;
      const pending = this.entries.get(oldest)!;
      this.entries.delete(oldest);
      void pending.then((live) => stopQuietly(live.daemon), () => undefined);
    }
  }

  /**
   * Re-ask the daemon who is logged in once the CLI's credential files moved.
   *
   * Switching the login is a normal operator action (`qoderclicn login` under
   * another account) and must not need a gateway restart. `Daemon.auth(payload)`
   * overrides the credentials a live daemon holds, which is the cheap landing; a
   * CLI that refuses it, or a daemon no longer ready, gets a new daemon on the
   * same binary. Either way the region's live queries belonged to the outgoing
   * account, and a Qoder session UUID cannot be resumed across accounts, so the
   * listener releases them and the next request seeds a transcript for the new one.
   *
   * An unreadable stamp (no credential file at all) is NOT a change: a machine
   * with no login behaves exactly as it did before this check existed.
   */
  private async refresh(entry: DaemonEntry): Promise<void> {
    // Started on a credential the console or the environment handed us: the CLI's
    // own login is not this daemon's credential, so a terminal `login` changing
    // files changes nothing.
    if (!watchesMachineLogin(entry.credential)) return;
    const stamp = this.source.stampOf(entry.region);
    if (!stamp || stamp === entry.stamp) return;
    if (entry.refreshing) return entry.refreshing;
    entry.refreshing = (async () => {
      const previous = entry.account;
      let replaced = false;
      if (entry.daemon.state === 'ready' && (await entry.daemon.auth(entry.credential.auth))) {
        entry.account = (await readAccount(entry.daemon)) ?? previous;
        entry.stamp = stamp;
      } else {
        replaced = true;
        await this.replace(entry, stamp);
      }
      if (isAccountSwitch(previous, entry.account) || (replaced && previous?.accountId)) {
        this.listeners.get(entry.door)?.(entry.account);
      }
    })().finally(() => {
      entry.refreshing = undefined;
    });
    return entry.refreshing;
  }

  /** Restart on the same binary and credential. A failed start leaves the old daemon and the old stamp in place. */
  private async replace(entry: DaemonEntry, stamp: string): Promise<void> {
    const stale = entry.daemon;
    // Same outbound egress as the daemon being replaced: a restart is about the LOGIN,
    // not the egress, so it must not silently fall back to direct.
    const fresh = await this.startEntry(entry.region, entry.cli, entry.credential, entry.proxy);
    entry.daemon = fresh.daemon;
    entry.account = fresh.account;
    entry.stamp = stamp;
    await stopQuietly(stale);
  }
}

async function stopQuietly(daemon: Daemon): Promise<void> {
  try {
    await daemon.stop();
  } catch {
    // A daemon that will not stop is already useless to us; nothing to report.
  }
}

export async function readAccount(daemon: Daemon): Promise<BridgeAccount | undefined> {
  try {
    return accountFrom(await daemon.accountInfo());
  } catch {
    // Logged out, or a CLI with no account surface: the identity stays unknown.
    return undefined;
  }
}

/** The cache every request path shares: one daemon per CLI binary on this machine. */
export const daemons = new DaemonCache();

export function onAccountSwitch(region: BridgeRegion, secret: string | undefined, listener: SwitchListener): void {
  daemons.onAccountSwitch(region, secret, listener);
}

export function ensureDaemon(
  region: BridgeRegion,
  explicitCli?: string,
  secret?: string,
  proxy?: string,
): Promise<DaemonEntry> {
  return daemons.entry(region, explicitCli, secret, proxy);
}

export function daemonAccountId(
  region: BridgeRegion,
  explicitCli?: string,
  secret?: string,
  proxy?: string,
): Promise<string | undefined> {
  return daemons.accountId(region, explicitCli, secret, proxy);
}

export function stopDaemons(): Promise<void> {
  return daemons.stopAll();
}

/** Stop the daemons no caller has asked for in `idleMs` (see `DaemonCache.reapIdle`). */
export function reapIdleDaemons(
  idleMs: number,
  isLive: (region: BridgeRegion, credentialId: string) => boolean,
): Promise<string[]> {
  return daemons.reapIdle(idleMs, isLive);
}

function forgetLoginStamp(region: BridgeRegion): void {
  daemons.forgetStamp(region);
}

/** Last REAL answer to "is this region's login usable", per region. */
const authVerdicts = new Map<BridgeRegion, { ok: boolean; at: number }>();
/** How long a real verdict outranks the file heuristic. */
const VERDICT_TTL_MS = 10 * 60_000;

/**
 * Record what the daemon actually answered about its credential.
 *
 * This is the only authoritative statement available: the CLI's own `auth()`. The
 * file heuristic (`localLoginPresent`) guesses from disk, and a guess that is
 * wrong in either direction is what makes the connect hint untrustworthy — so once
 * a real attempt has happened, its answer wins for a while.
 */
function noteAuthVerdict(region: BridgeRegion, ok: boolean): void {
  authVerdicts.set(region, { ok, at: Date.now() });
}

/** The last real verdict for this region, or undefined when none is fresh. */
export function lastAuthVerdict(region: BridgeRegion): boolean | undefined {
  const verdict = authVerdicts.get(region);
  if (!verdict) return undefined;
  return Date.now() - verdict.at <= VERDICT_TTL_MS ? verdict.ok : undefined;
}

export async function listDaemonModels(
  region: BridgeRegion,
  explicitCli?: string,
  secret?: string,
  proxy?: string,
): Promise<BridgeModelInfo[]> {
  const entry = await ensureDaemon(region, explicitCli, secret, proxy);
  // `auth()` lands the credential on demand, and a refused credential THROWS here
  // rather than answering false — while `getModels()` would quietly return zero
  // rows. Ask through the classifier, so a dead credential is a named 401 and
  // never an empty catalog the console adopts.
  let authed: boolean;
  try {
    authed = await entry.daemon.auth();
  } catch (err) {
    noteAuthVerdict(region, false);
    throw await remoteFailure(err, region, { daemon: entry.daemon, account: entry.account, credential: entry.credential });
  }
  noteAuthVerdict(region, authed);
  if (!authed) throw authError(region, entry.credential);
  try {
    return await entry.daemon.getModels();
  } catch (err) {
    throw await remoteFailure(err, region, { daemon: entry.daemon, account: entry.account, credential: entry.credential });
  }
}

/**
 * Everything a refusal can be answered with besides its own text: the daemon to
 * ask about credit, the account to name, and the model that was refused. All
 * optional — a cache without a login cannot supply any of them, and a refusal must
 * still be reported.
 */
export interface FailureContext {
  daemon?: Pick<Daemon, 'getUsageInfo'>;
  account?: BridgeAccount;
  model?: string;
  /** Which door this daemon's credential came through, so the advice names it. */
  credential?: BridgeCredential;
}

/** How long a refusal waits for the credit read before it stops blaming credit. */
const SPEND_PROBE_MS = 2000;

async function usageOf(daemon: FailureContext['daemon']): Promise<CliUsage | undefined> {
  if (!daemon) return undefined;
  const answered = daemon.getUsageInfo().then(
    (usage) => (usage ?? undefined) as CliUsage | undefined,
    () => undefined,
  );
  const gaveUp = new Promise<undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), SPEND_PROBE_MS);
    timer.unref?.();
  });
  return Promise.race([answered, gaveUp]);
}

/**
 * Turn a daemon refusal into the failure that says what actually fixes it.
 *
 * The CLI reports a remote refusal as a flat string, and an unmapped string
 * reaches the core as an anonymous 502 — which it reads as a transport fault and
 * answers by cooling the whole model down. A plan limit dressed up as a network
 * failure then tells the operator to wait out a cooldown or add credentials,
 * which is the wrong advice: the request was fine and the account is not. Either
 * way the remembered login stamp is dropped, so a `login` run after this error is
 * picked up on the next request instead of after a restart.
 *
 * A pricing link is NOT a verdict: it is what Qoder sends when the plan excludes
 * the model and when the account has simply spent its credits (a Teams login with
 * `2310/2310` used answers this way for every model it lists). The credit read
 * settles which of the two it is, and the two get different status codes and
 * different advice — a spent account is 402 and heals with time or money, an
 * unentitled model is 403 and heals only by switching account or route.
 *
 * Exported for tests: the classification is the whole advice engine, and it reads
 * only its arguments — `region` picks the command name, `ctx` what to ask about.
 */
export async function remoteFailure(err: unknown, region: BridgeRegion, ctx: FailureContext = {}): Promise<Error> {
  if (err instanceof BridgeInputError || err instanceof BridgeAuthError || err instanceof BridgeEntitlementError
    || err instanceof BridgeQuotaError || err instanceof BridgeTimeoutError) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const kind = classifyRefusal(raw);
  if (!kind) return err instanceof Error ? err : new Error(raw);
  forgetLoginStamp(region);
  const cmd = region === 'cn' ? 'qoderclicn' : 'qodercli';
  const who = describeAccount(ctx.account);
  const target = ctx.model ? `model '${ctx.model}'` : 'this model';
  const named = who ? `${target} for the logged-in account ${who}` : `${target} for the logged-in account`;
  const url = pricingUrlOf(raw);
  const link = url ? ` See the account's options at ${url}.` : '';
  const said = ` Upstream said: ${raw.slice(0, 200)}`;
  const usage = kind === 'spend' || kind === 'quota' ? await usageOf(ctx.daemon) : undefined;
  if (kind === 'quota' || creditsSpent(usage)) {
    const line = creditLine(usage);
    return new BridgeQuotaError(
      `${cmd} refused ${named}: ${line ?? 'this account has no credit left'}.${link}` +
      ` Wait for the reset or top the account up. ${switchHint(region, ctx.credential)} Routing this tier to another provider works too.${said}`,
    );
  }
  if (kind === 'entitlement' || kind === 'spend') {
    // A pricing link with no readable balance is still ambiguous, and the message
    // has to say so rather than pick a side.
    const creditNote = usage
      ? ` (credit is not the limit here: ${creditLine(usage) ?? 'credit is still available'})`
      : ' (the credit read gave no answer, so a spent account is not ruled out either)';
    return new BridgeEntitlementError(
      `${cmd} refused ${named}: the login is valid, the plan does not cover it` +
        `${kind === 'spend' ? creditNote : ''}.${link} ${switchHint(region, ctx.credential)} Routing to a model it may use works too.${said}`,
    );
  }
  if (kind === 'login' && ((ctx.credential && !watchesMachineLogin(ctx.credential)) || tokenRefusal(raw))) {
    // A credential the console or the environment handed us, refused. Telling the
    // operator to log the machine in would send them to the wrong door: this
    // credential is the one at fault.
    return new BridgeAuthError(`${authAdvice(region, ctx.credential ?? credentialFor(region))}${said}`);
  }
  return new BridgeAuthError(`${cmd} login${who ? ` ${who}` : ''} is no longer accepted upstream. Run \`${cmd} login\` again on this machine, then retry.${patHint(region)}${said}`);
}

/**
 * The daemon holds no usable credential. The advice depends on which door that
 * credential came through: a console credential is replaced in the console, a
 * machine login is re-run in a terminal.
 */
function authError(region: BridgeRegion, credential?: BridgeCredential): BridgeAuthError {
  return new BridgeAuthError(authAdvice(region, credential));
}

export function sdkOpener(): SessionOpener {
  return { open: (spec) => openSdkSession(spec) };
}

export async function openSdkSession(spec: OpenSpec): Promise<{ session: BridgeSession; first: Promise<BridgeStep> }> {
  const entry = await ensureDaemon(spec.region, spec.cliPath, spec.credential, spec.proxy);
  let authed: boolean;
  try {
    authed = await entry.daemon.auth();
  } catch (err) {
    noteAuthVerdict(spec.region, false);
    throw await remoteFailure(err, spec.region, { daemon: entry.daemon, account: entry.account, credential: entry.credential });
  }
  noteAuthVerdict(spec.region, authed);
  if (!authed) throw authError(spec.region, entry.credential);
  const session = new SdkBridgeSession(spec, entry);
  return { session, first: session.firstStep() };
}

export class SdkBridgeSession implements BridgeSession {
  private readonly latch = new ToolLatch();
  private readonly inbox = new PromptInbox();
  /** Which CLI owns this session, so a refusal can name the right `login` command. */
  private readonly region: BridgeRegion;
  /**
   * The daemon and the account THIS session runs on, captured at open. A refusal
   * belongs to whoever was logged in when the stream started, not to whoever the
   * cache holds by the time the error is reported.
   */
  private readonly daemon: Daemon;
  private readonly account: BridgeAccount | undefined;
  /** The model asked for, so a refusal names what was refused. */
  private readonly model: string;
  /** Set while the credit read behind a pricing refusal is in flight. */
  private failing = false;
  private deltaListener: ((delta: StepDelta) => void) | null = null;
  /** Heartbeat for the hub's idle watchdog: every frame proves the CLI is alive. */
  private progressListener: (() => void) | null = null;
  private readonly q: SessionStream;
  private waiter: Deferred<BridgeStep> | null = null;
  private buffered: BridgeStep | null = null;
  private failed: Error | null = null;
  private pendingText: string | null = null;
  /**
   * The model's own turn boundary (`assistant.message.stop_reason`) is the
   * authoritative completion signal: a terminal stop ends this step whether or
   * not the CLI's bookkeeping `result` frame ever follows. Set when a step
   * reaches the client and reset when the next step starts, so one step can
   * never be delivered twice.
   */
  private stepAnswered = false;
  /**
   * Whether this CLI has ever ended an assistant message with a terminal stop.
   * Once it has, the stream itself is authoritative and every `result` frame is
   * telemetry. A per-turn counter cannot be used here: a single lost result
   * desynchronises it forever, so later error frames would be misattributed.
   * A CLI that never sends a terminal stop keeps the `result` fallback.
   */
  private sawTerminalStop = false;
  /** Set by interrupt so the cancelled turn's leftover frames cannot answer a step. */
  private suppress = false;
  /**
   * Set by interrupt: a `result` frame arriving before the next terminal stop
   * belongs to the cancelled turn, so it is bookkeeping rather than an answer.
   * `sawTerminalStop` cannot cover this case yet — the interrupted turn may not
   * have reached its stop — and a per-turn counter would desynchronise on a
   * lost frame. Cleared once the next terminal stop delivers a step.
   */
  private ignoreResults = false;
  private readonly opened: Promise<BridgeStep>;
  private notedSession = false;
  private readonly onQoderSessionId: ((id: string) => void) | undefined;
  private readonly batch = new ToolBatch();
  private readonly ownedNames: Set<string>;

  constructor(spec: OpenSpec, entry: DaemonEntry, stream?: SessionStream) {
    this.region = spec.region;
    this.daemon = entry.daemon;
    this.account = entry.account;
    this.model = spec.model;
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
    this.q = stream ?? query({
      prompt: this.inbox,
      options: {
      daemon: this.daemon,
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
            version: pluginVersion(),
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

  setProgressListener(listener: (() => void) | null): void {
    this.progressListener = listener;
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
    this.ignoreResults = true;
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
    this.progressListener?.();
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
    const stop = assistantStop(message);
    const terminal = stop !== null && TERMINAL_STOPS.has(stop);
    if (terminal) this.sawTerminalStop = true;
    // Text on an already-answered step belongs to a turn whose answer is out;
    // keeping it would let it leak into the next request.
    if (parsed.text && !this.stepAnswered) this.pendingText = parsed.text;
    const closed = this.batch.add([], null, stop);
    this.armClosed(closed);
    // A streamed tool batch this snapshot closed is the step: the latch's own
    // delivery answered the request, and the turn is not over yet.
    if (closed) return;
    if (!terminal || this.stepAnswered) return;
    // A call the harness has not answered yet still owns this turn; answering
    // with text would strand that result.
    if (this.latch.pendingIds().length > 0) return;
    this.latch.dropTurnState(new Error('the turn ended before this tool call was answered'));
    this.batch.take();
    const text = this.pendingText ?? '';
    this.pendingText = null;
    const usage = usageOfAssistant(message);
    // A delivered terminal stop is the new turn's own boundary; from here the
    // `result` gate is `sawTerminalStop` again.
    if (!this.suppress) this.ignoreResults = false;
    this.deliver(usage ? { kind: 'text', text, usage } : { kind: 'text', text });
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
    // Once a terminal stop has answered a step, `result` is bookkeeping (usage,
    // cost, a late error for a turn already delivered). It must never answer a
    // later request with an older turn's text or failure. The same holds for a
    // result that follows an interrupt but precedes the next terminal stop.
    if (this.sawTerminalStop || this.ignoreResults) {
      this.pendingText = null;
      this.batch.take();
      return;
    }
    const errored = message.subtype !== 'success' || message.is_error === true;
    if (errored) {
      // An error can only fail a step that has not been answered yet. A
      // `result` arriving while idle belongs to a turn whose answer is gone.
      if (this.stepAnswered || !this.waiter) return;
      const errors = Array.isArray(message.errors) ? message.errors.map(String).join('; ') : '';
      this.fail(new Error(errors || (typeof message.error_message === 'string' ? message.error_message : 'qodercli step failed')));
      return;
    }
    if (this.stepAnswered || !this.waiter) {
      this.pendingText = null;
      this.batch.take();
      return;
    }
    // No terminal stop has ever ended a turn on this CLI: the result frame is
    // the only step boundary there is.
    this.armClosed(this.batch.take());
    if (this.latch.pendingIds().length > 0) return;
    this.latch.dropTurnState(new Error('the turn ended before this tool call was answered'));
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
    this.stepAnswered = false;
    // A step that starts after an interrupt is a new turn; the cancelled
    // turn's late frames no longer have a step to belong to.
    this.suppress = false;
    const waiter = defer<BridgeStep>();
    this.waiter = waiter;
    return waiter.promise;
  }

  private deliver(step: BridgeStep): void {
    if (this.suppress) return;
    this.stepAnswered = true;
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
    if (this.failed || this.failing) return;
    // Every remote refusal of this session funnels through here, so this is the
    // one place that can tell "the account was refused" from "the transport broke"
    // — and the pricing-link family needs a credit read to say which, so the
    // waiter is rejected when that answer lands rather than before it.
    this.failing = true;
    void remoteFailure(err, this.region, { daemon: this.daemon, account: this.account, model: this.model })
      .then((final) => this.settle(final), () => this.settle(err));
  }

  private settle(err: Error): void {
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
