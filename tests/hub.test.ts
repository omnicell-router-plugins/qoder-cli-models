import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BridgeInputError } from '../errors.js';
import { fingerprint } from '../messages.js';
import { SessionHub } from '../hub.js';
import { SessionMap } from '../session-map.js';
import type { BridgeSession, BridgeStep, OpenSpec, SessionOpener, ToolResultInput } from '../session.js';

describe('SessionHub', () => {
  it('seeds a new session with the client transcript, then sends only the delta', async () => {
    const log: string[] = [];
    const hub = new SessionHub(opener(log), () => ({ cwd: 'C:\\work', timeoutMs: 0 }));
    const tools = [{ type: 'function' as const, function: { name: 'bash', parameters: { type: 'object' } } }];
    const first = await hub.handle('sess-1', [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: 'ack' },
      { role: 'user', content: 'list files' },
    ], tools, 'qmodel/flash');
    assert.equal(first.kind, 'tools');
    assert.match(log[0] ?? '', /User:\nearlier/);
    assert.match(log[0] ?? '', /Assistant:\nack/);
    assert.match(log[0] ?? '', /User:\nlist files:be brief:bash:$/);

    const second = await hub.handle('sess-1', [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'list files' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'a.ts' },
    ], tools, 'qmodel/flash');
    assert.equal(second.kind, 'text');
    if (second.kind === 'text') assert.equal(second.text, 'done');
    assert.deepEqual(log.slice(1), ['tools:call_1']);

    await hub.handle('sess-1', [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'list files' },
      { role: 'user', content: 'now count them' },
    ], tools, 'qmodel/flash');
    assert.deepEqual(log.at(-1), 'user:now count them');
  });

  it('keeps two OCR sessions apart', async () => {
    const log: string[] = [];
    const hub = new SessionHub(opener(log), () => ({ cwd: 'C:\\work', timeoutMs: 0 }));
    await hub.handle('sess-a', [{ role: 'user', content: 'a' }], [], 'm');
    await hub.handle('sess-b', [{ role: 'user', content: 'b' }], [], 'm');
    assert.deepEqual(log, ['open:m:a:::', 'open:m:b:::']);
  });

  it('resumes the persisted Qoder id and records the id the SDK stamps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-hub-'));
    try {
      const map = new SessionMap(join(dir, 'sessions.json'), 10);
      const qoder = '00000000-0000-4000-8000-0000000000aa';
      map.bind('intl:sess-1', qoder, fingerprint('m', '', []));
      await map.flushed();
      const log: string[] = [];
      const hub = new SessionHub(opener(log), () => ({ cwd: 'C:\\work', timeoutMs: 0, sessionMap: map }));
      await hub.handle('sess-1', [{ role: 'user', content: 'again' }], [], 'm');
      assert.equal(log[0], `open:m:again:::${qoder}`);
      const stamped = '00000000-0000-4000-8000-0000000000bb';
      log.length = 0;
      const fresh = new SessionHub(opener(log, stamped), () => ({ cwd: 'C:\\work', timeoutMs: 0, sessionMap: map }));
      await fresh.handle('sess-2', [{ role: 'user', content: 'new' }], [], 'm');
      await map.flushed();
      assert.equal(map.resumeId('intl:sess-2'), stamped);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not resume a tool result after the live query is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-hub-'));
    try {
      const map = new SessionMap(join(dir, 'sessions.json'), 10);
      map.bind('intl:sess-1', '00000000-0000-4000-8000-0000000000aa', fingerprint('m', '', []));
      const log: string[] = [];
      const hub = new SessionHub(opener(log), () => ({ cwd: 'C:\\work', timeoutMs: 0, sessionMap: map }));
      await assert.rejects(
        () => hub.handle('sess-1', [{ role: 'tool', tool_call_id: 'call_1', content: 'ok' }], [], 'm'),
        BridgeInputError,
      );
      assert.deepEqual(log, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('seeds the client transcript when the CLI rejects the resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-hub-'));
    try {
      const map = new SessionMap(join(dir, 'sessions.json'), 10);
      const qoder = '00000000-0000-4000-8000-0000000000cc';
      const stamped = '00000000-0000-4000-8000-0000000000dd';
      map.bind('intl:sess-1', qoder, fingerprint('m', '', []));
      await map.flushed();
      const seen: { resume?: string; firstUser: string }[] = [];
      const hub = new SessionHub({
        async open(spec) {
          seen.push({ ...(spec.resume ? { resume: spec.resume } : {}), firstUser: spec.firstUser });
          if (spec.resume) {
            const session = new FakeSession([]);
            return { session, first: Promise.reject(new Error('resume rejected: session not found')) };
          }
          spec.onQoderSessionId?.(stamped);
          const session = new FakeSession([]);
          return { session, first: session.pushUser(spec.firstUser) };
        },
      }, () => ({ cwd: 'C:\\work', timeoutMs: 0, sessionMap: map }));
      await hub.handle('sess-1', [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'old answer' },
        { role: 'user', content: 'again' },
      ], [], 'm');
      assert.equal(seen[0]?.resume, qoder);
      assert.equal(seen[0]?.firstUser, 'again');
      assert.equal(seen[1]?.resume, undefined);
      assert.match(seen[1]?.firstUser ?? '', /first/);
      assert.match(seen[1]?.firstUser ?? '', /old answer/);
      assert.match(seen[1]?.firstUser ?? '', /again/);
      await map.flushed();
      assert.equal(map.resumeId('intl:sess-1'), stamped);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reopens when the tool schema changes and refuses a tool result aimed at the old session', async () => {
    const log: string[] = [];
    const hub = new SessionHub(opener(log), () => ({ cwd: 'C:\\work', timeoutMs: 0 }));
    await hub.handle('sess-1', [{ role: 'user', content: 'go' }], [
      { type: 'function', function: { name: 'bash', parameters: {} } },
    ], 'm');
    await assert.rejects(
      () => hub.handle('sess-1', [{ role: 'tool', tool_call_id: 'call_1', content: 'ok' }], [
        { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } } },
      ], 'm'),
      BridgeInputError,
    );
    assert.ok(log.includes('close'));
  });
});

function opener(log: string[], stamped?: string): SessionOpener {
  return {
    async open(spec: OpenSpec) {
      log.push(`open:${spec.model}:${spec.firstUser}:${spec.system}:${spec.tools.map((tool) => tool.name).join('+')}:${spec.resume ?? ''}`);
      if (stamped) spec.onQoderSessionId?.(stamped);
      const session = new FakeSession(log);
      return { session, first: session.pushUser(spec.firstUser) };
    },
  };
}

class FakeSession implements BridgeSession {
  private pending: string[] = [];
  constructor(private readonly log: string[]) {}
  pendingIds(): string[] { return [...this.pending]; }
  setDeltaListener(): void {}
  async pushUser(text: string): Promise<BridgeStep> {
    if (!this.log.at(-1)?.startsWith('open:')) this.log.push(`user:${text}`);
    this.pending = ['call_1'];
    return { kind: 'tools', text: null, calls: [{ id: 'call_1', name: 'bash', arguments: '{}' }] };
  }
  async settleTools(results: ToolResultInput[]): Promise<BridgeStep> {
    this.log.push(`tools:${results.map((result) => result.id).join(',')}`);
    this.pending = [];
    return { kind: 'text', text: 'done' };
  }
  interrupt(): void {}
  async close(): Promise<void> { this.log.push('close'); }
}
