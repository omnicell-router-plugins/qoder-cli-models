// The probe's egress stamp for a DAEMON-backed plugin (ADR-0022).
//
// This plugin cannot use `host.fetch` — the CLI child dials itself — so the egress
// reaches the console ONLY if the probe reports the verdict it started the
// daemon on. Two silent bugs this pins:
//   1. reporting nothing (`—`), which reads as "no answer" for the one question
//      the Test button exists to answer;
//   2. translating a direct verdict into `undefined` and letting the UI guess,
//      which cannot distinguish "proxy off" from "my rule does not name me".
//
// The probe is driven end to end with a fake host: `egressProxyFor` answers the
// verdict under test and `listDaemonModels` is exercised through its failure
// path (no CLI on the test machine), so both the ok and the error reply are
// covered without spawning anything.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPlugin } from '../index.js';
import type { ModelServicePluginHost } from '../../../backend/src/plugins/types.js';
import type { PluginEgressMode } from '../../../backend/src/utils/proxy.js';

type Verdict = { mode: 'direct'; reason: string } | { mode: 'proxy'; url: string; origin: string; reason: 'include' | 'plugin' };

function hostWith(verdict: Verdict, config: Record<string, unknown> = {}, seen?: PluginEgressMode[]): ModelServicePluginHost {
  return {
    log: () => {},
    ocrHome: () => process.env.TEMP ?? '/tmp',
    pluginDir: () => process.env.TEMP ?? '/tmp',
    // A path that cannot exist: the daemon start fails IMMEDIATELY (ENOENT)
    // instead of walking PATH and spawning a real CLI on a developer machine.
    config: () => ({ cwd: process.env.TEMP ?? '/tmp', cliPathCn: 'Z:\\__ocr_no_such_cli__\\qoderclicn.exe', cliPath: 'Z:\\__ocr_no_such_cli__\\qodercli.exe', ...config }),
    constants: { providerTimeoutMs: 1000 },
    // Same ladder the real resolver applies, reduced to what this test needs:
    // an explicit `proxy` wins, `direct` goes direct, `inherit` takes the split's
    // answer (the `verdict` argument stands in for it).
    egressProxyFor: (_target: string, _match?: { provider?: string; model?: string }, egress?: PluginEgressMode) => {
      if (seen) seen.push(egress ?? 'inherit');
      if (egress === 'proxy') return { mode: 'proxy', url: 'http://127.0.0.1:7891', origin: 'http://127.0.0.1:7891', reason: 'plugin' };
      if (egress === 'direct') return { mode: 'direct', reason: 'plugin' };
      return verdict;
    },
    fetch: async () => new Response('{}'),
    pull: {
      getProviderNode: () => undefined,
      getModelDefs: () => ({}),
      upsertModel: () => ({ success: false }),
      matchesGlob: () => false,
      expandEnvTemplate: () => undefined,
      resolveCredentialKey: () => undefined,
      catalogToDef: (m: Record<string, unknown>) => m,
      enrichFromCatalog: async (m: unknown[]) => m,
    },
  } as unknown as ModelServicePluginHost;
}

const probeWith = async (verdict: Verdict, config: Record<string, unknown> = {}, seen?: PluginEgressMode[]) => {
  const plugin = createPlugin(hostWith(verdict, config, seen)) as unknown as {
    probe?: (o: { provider?: string; model: string; apiKey: string; baseURL: string }) => Promise<Record<string, unknown>>;
  };
  assert.equal(typeof plugin.probe, 'function');
  // The non-existent CLI makes the listing fail deterministically and fast. The
  // OK branch carries the same `...stamp` object, so the mapping under test is
  // identical on both.
  return plugin.probe!({ provider: 'qoder-cli-cn', model: 'auto', apiKey: '', baseURL: 'http://127.0.0.1' });
};

describe('the probe reports the egress the daemon is started on', () => {
  it('a proxied verdict rides the reply with its REDACTED origin', async () => {
    const result = await probeWith({ mode: 'proxy', url: 'http://user:pw@127.0.0.1:7891', origin: 'http://127.0.0.1:7891', reason: 'include' });
    assert.equal(result.egress, 'proxy');
    assert.equal(result.egressProxy, 'http://127.0.0.1:7891');
    // The dialable URL may embed userinfo; the reported one never does.
    assert.equal(String(result.egressProxy).includes('pw'), false);
  });

  it('a direct verdict is reported as direct, with no endpoint', async () => {
    const result = await probeWith({ mode: 'direct', reason: 'unlisted' });
    assert.equal(result.egress, 'direct');
    assert.equal(result.egressProxy, undefined);
  });

  it('a FAILED probe still states which egress it failed on', async () => {
    // Both branches must carry the stamp: a red verdict whose egress is missing
    // sends the operator to check the key when the real cause is the egress.
    const result = await probeWith({ mode: 'proxy', url: 'http://127.0.0.1:7891', origin: 'http://127.0.0.1:7891', reason: 'include' });
    assert.equal(result.ok, false);
    assert.equal(result.egress, 'proxy');
    assert.equal(result.egressProxy, 'http://127.0.0.1:7891');
  });

  it('the console switch is passed through to the egress seam', async () => {
    // Without this the setting would be stored and never read — the operator
    // would flip it and watch nothing change, because inference, pulls, sign-in
    // and quota all resolve their egress HERE. The probe asks the seam more than
    // once (the reported stamp and the daemon's dial), so every answer must
    // carry the setting, not just the first.
    const seen: PluginEgressMode[] = [];
    await probeWith({ mode: 'direct', reason: 'unlisted' }, { egress: 'proxy' }, seen);
    assert.ok(seen.length > 0);
    assert.ok(seen.every((m) => m === 'proxy'), `every seam call carries the switch: ${seen.join(',')}`);
    assert.equal((await probeWith({ mode: 'direct', reason: 'unlisted' }, { egress: 'proxy' })).egress, 'proxy');
  });

  it('an untouched switch follows the split, and a junk value is treated as untouched', async () => {
    const seen: PluginEgressMode[] = [];
    await probeWith({ mode: 'direct', reason: 'unlisted' }, {}, seen);
    assert.ok(seen.length > 0);
    assert.ok(seen.every((m) => m === 'inherit'), `omitted switch = inherit: ${seen.join(',')}`);
    const junk: PluginEgressMode[] = [];
    await probeWith({ mode: 'direct', reason: 'unlisted' }, { egress: 'proxy-ish' }, junk);
    assert.ok(junk.every((m) => m === 'inherit'), 'an unrecognized value must never be forwarded as an egress');
  });
});
