// The browser sign-in seam and the bundle it renews from. Everything here is
// pure: URLs, response normalisation and the per-credential bundle file. The
// vendor is never dialed.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { deviceAuthUrl, devicePollUrl, parseDeviceResponse, pkcePair } from '../device-auth.js';
import { bundleKey, dropBundle, isKnownSignInToken, loadBundle, loadDeviceMachineId, needsRefresh, saveBundle, type DeviceBundle } from '../device-bundle.js';

describe('pkce + urls', () => {
  it('generates an RFC 7636 S256 pair in the unreserved alphabet', () => {
    const { verifier, challenge } = pkcePair();
    assert.match(verifier, /^[A-Za-z0-9\-._~]{43,128}$/);
    assert.match(challenge, /^[A-Za-z0-9\-_]{43}$/);
  });

  it('builds the dashboard authorize URL for each edition', () => {
    const intl = new URL(deviceAuthUrl('intl', { nonce: 'n-1', verifier: 'v-1' }, 'mid-1'));
    assert.equal(intl.origin + intl.pathname, 'https://qoder.com/device/selectAccounts');
    assert.equal(intl.searchParams.get('challenge_method'), 'S256');
    assert.equal(intl.searchParams.get('nonce'), 'n-1');
    assert.equal(intl.searchParams.get('machine_id'), 'mid-1');
    assert.equal(intl.searchParams.get('client_id'), 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb');
    assert.equal(new URL(deviceAuthUrl('cn', { nonce: 'n', verifier: 'v' }, 'm')).host, 'qoder.cn');
  });

  it('polls the region gateway with the verifier', () => {
    const url = new URL(devicePollUrl('cn', 'nonce-1', 'verifier-1'));
    assert.equal(url.origin, 'https://openapi.qoder.com.cn');
    assert.equal(url.pathname, '/api/v1/deviceToken/poll');
    assert.equal(url.searchParams.get('verifier'), 'verifier-1');
  });
});

describe('parseDeviceResponse', () => {
  const now = 1_700_000_000_000;

  it('normalizes token, refresh token, uid and seconds-based expiry', () => {
    const entry = parseDeviceResponse(
      { token: 'device-1', refresh_token: 'refresh-1', user_id: 'u-1', expires_in: 3600, refresh_token_expires_at: '2030-01-01T00:00:00Z' },
      now,
    );
    assert.ok(entry);
    assert.equal(entry.token, 'device-1');
    assert.equal(entry.refreshToken, 'refresh-1');
    assert.equal(entry.uid, 'u-1');
    assert.equal(entry.expiresAt, now + 3_600_000);
    assert.equal(entry.refreshExpiresAt, Date.parse('2030-01-01T00:00:00Z'));
  });

  it('accepts epoch seconds and milliseconds, and refuses a tokenless body', () => {
    assert.equal(parseDeviceResponse({ token: 't', expires_at: 1_800_000_000 }, now)?.expiresAt, 1_800_000_000_000);
    assert.equal(parseDeviceResponse({ token: 't', expires_at: 1_800_000_000_000 }, now)?.expiresAt, 1_800_000_000_000);
    assert.equal(parseDeviceResponse({ refresh_token: 'r' }, now), undefined);
    assert.equal(parseDeviceResponse(null, now), undefined);
  });
});

describe('per-credential bundle', () => {
  const bundle: DeviceBundle = {
    token: 'device-1',
    refreshToken: 'refresh-1',
    expiresAt: Date.now() + 3_600_000,
    uid: 'u-1',
    updatedAt: Date.now(),
  };

  it('keys by region AND credential digest, never by the secret', () => {
    const a = bundleKey('cn', 'dt-account-a');
    const b = bundleKey('cn', 'dt-account-b');
    assert.notEqual(a, b, 'two sign-ins must not share one bundle');
    assert.notEqual(bundleKey('cn', 'dt-x'), bundleKey('intl', 'dt-x'), 'editions are separate');
    assert.doesNotMatch(a, /account/, 'the secret never becomes a file key');
  });

  it('round-trips one bundle per credential and preserves the others', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-bundle-'));
    try {
      saveBundle(dir, 'cn', 'dt-account-a', bundle);
      saveBundle(dir, 'cn', 'dt-account-b', { ...bundle, token: 'device-2' });
      assertEquals(loadBundle(dir, 'cn', 'dt-account-a')?.token, 'device-1');
      assertEquals(loadBundle(dir, 'cn', 'dt-account-b')?.token, 'device-2');
      assertEquals(loadBundle(dir, 'intl', 'dt-account-a'), undefined);
      // A hand-edited file never smuggles a tokenless row back in.
      const raw = JSON.parse(readFileSync(join(dir, 'plugins', 'qoder-cli-auth.json'), 'utf8'));
      assert.equal(raw.version, 1);
      assert.doesNotMatch(JSON.stringify(Object.keys(raw.bundles)), /dt-account/);
      dropBundle(dir, 'cn', 'dt-account-a');
      assertEquals(loadBundle(dir, 'cn', 'dt-account-a'), undefined);
      assertEquals(loadBundle(dir, 'cn', 'dt-account-b')?.token, 'device-2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recognizes its own sign-in token even when it carries no dt- prefix', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-bundle-'));
    try {
      // The vendor's token text is opaque; the bundle it leaves behind is the only
      // evidence that this credential came through the browser flow.
      assert.equal(isKnownSignInToken(dir, 'cn', 'opaque-vendor-token'), false);
      saveBundle(dir, 'cn', 'opaque-vendor-token', bundle);
      assert.equal(isKnownSignInToken(dir, 'cn', 'opaque-vendor-token'), true);
      assert.equal(isKnownSignInToken(dir, 'intl', 'opaque-vendor-token'), false);
      assert.equal(isKnownSignInToken(dir, 'cn', 'another-token'), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the device identity and the bundles in one file, neither clobbering the other', () => {
    // Regression: machineId and bundles used to be written by two modules that each
    // rewrote the whole file from their own half — a mint dropped every bundle, and
    // a save dropped the identity, so each sign-in bound a new device.
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-bundle-'));
    try {
      const id = loadDeviceMachineId(dir);
      saveBundle(dir, 'cn', 'token-a', bundle);
      assert.equal(loadDeviceMachineId(dir), id, 'a bundle save must not re-mint the identity');
      assert.equal(loadBundle(dir, 'cn', 'token-a')?.token, 'device-1');

      saveBundle(dir, 'cn', 'token-b', { ...bundle, token: 'device-2' });
      assert.equal(loadDeviceMachineId(dir), id);
      assert.equal(loadBundle(dir, 'cn', 'token-a')?.token, 'device-1');

      dropBundle(dir, 'cn', 'token-a');
      assert.equal(loadDeviceMachineId(dir), id, 'a drop must not re-mint the identity');
      assert.equal(loadBundle(dir, 'cn', 'token-b')?.token, 'device-2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-reads a file changed behind the cache', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-bundle-'));
    try {
      saveBundle(dir, 'cn', 'token-a', bundle);
      assert.equal(loadBundle(dir, 'cn', 'token-a')?.token, 'device-1');
      // A later write (mtime moves) must be visible; the mtime cache must not pin
      // the first read for the life of the process.
      saveBundle(dir, 'cn', 'token-a', { ...bundle, token: 'device-9' });
      assert.equal(loadBundle(dir, 'cn', 'token-a')?.token, 'device-9');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refreshes inside the expiry margin, not after it', () => {
    const now = 1_700_000_000_000;
    assert.equal(needsRefresh({ ...bundle, expiresAt: now + 120_000 }, now), false);
    assert.equal(needsRefresh({ ...bundle, expiresAt: now + 30_000 }, now), true);
    assert.equal(needsRefresh({ ...bundle, expiresAt: now - 1 }, now), true);
  });
});

function assertEquals(actual: unknown, expected: unknown): void {
  assert.equal(actual, expected);
}
