/**
 * qoder-cli-models tests: what a refusal tells the operator.
 *
 * `remoteFailure` is the only place the plugin decides advice, and the decision it
 * got wrong first is the one worth pinning: Qoder answers a spent account and an
 * unentitled model with the SAME pricing-link text, so the verdict comes from the
 * credit read and the two must not be swapped. A spent account that is reported as
 * a plan problem sends the operator to change a route that was fine; a plan problem
 * reported as spent tells them to wait for a reset that will not help.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { remoteFailure } from '../runtime.js';
import { BridgeAuthError, BridgeEntitlementError, BridgeQuotaError } from '../errors.js';
import { credentialFor } from '../credential.js';
import type { CliUsage } from '../quota.js';

/** The daemon surface the classifier is allowed to ask about. */
function daemon(usage: CliUsage | null | (() => Promise<CliUsage | null>)) {
  return {
    getUsageInfo: async () => (typeof usage === 'function' ? usage() : usage),
  };
}

/** The refusal Qoder actually sends, captured off a live Teams login. */
const PRICING_REFUSAL = 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com.cn/pricing?client=qoder"}';

const ACCOUNT = { userId: '019861bf-0000-4000-8000-000000000001', email: 'k****s@team.example.com', plan: 'teams' };

/** The numbers behind that refusal: personal pool drained, no org package. */
const SPENT: CliUsage = {
  userQuota: { total: 2310, used: 2310, remaining: 0, percentage: 100 },
  orgResourcePackage: { used: 0, cap: -1, remaining: 0, available: false },
  isQuotaExceeded: false,
  expiresAt: 1797336085870,
};

/** The same refusal from an account that still has credit — a plan question. */
const AVAILABLE: CliUsage = {
  userQuota: { total: 6000, used: 4726, remaining: 1274, percentage: 79 },
  orgResourcePackage: { used: 0, cap: -1, remaining: 0, available: false },
  isQuotaExceeded: false,
  expiresAt: 1797336085870,
};

describe('refusal advice', () => {
  it('calls the pricing link a spent account when the credit is gone', async () => {
    const err = await remoteFailure(new Error(PRICING_REFUSAL), 'cn', {
      daemon: daemon(SPENT), account: ACCOUNT, model: 'qfmodel',
    });
    assert.ok(err instanceof BridgeQuotaError, `expected a quota refusal, got ${err.name}`);
    const m = err.message;
    assert.match(m, /k\*\*\*\*s@team\.example\.com/); // names whose account it is
    assert.match(m, /2310\/2310 credits used, 0 left/);
    assert.match(m, /resets 2026-12-15/);
    assert.match(m, /qoder\.com\.cn\/pricing\?client=qoder/);
    assert.doesNotMatch(m, /plan does not cover/, 'a spent account must not be called a plan problem');
    assert.doesNotMatch(m, /^Error:/);
  });

  it('calls the same link a plan question when credit is left', async () => {
    const err = await remoteFailure(new Error(PRICING_REFUSAL), 'cn', {
      daemon: daemon(AVAILABLE), account: ACCOUNT, model: 'qfmodel',
    });
    assert.ok(err instanceof BridgeEntitlementError, `expected an entitlement refusal, got ${err.name}`);
    assert.match(err.message, /the plan does not cover it/);
    assert.match(err.message, /credit is not the limit here/);
    assert.match(err.message, /1274 left/);
    assert.doesNotMatch(err.message, /no credit left/, 'an account with credit must not be told to wait for a reset');
  });

  it('keeps an org package as spare credit', async () => {
    const shared: CliUsage = {
      ...SPENT,
      orgResourcePackage: { used: 40, cap: 2000, remaining: 1960, available: true },
    };
    const err = await remoteFailure(new Error(PRICING_REFUSAL), 'cn', { daemon: daemon(shared), model: 'qfmodel' });
    assert.ok(err instanceof BridgeEntitlementError, 'credit sitting in the org pool is not a spent account');
  });

  it('says so when the credit read cannot answer', async () => {
    // No claim either way: an unreadable balance is reported as unknown, because
    // advice is the product here and a wrong one costs the operator a reroute.
    const err = await remoteFailure(new Error(PRICING_REFUSAL), 'cn', {
      daemon: daemon(async () => { throw new Error('daemon is stopping'); }), model: 'qfmodel',
    });
    assert.ok(err instanceof BridgeEntitlementError);
    assert.match(err.message, /no answer/);
    assert.doesNotMatch(err.message, /credit is not the limit/);
  });

  it('reads an explicit spend code without asking the daemon', async () => {
    const err = await remoteFailure(new Error('remoteChat failed (403): {"code":"quota.exceeded"}'), 'intl');
    assert.ok(err instanceof BridgeQuotaError, `expected a quota refusal, got ${err.name}`);
    assert.match(err.message, /qodercli/);
    assert.match(err.message, /no credit left/);
  });

  it('names the account when a dead login reaches it on a 403', async () => {
    const err = await remoteFailure(new Error('inference failed (401): {"code":"auth.token.invalid"}'), 'cn', { account: ACCOUNT });
    assert.ok(err instanceof BridgeAuthError, `expected a login refusal, got ${err.name}`);
    assert.match(err.message, /k\*\*\*\*s@team\.example\.com is no longer accepted/);
    assert.match(err.message, /qoderclicn login/);
  });

  it('names the token when the API rejects the credential we handed it', async () => {
    // Verified against qoderclicn 1.1.100: the daemon starts `ready` on a bad token,
    // then throws this on `auth()`, while `getModels()` would answer zero rows and
    // publish an empty catalog as truth.
    const err = await remoteFailure(
      new Error('The provided access token was rejected by the API'),
      'cn',
      { credential: credentialFor('cn', 'QODERCN_expired_token') },
    );
    assert.ok(err instanceof BridgeAuthError, `expected a credential refusal, got ${err.name}`);
    assert.match(err.message, /refused the personal access token added in the console/);
    assert.match(err.message, /Replace it/);
    assert.doesNotMatch(err.message, /is no longer accepted upstream/, 'no terminal login was ever accepted here');
  });

  it('keeps blaming the terminal login when the machine door dies', async () => {
    // The machine door is the one case where `login` IS the fix, so the refusal
    // must not be dressed up as a console-credential problem.
    const err = await remoteFailure(
      new Error('inference failed (401): {"code":"auth.token.invalid"}'),
      'cn',
      { credential: credentialFor('cn') },
    );
    assert.ok(err instanceof BridgeAuthError);
    assert.match(err.message, /Run `qoderclicn login` again on this machine/);
    assert.match(err.message, /QODERCN_PERSONAL_ACCESS_TOKEN/);
  });

  it('leaves a transport failure exactly as it arrived', async () => {
    const boom = new Error('ECONNREFUSED 127.0.0.1:44178');
    const err = await remoteFailure(boom, 'cn', { daemon: daemon(SPENT), account: ACCOUNT });
    assert.equal(err, boom, 'an unmapped failure is not the plugin\'s to reinterpret');
  });

  it('passes an already-classified refusal through', async () => {
    const known = new BridgeEntitlementError('already advised');
    assert.equal(await remoteFailure(known, 'cn', { daemon: daemon(SPENT) }), known);
  });
});
