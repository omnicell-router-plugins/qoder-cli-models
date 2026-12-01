// Which key one call runs on, and that a used credential is what the daemon
// reaper may stop. Both are pure seams: the credential fallback decides whether a
// console-authorized provider answers at all, and the idle reaper decides which
// CLI processes survive.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { credentialKeyFor } from '../provider.js';
import { DaemonCache, type Daemon } from '../runtime.js';
import type { BridgeCredential } from '../credential.js';

describe('credentialKeyFor', () => {
  it('uses the per-call credential when core resolved one', () => {
    assert.equal(credentialKeyFor('QODERCN_picked', 'QODERCN_head'), 'QODERCN_picked');
  });

  it('falls back to the boot-baked head on a single-credential chain', () => {
    // Core passes no credential for a one-member chain; without this fallback the
    // call ran on the machine login and a console-only provider answered 401.
    assert.equal(credentialKeyFor(undefined, 'QODERCN_only'), 'QODERCN_only');
  });

  it('treats a blank baked key as "no OCR credential" — the machine door', () => {
    assert.equal(credentialKeyFor(undefined, ''), undefined);
    assert.equal(credentialKeyFor('   ', ''), undefined);
    assert.equal(credentialKeyFor(undefined, undefined), undefined);
  });
});

/** A daemon that records its own stop, and nothing else. */
function fakeDaemon(): Daemon & { stopped: boolean } {
  const daemon = {
    stopped: false,
    state: 'ready' as const,
    async stop() { daemon.stopped = true; },
    async auth() { return true; },
    async accountInfo() { return { userId: 'u', email: 'a@b.c', subscriptionType: 'teams' }; },
  };
  return daemon as unknown as Daemon & { stopped: boolean };
}

function credential(door: BridgeCredential['door'], id: string): BridgeCredential {
  return { door, id, auth: { type: 'qodercli' } as BridgeCredential['auth'] };
}

function cacheWith(
  entries: Array<{ region: 'intl' | 'cn'; credential: BridgeCredential; daemon: Daemon & { stopped: boolean } }>,
  now: () => number = Date.now,
): DaemonCache {
  return new DaemonCache({
    cliFor: () => 'C:\\cli\\qodercli.exe',
    start: async (region) => {
      const found = entries.find((e) => e.region === region && !e.daemon.stopped);
      return found ? found.daemon : fakeDaemon();
    },
    stampOf: () => undefined,
  }, now);
}

describe('idle daemon reaping', () => {
  const NOW = 1_700_000_000_000;

  it('stops a daemon nobody asked for, and keeps one with a live query', async () => {
    let clock = NOW;
    const idle = fakeDaemon();
    const live = fakeDaemon();
    const cache = cacheWith([
      { region: 'intl', credential: credential('token', 'key:aaaa'), daemon: idle },
      { region: 'cn', credential: credential('token', 'key:bbbb'), daemon: live },
    ], () => clock);
    // One cache keys by region+credential, so these are two entries in one map.
    await cache.entry('intl', undefined, 'QODER_a');
    await cache.entry('cn', undefined, 'QODERCN_b');

    assert.deepEqual(await cache.reapIdle(0, () => false), [], 'a zero window disables reaping');

    // The hub answers "live" for the China credential only: the idle one is reaped
    // and the busy one must survive a mid-turn stop.
    clock = NOW + 60 * 60_000;
    const kept = await cache.reapIdle(30 * 60_000, (region, id) => region === 'cn' && id.startsWith('key:'));
    assert.equal(kept.length, 1, 'one daemon is reaped, the live one is not');
    assert.equal(idle.stopped, true);
    assert.equal(live.stopped, false);
  });

  it('skips a daemon whose credential is currently refreshing', async () => {
    let clock = NOW;
    const d = fakeDaemon();
    const cache = cacheWith([{ region: 'intl', credential: credential('token', 'key:cccc'), daemon: d }], () => clock);
    const entry = await cache.entry('intl', undefined, 'QODER_c');
    (entry as { refreshing?: Promise<void> }).refreshing = new Promise(() => undefined);
    clock = NOW + 60 * 60_000;
    const kept = await cache.reapIdle(30 * 60_000, () => false);
    assert.deepEqual(kept, []);
    assert.equal(d.stopped, false);
  });
});
