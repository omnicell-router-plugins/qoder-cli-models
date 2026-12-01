/**
 * qoder-cli-models tests: the daemon cache follows the CLI's login.
 *
 * `DaemonCache` takes its CLI lookup, its daemon factory, and its login stamp as
 * a source, so the watch is exercised over a fake daemon instead of a real CLI.
 * Production wires the SDK source; the cache logic — re-ask on a moved stamp,
 * restart when the CLI refuses it, and tell the session hub who is now in charge
 * — is the part that decides whether a login switch needs a gateway restart. The
 * stamp itself (file signatures, account projection) is covered by
 * `account.test.ts`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DaemonCache } from '../runtime.js';
import type { Daemon, DaemonSource } from '../runtime.js';

/**
 * A daemon over one account. It reads the CLI's login when it starts, and again
 * when it is handed new credentials; `acceptsOverride = false` models a CLI that
 * will not take credentials on a live daemon, which sends the cache to restart it.
 */
class FakeDaemon {
  state = 'ready';
  overrides = 0;
  stops = 0;
  acceptsOverride = true;
  served: string;

  constructor(private readonly login: () => string) {
    this.served = login();
  }

  async auth(payload?: unknown): Promise<boolean> {
    if (!payload) return this.state === 'ready';
    this.overrides += 1;
    if (!this.acceptsOverride) return false;
    this.served = this.login();
    return true;
  }

  async accountInfo(): Promise<{ userId?: string }> {
    return { userId: this.served };
  }

  async stop(): Promise<void> {
    this.stops += 1;
    this.state = 'stopped';
  }
}

interface Harness {
  cache: DaemonCache;
  started: FakeDaemon[];
  notices: Array<string | undefined>;
  /** What the CLI's credential files name right now. */
  login: string;
  /** Their signature; `undefined` means no login has ever been written. */
  stamp: string | undefined;
  /** Env var holding a PAT, when the operator set one. */
  pat: string | undefined;
  /** Make the NEXT start reject, to see what a failed restart leaves behind. */
  failNextStart: boolean;
}

function harness(login = 'user-A', stamp: string | undefined = 's1', secret: string | undefined = undefined): Harness {
  const started: FakeDaemon[] = [];
  const notices: Array<string | undefined> = [];
  const h: Harness = { cache: undefined as unknown as DaemonCache, started, notices, login, stamp, pat: secret, failNextStart: false };
  const source: DaemonSource = {
    // The fake CLI path is whatever the test asked for; none means "not installed".
    cliFor: (_region, explicitCli) => explicitCli,
    start: async (_region, _cli, credential) => {
      if (h.failNextStart) throw new Error('CLI vanished');
      // A machine-login daemon serves whoever the terminal logged in; a console
      // credential serves its own account and keeps serving it.
      const daemon = new FakeDaemon(() => (credential.door === 'machine' ? h.login : 'token-account'));
      started.push(daemon);
      return daemon as unknown as Daemon;
    },
    stampOf: () => h.stamp,
  };
  h.cache = new DaemonCache(source);
  h.cache.onAccountSwitch('cn', undefined, (account) => notices.push(account?.accountId));
  return h;
}

/** The operator ran `qoderclicn login`: the files name a new account, and their signature moves. */
function loginAs(h: Harness, account: string, stamp: string): void {
  h.login = account;
  h.stamp = stamp;
}

const CN = 'C:/bin/qoderclicn.exe';

