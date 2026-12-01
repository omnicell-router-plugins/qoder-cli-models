import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { accountFrom, credentialStamp, isAccountSwitch } from '../account.js';

describe('credential stamp', () => {
  it('is absent with no login and changes when the CLI writes a new one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-auth-'));
    try {
      const auth = join(dir, '.auth');
      mkdirSync(auth, { recursive: true });
      // Nothing written by a CLI yet: there is no change to watch for.
      assert.equal(credentialStamp('cn', dir), undefined);
      writeFileSync(join(auth, 'user'), 'token-for-account-a');
      const before = credentialStamp('cn', dir);
      assert.ok(before);
      // `qoderclicn login` under another account rewrites the file.
      writeFileSync(join(auth, 'user'), 'token-for-account-b-that-is-longer');
      const after = credentialStamp('cn', dir);
      assert.notEqual(after, before);
      // Same bytes, new mtime (a re-login that lands the same length) is still a change.
      writeFileSync(join(auth, 'user'), 'token-for-account-b-that-is-longer');
      const past = new Date(Date.now() - 60_000);
      utimesSync(join(auth, 'user'), past, past);
      assert.notEqual(credentialStamp('cn', dir), after);
      // A logout removes the credential; the stamp must move again, not vanish
      // into "no change", or a stale daemon would keep serving the old account.
      rmSync(join(auth, 'user'));
      assert.equal(credentialStamp('cn', dir), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores a directory that shares a credential name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-auth-'));
    try {
      mkdirSync(join(dir, '.auth', 'user'), { recursive: true });
      assert.equal(credentialStamp('intl', dir), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('account identity', () => {
  it('keeps the fields that name the login and drops the rest', () => {
    // A real `daemon.accountInfo()` reports more than this (name, organization,
    // token source); only the three that identify a login are kept.
    const reported = { userId: ' user-a ', email: '', subscriptionType: 'Teams', organization: 'ignored' };
    assert.deepEqual(accountFrom(reported), { accountId: 'user-a', plan: 'Teams' });
    assert.equal(accountFrom({}), undefined);
    assert.equal(accountFrom(null), undefined);
    assert.equal(accountFrom({ userId: 42 }), undefined);
  });

  it('reports a switch only when both logins are named and differ', () => {
    assert.equal(isAccountSwitch({ accountId: 'a' }, { accountId: 'b' }), true);
    assert.equal(isAccountSwitch({ accountId: 'a' }, { accountId: 'a', plan: 'Pro' }), false);
    assert.equal(isAccountSwitch(undefined, { accountId: 'b' }), false);
    assert.equal(isAccountSwitch({ accountId: 'a' }, { plan: 'Free' }), false);
  });
});
