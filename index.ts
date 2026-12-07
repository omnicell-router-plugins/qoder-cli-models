import type { ModelServicePlugin, ModelServicePluginHost } from '../../backend/src/plugins/types.js';
import type { PluginEgressMode } from '../../backend/src/utils/proxy.js';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { pullBridgeModels } from './catalog.js';
import { credentialHome, regionOfProvider, resolveCliPath, type BridgeRegion } from './cli-path.js';
import { SessionHub, type HubOptions } from './hub.js';
import { createBridgeProvider } from './provider.js';
import { checkCliQuota } from './quota.js';
import { daemonAccountId, ensureDaemon, lastAuthVerdict, listDaemonModels, onAccountSwitch, readAccount, reapIdleDaemons, sdkOpener, stopDaemons } from './runtime.js';
import { MACHINE_DOOR, setDeviceTokenSource, setSignInTokenProbe } from './credential.js';
import { initDeviceAuthHost, cancelDeviceLogin, pollDeviceLogin, resolveDeviceToken, startDeviceLogin } from './device-auth.js';
import { isKnownSignInToken } from './device-bundle.js';
import { SessionMap, sessionMapPath } from './session-map.js';

/** How long a daemon nobody asks for keeps running. Idle CLIs are child processes. */
const DAEMON_IDLE_REAP_MS = 30 * 60_000;
/** Reaper tick. Cheap: it reads a Map and stops processes, never touches the CLI. */
const DAEMON_REAP_INTERVAL_MS = 60_000;

/**
 * The host a daemon dials for inference, per edition.
 *
 * The split (`proxy.includes` / `excludes`) is matched against a TARGET, so the
 * plugin must name one. This is the vendor's own inference origin — the same host
 * `qoder-models` sends `/algo` traffic to — and it is only ever used to ASK the split
 * which egress applies; nothing is dialled here (the CLI owns that transport).
 */
const INTL_PROXY_TARGET = 'https://api2.qoder.sh';
const CN_PROXY_TARGET = 'https://gateway.qoder.com.cn';

/**
 * Does this machine's CLI hold a login at all? A stat, never a read: the files are
 * encrypted and stay unread (ADR-0006 — the plugin borrows the CLI's login).
 *
 * The two editions write DIFFERENT layouts, so both are accepted: the international
 * home keeps `.auth/id` (a user UUID, the login record itself) while the China home
 * keeps `.auth/user` (the full user object). `machine_id` is deliberately excluded —
 * it is minted at install and survives a logout, so it says nothing about an account.
 *
 * This is a HINT only, and an optimistic one: a wrong "no login" would be the most
 * annoying error, so anything that looks like a login record counts. The daemon's
 * own verdict (`lastAuthVerdict`) outranks it as soon as one exists.
 */
const LOGIN_FILES = ['.auth/user', '.auth/id'];