describe('daemon cache', () => {
  it('serves every request from one daemon per binary', async () => {
    const h = harness();
    const first = await h.cache.entry('cn', CN);
    const second = await h.cache.entry('cn', CN);

    assert.equal(h.started.length, 1, 'a login that never moved must not restart anything');
    assert.equal(second.daemon, first.daemon);
    assert.equal(first.account?.accountId, 'user-A');
    assert.equal(await h.cache.accountId('cn', CN), 'user-A');
    assert.deepEqual(h.notices, [], 'no switch, no notice');
  });

  it('keeps the two regions on their own daemons', async () => {
    const h = harness();
    await h.cache.entry('cn', CN);
    await h.cache.entry('intl', 'C:/bin/qodercli.exe');
    assert.equal(h.started.length, 2, 'international and China are two accounts');
  });

  it('re-asks a live daemon when the login files move', async () => {
    const h = harness();
    const entry = await h.cache.entry('cn', CN);
    const before = entry.daemon;
    loginAs(h, 'user-B', 's2');
    const after = await h.cache.entry('cn', CN);

    assert.equal(after.daemon, before, 'the switch landed on the daemon already running');
    assert.equal(h.started.length, 1, 'no restart, so no gateway restart either');
    assert.equal(h.started[0].overrides, 1);
    assert.equal(after.account?.accountId, 'user-B', 'a request after `login` uses the new account');
    assert.deepEqual(h.notices, ['user-B'], 'the session hub hears the incoming account, not the outgoing one');
  });

  it('restarts on the same binary when the CLI refuses new credentials', async () => {
    const h = harness();
    const entry = await h.cache.entry('cn', CN);
    const outgoing = entry.daemon;
    h.started[0].acceptsOverride = false;
    loginAs(h, 'user-B', 's2');
    const after = await h.cache.entry('cn', CN);

    assert.equal(h.started.length, 2, 'the fallback is a fresh daemon on the same CLI path');
    assert.notEqual(after.daemon, outgoing);
    assert.equal(h.started[0].stops, 1, 'the daemon holding the outgoing login is stopped');
    assert.equal(after.account?.accountId, 'user-B');
    assert.deepEqual(h.notices, ['user-B']);
  });

  it('holds the old daemon when a restart cannot come up', async () => {
    const h = harness();
    await h.cache.entry('cn', CN);
    h.started[0].acceptsOverride = false;
    h.failNextStart = true;
    loginAs(h, 'user-B', 's2');

    await assert.rejects(() => h.cache.entry('cn', CN), /CLI vanished/);
    assert.equal(h.started.length, 1, 'a start that failed produced no daemon');
    assert.equal(h.started[0].stops, 0, 'a daemon is stopped only once its replacement exists');
    assert.equal(h.started[0].served, 'user-A', 'the old daemon keeps serving until the new one is up');
    assert.deepEqual(h.notices, [], 'no notice for a switch that did not land');
  });

  it('re-asks once for concurrent requests over a moved login', async () => {
    const h = harness();
    await h.cache.entry('cn', CN);
    loginAs(h, 'user-B', 's2');

    const both = await Promise.all([h.cache.entry('cn', CN), h.cache.entry('cn', CN)]);
    assert.equal(h.started.length, 1);
    assert.equal(h.started[0].overrides, 1, 'one re-ask, not one per in-flight request');
    assert.equal(both[0].account?.accountId, 'user-B');
    assert.equal(both[1].account?.accountId, 'user-B');
    assert.deepEqual(h.notices, ['user-B'], 'the switch is reported once');
  });

  it('does not announce a re-login that landed the same account', async () => {
    const h = harness();
    await h.cache.entry('cn', CN);
    loginAs(h, 'user-A', 's2');
    const after = await h.cache.entry('cn', CN);

    assert.equal(after.account?.accountId, 'user-A');
    assert.deepEqual(h.notices, [], 'sessions stay valid — the account did not change');
  });

  it('treats an unreadable stamp as no change', async () => {
    // A machine with no login at all must behave exactly as before the watch
    // existed: nothing to re-ask, and no daemon churn on every request.
    const h = harness('user-A', undefined);
    const first = await h.cache.entry('cn', CN);
    const before = first.daemon;
    const again = await h.cache.entry('cn', CN);
    assert.equal(h.started[0].overrides, 0);
    assert.equal(again.daemon, before);
    assert.equal(h.started.length, 1);
  });

  it('leaves the account unknown when the CLI will not name it', async () => {
    const cache = new DaemonCache({
      cliFor: (_region, explicitCli) => explicitCli,
      stampOf: () => 's1',
      start: async () => ({
        state: 'ready',
        auth: async () => true,
        accountInfo: async () => { throw new Error('no account surface'); },
        stop: async () => undefined,
      }) as unknown as Daemon,
    });
    const entry = await cache.entry('cn', CN);
    assert.equal(entry.account, undefined);
    assert.equal(await cache.accountId('cn', CN), undefined, 'unknown never guesses a match');
  });

  it('re-asks after a refusal even when the files look unchanged', async () => {
    // The remote answer said the ACCOUNT was the problem, so the operator may
    // have changed login or plan without the signature moving in a way we caught.
    const h = harness();
    const entry = await h.cache.entry('cn', CN);
    assert.equal(entry.account?.accountId, 'user-A');
    h.login = 'user-C';
    h.cache.forgetStamp('cn');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const after = await h.cache.entry('cn', CN);
    assert.equal(h.started[0].overrides, 1);
    assert.equal(after.account?.accountId, 'user-C');
    assert.deepEqual(h.notices, ['user-C']);
  });

  it('stops every daemon on shutdown', async () => {
    const h = harness();
    const entry = await h.cache.entry('cn', CN);
    const before = entry.daemon;
    await h.cache.stopAll();
    assert.equal(h.started[0].stops, 1);
    const again = await h.cache.entry('cn', CN);
    assert.equal(h.started.length, 2, 'after a stop the next request starts fresh');
    assert.notEqual(again.daemon, before);
  });

  it('refuses a China daemon with no CLI instead of borrowing the international one', async () => {
    const h = harness();
    await assert.rejects(() => h.cache.entry('cn'), /qoderclicn was not found/);
    assert.equal(h.started.length, 0, 'a missing China binary is an error, never a fallback');

    await h.cache.entry('intl');
    assert.equal(h.started.length, 1, 'the international region starts on the SDK default CLI');
  });

  it('leaves a token-backed daemon alone when the machine login moves under it', async () => {
    const h = harness('user-A', 's1', 'QODERCN_live_token');
    const entry = await h.cache.entry('cn', CN, h.pat);
    assert.equal(entry.credential.door, 'token', 'the daemon records whose credential it runs on');
    assert.equal(entry.stamp, undefined, 'a token-backed daemon watches no login files');

    // The operator runs `qoderclicn login` for a different account anyway. The
    // token daemon must not adopt it: the operator asked for the token account.
    loginAs(h, 'user-B', 's2');
    const same = await h.cache.entry('cn', CN, h.pat);
    assert.equal(same.daemon, entry.daemon, 'the token-backed daemon is neither re-authenticated nor restarted');
    assert.equal(h.started[0].overrides, 0);
    assert.equal(h.notices.length, 0, 'no account switch is announced for a daemon that did not move');

    // The machine door is still its own daemon, on the account the terminal moved.
    const machine = await h.cache.entry('cn', CN);
    assert.notEqual(machine.daemon, entry.daemon, 'one binary, two credentials, two daemons');
    assert.equal(machine.account?.accountId, 'user-B');
    assert.equal(h.started.length, 2);
  });

  it('needs no CLI login when a token is available, but still needs the binary', async () => {
    const h = harness('user-A', undefined, 'QODERCN_live_token');
    await assert.rejects(() => h.cache.entry('cn', undefined, h.pat), /qoderclicn was not found/);
    await h.cache.entry('intl', CN, h.pat);
    assert.equal(h.started.length, 1);
  });
});
