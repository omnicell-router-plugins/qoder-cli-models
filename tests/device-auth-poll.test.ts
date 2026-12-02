// The poll seam against a fake vendor: the token goes into the bundle, and the
// account profile read is best-effort naming only. No real network is dialed.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { initDeviceAuthHost, pollDeviceLogin, startDeviceLogin } from '../device-auth.js';
import { loadBundle } from '../device-bundle.js';

type Host = Parameters<typeof initDeviceAuthHost>[0];

interface Call {
  url: string;
  init?: RequestInit;
}

function fakeHost(dir: string, calls: Call[], userInfo: () => Response | Promise<Response>): Host {
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    if (url.includes('/api/v1/deviceToken/poll')) {
      return new Response(
        JSON.stringify({ token: 'device-token-1', refresh_token: 'refresh-1', user_id: 'user-1', expires_in: 3600 }),
        { status: 200 }
      );
    }
    if (url.endsWith('/api/v1/userinfo')) return await userInfo();
    return new Response('', { status: 404 });
  };
  return { ocrHome: () => dir, fetch, config: () => ({}) } as unknown as Host;
}

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-poll-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('device poll + account label', () => {
  it('returns the account display name and sends the fresh token as a bearer', async () => {
    const dir = scratch();
    const calls: Call[] = [];
    initDeviceAuthHost(fakeHost(dir, calls, () => new Response(JSON.stringify({ name: 'Ada Lovelace', email: 'ada@example.com' }), { status: 200 })));
    const provider = 'test-qoder-cn-label';
    await startDeviceLogin(provider, 'cn');

    const result = await pollDeviceLogin(provider, 'cn');
    assert.deepEqual(result, { done: true, token: 'device-token-1', label: 'Ada Lovelace' });
    assert.equal(loadBundle(dir, 'cn', 'device-token-1')?.refreshToken, 'refresh-1');

    const info = calls.find((c) => c.url.endsWith('/api/v1/userinfo'));
    assert.ok(info, 'the profile endpoint was asked');
    assert.equal(new Headers(info.init?.headers).get('authorization'), 'Bearer device-token-1');
  });

  it('still completes the login when the profile read fails', async () => {
    const dir = scratch();
    const calls: Call[] = [];
    initDeviceAuthHost(fakeHost(dir, calls, () => new Response('nope', { status: 401 })));
    const provider = 'test-qoder-cn-no-label';
    await startDeviceLogin(provider, 'cn');

    const result = await pollDeviceLogin(provider, 'cn');
    assert.deepEqual(result, { done: true, token: 'device-token-1' });
  });

  it('shares one in-flight poll so a slow profile read never reports the session missing', async () => {
    const dir = scratch();
    const calls: Call[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    initDeviceAuthHost(
      fakeHost(dir, calls, () => gate.then(() => new Response(JSON.stringify({ name: 'Ada Lovelace' }), { status: 200 })))
    );
    const provider = 'test-qoder-cn-overlap';
    await startDeviceLogin(provider, 'cn');

    // The console's timer fires without awaiting the previous answer: the second
    // call lands while the first is still reading the profile.
    const first = pollDeviceLogin(provider, 'cn');
    const second = pollDeviceLogin(provider, 'cn');
    release();
    const [a, b] = await Promise.all([first, second]);

    assert.deepEqual(a, { done: true, token: 'device-token-1', label: 'Ada Lovelace' });
    assert.deepEqual(b, a);
    assert.equal(calls.filter((c) => c.url.includes('/api/v1/deviceToken/poll')).length, 1);
    assert.equal(calls.filter((c) => c.url.endsWith('/api/v1/userinfo')).length, 1);
  });
});