function localLoginPresent(region: BridgeRegion): boolean {
  try {
    const home = credentialHome(region);
    return LOGIN_FILES.some((name) => {
      try {
        return statSync(join(home, name)).size > 1;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * Outbound model service. The calling harness is the agent loop. This plugin
 * opens one Qoder session per OCR session and returns either assistant text
 * or the tool call that harness should run. International uses `qodercli`;
 * China uses `qoderclicn`.
 * Each binary keeps its own daemon and its own login.
 */
export function createPlugin(host: ModelServicePluginHost): ModelServicePlugin {
  const hubs = new Map<BridgeRegion, SessionHub>();
  const sessions = new SessionMap(sessionMapPath(host.ocrHome()));
  /**
   * Reaper timer, started by the FIRST provider materialization. There is no
   * plugin lifecycle hook to hang it on, and a timer armed at load would keep
   * running for an installed-but-never-used plugin.
   */
  let reaper: ReturnType<typeof setInterval> | undefined;
  const startReaper = (): void => {
    if (reaper) return;
    reaper = setInterval(() => {
      void reapIdleDaemons(DAEMON_IDLE_REAP_MS, (region, credentialId) => {
        const hub = hubs.get(region);
        return hub ? hub.hasLiveCredential(credentialId) : false;
      }).catch(() => undefined);
    }, DAEMON_REAP_INTERVAL_MS);
    (reaper as { unref?: () => void }).unref?.();
  };
  // The browser sign-in renews itself through this plugin's own bundle, and
  // `credentialFor` is a pure function with no host access — so the seam is
  // installed once here.
  initDeviceAuthHost(host);
  setDeviceTokenSource((region, secret) => resolveDeviceToken(region, secret));
  setSignInTokenProbe((region, secret) => isKnownSignInToken(host.ocrHome(), region, secret));
  /**
   * The operator's outbound egress for this region, read through the ONE egress seam.
   *
   * `egressProxyFor` is the contract for exactly this case (ADR-0022: "for a caller the
   * core cannot dial for — a vendor daemon the plugin spawns — the egress as FACTS so the
   * plugin can point it at the operator's proxy itself"). It runs the same resolver as
   * `host.fetch`, so this egress can never disagree with the one a plain call would take.
   *
   * `url` may embed `user:pass@`; ADR-0022 §3 records that combination as UNSUPPORTED
   * (a child process OCR does not own would hold the secret outside the ADR-0006
   * lifecycle) rather than as something to refuse here — credential-free endpoints are
   * the normal case, and the operator's own proxy setting is theirs to make.
   *
   * This plugin's egress switch, as the console stores it (core injects the
   * `egress` row into every model-service package's settings drawer, ADR-0022
   * amendment). Absent or `inherit` = follow the operator's provider/model split,
   * which is the historical behavior; `proxy` / `direct` overrule the split for
   * every dial this plugin makes — including the ones its CLI child owns, which
   * the core can never redirect.
   *
   * Read per call, like the account: the switch hot-applies, and the egress is part
   * of the daemon cache identity.
   */
  const egressMode = (): PluginEgressMode => {
    const value = host.config().egress;
    return value === 'proxy' || value === 'direct' ? value : 'inherit';
  };
  const proxyFor = (region: BridgeRegion, provider: string): string | undefined => {
    const target = region === 'cn' ? CN_PROXY_TARGET : INTL_PROXY_TARGET;
    const verdict = host.egressProxyFor(target, { provider }, egressMode());
    return verdict.mode === 'proxy' ? verdict.url : undefined;
  };
  /**
   * The same verdict the daemon is started on, as FACTS for the console.
   *
   * `proxyFor` above projects it to a dialable URL, which is all the child
   * needs; a probe has to answer "did my split apply" — and `undefined` cannot
   * distinguish "the proxy is off" from "my rule does not name me". Reading the
   * verdict (not a second resolver) keeps the reported egress identical to the one
   * the CLI child dials.
   */
  const egressFor = (region: BridgeRegion, provider: string): { mode: 'direct' | 'proxy'; origin?: string } => {
    const target = region === 'cn' ? CN_PROXY_TARGET : INTL_PROXY_TARGET;
    const verdict = host.egressProxyFor(target, { provider }, egressMode());
    return verdict.mode === 'proxy' ? { mode: 'proxy', origin: verdict.origin } : { mode: 'direct' };
  };
  const optionsFor = (region: BridgeRegion): HubOptions => {
    const config = host.config();
    const cwd = typeof config.cwd === 'string' && config.cwd.trim() ? config.cwd.trim() : process.cwd();
    const raw = region === 'cn' ? config.cliPathCn : config.cliPath;
    const cliPath = resolveCliPath(region, typeof raw === 'string' ? raw : undefined);
    return { cwd, region, ...(cliPath ? { cliPath } : {}), timeoutMs: host.constants.providerTimeoutMs };
  };
  const hubFor = (region: BridgeRegion): SessionHub => {
    const existing = hubs.get(region);
    if (existing) return existing;
    const provider = region === 'cn' ? 'qoder-cli-cn' : 'qoder-cli';
    const hub = new SessionHub(sdkOpener(), () => {
      // Read per step, like the account: the split hot-applies, and the daemon cache
      // keys on the egress, so an open after a split change lands on the new one.
      const proxy = proxyFor(region, provider);
      return {
        ...optionsFor(region),
        ...(proxy ? { proxy } : {}),
        sessionMap: sessions,
        // The account is a property of the credential that runs the request, so it is
        // resolved per step, not per hub: two credentials on one region are two
        // accounts, and a persisted transcript belongs to exactly one of them.
        account: (secret) => daemonAccountId(region, optionsFor(region).cliPath, secret, proxy),
      };
    });
    hubs.set(region, hub);
    // The machine login behind this region changed. Only the machine door's live
    // queries belong to the outgoing account: a daemon started on a console
    // credential keeps serving, and releasing it would re-seed a transcript that
    // did not move.
    onAccountSwitch(region, undefined, () => {
      void hub.releaseDoor(MACHINE_DOOR);
    });
    return hub;
  };
  const regionOf = (providerId: string | undefined): BridgeRegion => regionOfProvider(providerId);
  return {
    createProvider: (config) => {
      startReaper();
      return createBridgeProvider(host, hubFor(regionOf(config.name)), config.apiKey);
    },
    pullModels: (id, opts) => {
      const region = regionOf(id);
      // Core resolves the active credential for a pull: a provider authorized only
      // in the console has no terminal login, and without the key its own catalog
      // could never be filled. The pull is a REAL upstream call, so it dials on the
      // operator's egress like every other one.
      const provider = id;
      return pullBridgeModels(host, () => listDaemonModels(region, optionsFor(region).cliPath, opts.apiKey, proxyFor(region, provider)), id, opts);
    },
    probe: async (opts) => {
      const started = Date.now();
      const region = regionOf(opts.provider);
      const provider = opts.provider ?? (region === 'cn' ? 'qoder-cli-cn' : 'qoder-cli');
      // The egress this probe will actually take: the daemon it lists models from
      // is started on exactly this verdict, so reporting it describes the dial
      // rather than guessing one.
      const verdict = egressFor(region, provider);
      const stamp = verdict.mode === 'proxy' ? { egress: 'proxy' as const, egressProxy: verdict.origin } : { egress: 'direct' as const };
      try {
        await listDaemonModels(region, optionsFor(region).cliPath, opts.apiKey, proxyFor(region, provider));
        return { ok: true, kind: region === 'cn' ? 'qoderclicn-auth' : 'qodercli-auth', model: opts.model, latencyMs: Date.now() - started, ...stamp };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          kind: region === 'cn' ? 'qoderclicn-auth' : 'qodercli-auth',
          model: opts.model,
          latencyMs: Date.now() - started,
          authHint: /auth|login|credential|not found/i.test(message),
          upstreamBody: message,
          ...stamp,
        };
      }
    },
    // Three doors, all real, in the order the console offers them: a browser
    // sign-in (the vendor's own flow, renewing itself from this plugin's bundle),
    // a pasted credential kept in OCR's store — several may exist, and they run as
    // a pool (new sessions spread across them, a failing one is failed over) — and
    // `none`, this machine's CLI login, which keeps a headless box working with
    // nothing stored at all. To run on ONE account, disable the other rows.
    authTypes: ['webLogin', 'key', 'none'],
    /**
     * Can the `none` door work right now?
     *
     * The console asks this BEFORE offering the connect button, because that door's
     * only credential is the login this machine's CLI already holds. A full probe
     * answers this by spawning a daemon and talking to the vendor (seconds), which
     * is far too slow for a dialog opening — and it cannot even run before the
     * provider has models. The credential files the CLI writes are the honest,
     * instant answer: their presence is exactly what `machine` door means.
     */
    localLogin: (providerId) => {
      const region = regionOf(providerId);
      // A REAL answer from the daemon beats any file heuristic: it is the CLI's own
      // statement, and it is what makes this hint trustworthy after the operator's
      // first attempt. Only before that does the disk check speak.
      const verdict = lastAuthVerdict(region);
      const available = verdict ?? localLoginPresent(region);
      return { available, command: region === 'cn' ? 'qoderclicn login' : 'qodercli login' };
    },
    webLogin: {
      start: (opts) => startDeviceLogin(opts.provider ?? 'qoder-cli', regionOf(opts.provider)),
      poll: (opts) => pollDeviceLogin(opts.provider ?? 'qoder-cli', regionOf(opts.provider)),
    },
    quotaCheck: (ctx) => {
      const region = regionOf(ctx.providerId);
      return checkCliQuota(ctx, region, async () => {
        // The quota read is a real upstream call through the CLI, so it dials on the
        // operator's egress too.
        const proxy = proxyFor(region, ctx.providerId);
        const entry = await ensureDaemon(region, optionsFor(region).cliPath, ctx.key, proxy);
        // `auth()` answers false for a machine with no login, and THROWS for a token
        // the API rejected. Both are "no credential" to the ledger; the copy differs,
        // so the read carries the variable name when a token is in play.
        const authed = await entry.daemon.auth().catch(() => false);
        if (!authed) return { authed: false, credential: entry.credential };
        const usage = await entry.daemon.getUsageInfo();
        // One projection names the login and its tier, here and in every refusal.
        // A daemon that never answered stays unknown rather than guessed — but the
        // row has to say WHOSE credits it counts, because after a `login` switch
        // two different accounts otherwise read as the same numbers.
        const account = entry.account ?? await readAccount(entry.daemon);
        return { authed: true, usage, credential: entry.credential, ...(account ? { account } : {}), ...(account?.plan ? { plan: account.plan } : {}) };
      });
    },
    /**
     * Saved settings can name a different binary, and a running daemon keeps the
     * path and the login it started with. Dropping the cached daemons makes the
     * next request start from the new config, so a path change (or a login switch
     * the operator wants picked up immediately) no longer needs a restart.
     */
    onConfigChange: () => {
      for (const hub of hubs.values()) void hub.releaseAll();
      for (const provider of ['qoder-cli', 'qoder-cli-cn']) cancelDeviceLogin(provider);
      return stopDaemons();
    },
  };
}
