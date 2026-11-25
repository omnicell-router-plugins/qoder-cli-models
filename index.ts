import type { ModelServicePlugin, ModelServicePluginHost } from '../../backend/src/plugins/types.js';
import { pullBridgeModels } from './catalog.js';
import { regionOfProvider, resolveCliPath, type BridgeRegion } from './cli-path.js';
import { SessionHub, type HubOptions } from './hub.js';
import { createBridgeProvider } from './provider.js';
import { checkCliQuota } from './quota.js';
import { ensureDaemon, listDaemonModels, sdkOpener } from './runtime.js';
import { SessionMap, sessionMapPath } from './session-map.js';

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
    const hub = new SessionHub(sdkOpener(), () => ({ ...optionsFor(region), sessionMap: sessions }));
    hubs.set(region, hub);
    return hub;
  };
  const regionOf = (providerId: string | undefined): BridgeRegion => regionOfProvider(providerId);
  return {
    createProvider: (config) => createBridgeProvider(host, hubFor(regionOf(config.name))),
    pullModels: (id, opts) => {
      const region = regionOf(id);
      return pullBridgeModels(host, () => listDaemonModels(region, optionsFor(region).cliPath), id, opts);
    },
    probe: async (opts) => {
      const started = Date.now();
      const region = regionOf(opts.provider);
      try {
        await listDaemonModels(region, optionsFor(region).cliPath);
        return { ok: true, kind: region === 'cn' ? 'qoderclicn-auth' : 'qodercli-auth', model: opts.model, latencyMs: Date.now() - started };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          kind: region === 'cn' ? 'qoderclicn-auth' : 'qodercli-auth',
          model: opts.model,
          latencyMs: Date.now() - started,
          authHint: /auth|login|credential|not found/i.test(message),
          upstreamBody: message,
        };
      }
    },
    // Login is the machine's qodercli / qoderclicn session. One daemon is one
    // account, so the connect card offers `none` and never a key.
    authTypes: ['none'],
    quotaCheck: (ctx) => {
      const region = regionOf(ctx.providerId);
      return checkCliQuota(ctx, region, async () => {
        const daemon = await ensureDaemon(region, optionsFor(region).cliPath);
        const authed = await daemon.auth();
        if (!authed) return { authed: false };
        const usage = await daemon.getUsageInfo();
        let plan: string | undefined;
        try {
          const account = await daemon.accountInfo();
          if (typeof account.subscriptionType === 'string' && account.subscriptionType) plan = account.subscriptionType;
        } catch {
          // The tier label is decoration. The usage window is the substance.
        }
        return { authed: true, usage, ...(plan ? { plan } : {}) };
      });
    },
  };
}
