// The operator's proxy split must reach the CLI CHILD.
//
// A daemon-backed plugin cannot use `host.fetch` — the child does its own networking —
// so the egress arrives as `startDaemon({ proxy })`, read from `host.egressProxyFor`
// (ADR-0022). Three properties make that safe, and each is a silent bug when missing:
//  1. the egress is part of the daemon cache KEY (a child cannot be re-dialled, so a split
//     change must start a new daemon, never reuse one on the old egress);
//  2. a login restart keeps the egress (it is about the LOGIN, not the egress);
//  3. a live session opened under another egress is released — same treatment an account
//     change already gets, because the child under it cannot be redirected.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DaemonCache, type Daemon } from '../runtime.js';
import { SessionHub } from '../hub.js';
import type { BridgeSession, OpenSpec, SessionOpener } from '../session.js';

function fakeDaemon(): Daemon & { stopped: boolean } {
  const daemon = {
    stopped: false,
    state: 'ready' as const,
    async stop() { daemon.stopped = true; },
    async auth() { return true; },
    async accountInfo() { return { userId: 'u', email: 'a@b.c', subscriptionType: 'pro' }; },
  };
  return daemon as unknown as Daemon & { stopped: boolean };
}

/** A source that records the proxy it was asked to start on. */
function recordingSource(): {
  source: ConstructorParameters<typeof DaemonCache>[0];
  started: (string | undefined)[];
} {
  const started: (string | undefined)[] = [];
  return {
    started,
    source: {
      cliFor: () => 'C:\\cli\\qodercli.exe',
      start: async (_region, _cli, _credential, proxy) => {
        started.push(proxy);
        return fakeDaemon();
      },
      stampOf: () => undefined,
    },
  };
}

describe('the split reaches the CLI child', () => {
  it('starts the daemon on the proxy it was given', async () => {
    const { source, started } = recordingSource();
    const cache = new DaemonCache(source);
    const entry = await cache.entry('intl', undefined, 'QODER_abc', 'http://127.0.0.1:7891');
    assert.deepEqual(started, ['http://127.0.0.1:7891']);
    assert.equal(entry.proxy, 'http://127.0.0.1:7891');
  });

  it('keeps one daemon per EGRESS — two proxy settings never share a child', async () => {
    const { source, started } = recordingSource();
    const cache = new DaemonCache(source);

    await cache.entry('intl', undefined, 'QODER_abc', 'http://127.0.0.1:7891');
    await cache.entry('intl', undefined, 'QODER_abc', 'http://127.0.0.1:7892');
    await cache.entry('intl', undefined, 'QODER_abc', undefined);

    assert.equal(started.length, 3, 'each egress is its own daemon');
    assert.deepEqual(started, ['http://127.0.0.1:7891', 'http://127.0.0.1:7892', undefined]);

    // The same egress still reuses its daemon (no fourth start).
    await cache.entry('intl', undefined, 'QODER_abc', 'http://127.0.0.1:7891');
    assert.equal(started.length, 3);
  });

  it('a login restart stays on the same egress', async () => {
    const { source, started } = recordingSource();
    const cache = new DaemonCache(source);
    const entry = await cache.entry('intl', undefined, 'QODER_abc', 'http://127.0.0.1:7891');

    await (cache as unknown as { replace: (e: unknown, s: string) => Promise<void> })
      .replace(entry, 'stamp-2');

    assert.deepEqual(started, ['http://127.0.0.1:7891', 'http://127.0.0.1:7891']);
  });

  it('direct is the default — passing no proxy keeps the pre-existing behaviour', async () => {
    const { source, started } = recordingSource();
    const cache = new DaemonCache(source);
    const entry = await cache.entry('intl', undefined, 'QODER_abc');
    assert.deepEqual(started, [undefined]);
    assert.equal(entry.proxy, undefined);
  });
});

/** A bridge session that answers immediately, so `handle` does not stay parked. */
function stubOpener(seen: OpenSpec[]): SessionOpener {
  return {
    async open(spec) {
      seen.push(spec);
      const step = async () => ({ kind: 'text' as const, text: 'ok' });
      const session = {
        pendingIds: () => [] as string[],
        close: async () => undefined,
        pushUser: () => step(),
        settleTools: () => step(),
        setDeltaListener: () => undefined,
        interrupt: () => undefined,
      } as unknown as BridgeSession;
      return { session, first: step() };
    },
  };
}

describe('a live session does not survive an egress change', () => {
  it('releases the query (keeps the persisted id) when the proxy changes', async () => {
    // Same rule the account switch already follows: a child dials the egress it started
    // on, so a query opened under another one cannot be redirected. The persisted id
    // survives — a transcript is not bound to an egress.
    const seen: OpenSpec[] = [];
    let proxy: string | undefined = 'http://127.0.0.1:7891';
    const hub = new SessionHub(stubOpener(seen), () => ({
      cwd: 'C:\\work',
      timeoutMs: 60_000,
      ...(proxy ? { proxy } : {}),
    }));

    await hub.handle('sess-1', [{ role: 'user', content: 'one' }], [], 'm');
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.proxy, 'http://127.0.0.1:7891');

    // Same egress: the live query is reused, no second open.
    await hub.handle('sess-1', [{ role: 'user', content: 'one-b' }], [], 'm');
    assert.equal(seen.length, 1, 'the same egress reuses the live query');

    // Move the split, then send another turn: the stale query must be released.
    proxy = 'http://127.0.0.1:7892';
    await hub.handle('sess-1', [{ role: 'user', content: 'two' }], [], 'm');

    assert.equal(seen.length, 2, 'a new egress opens a new query');
    assert.equal(seen[1]!.proxy, 'http://127.0.0.1:7892');
  });
});
