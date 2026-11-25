import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkCliQuota, quotaFromUsage } from '../quota.js';

describe('CLI quota', () => {
  it('derives remaining from the credit legs and skips an unavailable org package', () => {
    const parsed = quotaFromUsage({
      userQuota: { total: 2310, used: 4, remaining: 2306, percentage: 1 },
      orgResourcePackage: { available: false, used: 0, cap: -1, remaining: 0 },
      isQuotaExceeded: false,
      expiresAt: 1797436800000,
    }, 'Teams');
    assert.ok(parsed);
    assert.equal(parsed.plan, 'Teams');
    assert.equal(parsed.windows.length, 1);
    const window = parsed.windows[0];
    assert.equal(window?.name, 'Teams');
    assert.equal(window?.used, 4);
    assert.equal(window?.total, 2310);
    assert.ok(Math.abs((window?.remainingPct ?? 0) - (2306 / 2310) * 100) < 1e-9);
    assert.equal(window?.resetAt, 1797436800000);
  });

  it('keeps an available org package and treats a missing plan as credits', () => {
    const parsed = quotaFromUsage({
      userQuota: { total: 100, remaining: 25 },
      orgResourcePackage: { available: true, used: 10, cap: 50, remaining: 40 },
      expiresAt: 1735689600,
    });
    assert.equal(parsed?.windows[0]?.nameCode, 'credits');
    assert.equal(parsed?.windows[0]?.used, 75);
    assert.equal(parsed?.windows[1]?.nameCode, 'orgPool');
    assert.equal(parsed?.windows[1]?.total, 50);
    assert.equal(parsed?.windows[0]?.resetAt, 1735689600000);
  });

  it('reports a signed-out CLI as auth and does not call a second account', async () => {
    const outcome = await checkCliQuota({ providerId: 'qoder-cli-cn', key: '' }, 'cn', async () => ({ authed: false }));
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.reason, 'auth');
    assert.match(outcome.http?.detail ?? '', /qoderclicn login/);
  });
});
