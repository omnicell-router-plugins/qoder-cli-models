import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { contentText, fingerprint } from '../messages.js';
import { SessionHub } from '../hub.js';
import { SessionMap } from '../session-map.js';
import type { BridgeContent, BridgeSession, BridgeStep, OpenSpec, SessionOpener, ToolResultInput } from '../session.js';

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

  it('releases the live query when the machine login switches account, and never resumes the old transcript', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-hub-'));
    try {
      const map = new SessionMap(join(dir, 'sessions.json'), 10);
      const idOf = ['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b2'];
      const log: string[] = [];
      let opened = 0;
      let account = 'user-a';
      const stamper: SessionOpener = {
        async open(spec) {
          const stamp = idOf[opened++] ?? idOf[0]!;
          spec.onQoderSessionId?.(stamp);
          log.push(`open:${spec.model}:${contentText(spec.firstUser)}:${spec.system}:${spec.tools.map((tool) => tool.name).join('+')}:${spec.resume ?? ''}`);
          const session = new FakeSession(log);
          return { session, first: session.pushUser(spec.firstUser) };
        },
      };
      const hub = new SessionHub(stamper, () => ({ cwd: 'C:\\work', timeoutMs: 0, sessionMap: map, account: async () => account }));
      await hub.handle('sess-1', [{ role: 'user', content: 'first' }], [], 'm');
      await map.flushed();
      assert.equal(map.resumeId('intl:sess-1', 'user-a'), idOf[0]);

      // `qoderclicn login` under another account between two turns of one session.
      account = 'user-b';
      await hub.handle('sess-1', [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'second' },
      ], [], 'm');
      // The query opened under the old login is closed, not pushed to.
      assert.ok(log.includes('close'));
      const opens = log.filter((line) => line.startsWith('open:'));
      assert.equal(opens.length, 2);
      // A foreign transcript is not resumed: the new login seeds from the client.
      assert.equal(opens[1]!.endsWith('::'), true);
      assert.match(opens[1] ?? '', /User:\nsecond/);
      await map.flushed();
      assert.equal(map.resumeId('intl:sess-1', 'user-b'), idOf[1]);
      // The old account keeps its own transcript, so switching back resumes it.
      assert.equal(map.resumeId('intl:sess-1', 'user-a'), idOf[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps two credentials on one session apart, and shares one persisted binding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-hub-'));
    try {
      const map = new SessionMap(join(dir, 'sessions.json'), 10);
      const idOf = ['00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2'];
      const log: string[] = [];
      let opened = 0;
      const stamper: SessionOpener = {
        async open(spec) {
          spec.onQoderSessionId?.(idOf[opened++]!);
          log.push(`open:${contentText(spec.firstUser)}:${spec.resume ?? ''}`);
          const session = new FakeSession(log);
          return { session, first: session.pushUser(spec.firstUser) };
        },
      };
      // The account is a property of the credential that made the call.
      const hub = new SessionHub(stamper, () => ({
        cwd: 'C:\\work',
        timeoutMs: 0,
        sessionMap: map,
        account: async (secret?: string) => (secret ? 'user-b' : 'user-a'),
      }));

      await hub.handle('sess-1', [{ role: 'user', content: 'one' }], [], 'm');
      // The same OCR session, now served by a credential added in the console: a
      // different live query, because one CLI process belongs to one account.
      await hub.handle('sess-1', [{ role: 'user', content: 'two' }], [], 'm', 'QODERCN_live_token');
      const opens = log.filter((line) => line.startsWith('open:'));
      assert.equal(opens.length, 2, 'two credentials never share one live query');
      assert.equal(opens[1]?.endsWith(':'), true, 'the console credential seeds its own transcript rather than resuming the machine login\'s');
      await map.flushed();
      // One binding per account under the session's own key: moving the session
      // back to the terminal login resumes what that login wrote.
      assert.equal(map.resumeId('intl:sess-1', 'user-a'), idOf[0]);
      assert.equal(map.resumeId('intl:sess-1', 'user-b'), idOf[1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('seeds the transcript instead of resuming when tool results arrive without a live query', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-hub-'));
    try {
      const map = new SessionMap(join(dir, 'sessions.json'), 10);
      map.bind('intl:sess-1', '00000000-0000-4000-8000-0000000000aa', fingerprint('m', '', []));
      const seen: { firstUser: string; resume?: string }[] = [];
      const hub = new SessionHub({
        async open(spec) {
          seen.push({ firstUser: contentText(spec.firstUser), ...(spec.resume ? { resume: spec.resume } : {}) });
          const session = new FakeSession([]);
          return { session, first: session.pushUser(spec.firstUser) };
        },
      }, () => ({ cwd: 'C:\\work', timeoutMs: 0, sessionMap: map }));
      const step = await hub.handle('sess-1', [
        { role: 'user', content: 'run it' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
      ], [], 'm');
      assert.equal(step.kind, 'tools');
      assert.equal(seen.length, 1);
      // The parked transcript is never resumed: it would replay the same wait.
      assert.equal(seen[0]?.resume, undefined);
      assert.match(seen[0]?.firstUser ?? '', /User:\nrun it/);
      assert.match(seen[0]?.firstUser ?? '', /Tool result:\n\[call_1\] ok/);
      assert.equal(map.resumeId('intl:sess-1'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not resume a parked transcript when the last turn left calls unanswered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-hub-'));
    try {
      const map = new SessionMap(join(dir, 'sessions.json'), 10);
      map.bind('intl:sess-1', '00000000-0000-4000-8000-0000000000aa', fingerprint('m', '', []));
      const seen: { firstUser: string; resume?: string }[] = [];
      const hub = new SessionHub({
        async open(spec) {
          seen.push({ firstUser: contentText(spec.firstUser), ...(spec.resume ? { resume: spec.resume } : {}) });
          const session = new FakeSession([]);
          return { session, first: session.pushUser(spec.firstUser) };
        },
      }, () => ({ cwd: 'C:\\work', timeoutMs: 0, sessionMap: map }));
      await hub.handle('sess-1', [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
        { role: 'user', content: 'never mind' },
      ], [], 'm');
      assert.equal(seen.length, 1);
      assert.equal(seen[0]?.resume, undefined);
      assert.match(seen[0]?.firstUser ?? '', /\[call_1\] bash/);
      assert.match(seen[0]?.firstUser ?? '', /User:\nnever mind/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the interjection when it shares a request with the tool results', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-hub-'));
    try {
      const map = new SessionMap(join(dir, 'sessions.json'), 10);
      const oldId = '00000000-0000-4000-8000-0000000000aa';
      const newId = '00000000-0000-4000-8000-0000000000bb';
      const seen: { firstUser: string; resume?: string }[] = [];
      const closed: string[] = [];
      let opened = 0;
      const hub = new SessionHub({
        async open(spec) {
          seen.push({ firstUser: contentText(spec.firstUser), ...(spec.resume ? { resume: spec.resume } : {}) });
          spec.onQoderSessionId?.(opened++ === 0 ? oldId : newId);
          const session = new FakeSession(closed);
          return { session, first: session.pushUser(spec.firstUser) };
        },
      }, () => ({ cwd: 'C:\\work', timeoutMs: 0, sessionMap: map }));
      const tools = [{ type: 'function' as const, function: { name: 'bash', parameters: {} } }];
      await hub.handle('sess-1', [{ role: 'user', content: 'go' }], tools, 'm');

      const step = await hub.handle('sess-1', [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
        { role: 'user', content: 'also check b' },
      ], tools, 'm');
      assert.equal(step.kind, 'tools');
      assert.equal(seen.length, 2);
      assert.equal(seen[1]?.resume, undefined);
      assert.match(seen[1]?.firstUser ?? '', /Tool result:\n\[call_1\] ok/);
      assert.match(seen[1]?.firstUser ?? '', /User:\nalso check b/);
      assert.ok(closed.includes('close'));
      assert.equal(closed.filter((line) => line === 'close').length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hands late tool results to the rebuilt session as context', async () => {
    const seen: string[] = [];
    const pushes: string[] = [];
    const texts = new TextSession(pushes);
    let opened = 0;
    const hub = new SessionHub({
      async open(spec) {
        seen.push(contentText(spec.firstUser));
        if (opened++ === 0) {
          const session = new FakeSession([]);
          return { session, first: session.pushUser(spec.firstUser) };
        }
        return { session: texts, first: Promise.resolve({ kind: 'text' as const, text: 'ok' }) };
      },
    }, () => ({ cwd: 'C:\\work', timeoutMs: 0 }));
    const tools = [{ type: 'function' as const, function: { name: 'bash', parameters: {} } }];
    await hub.handle('sess-1', [{ role: 'user', content: 'go' }], tools, 'm');
    await hub.handle('sess-1', [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
      { role: 'user', content: 'stop and explain' },
    ], tools, 'm');
    const step = await hub.handle('sess-1', [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
      { role: 'user', content: 'stop and explain' },
      { role: 'tool', tool_call_id: 'call_1', content: 'late output' },
    ], tools, 'm');
    assert.equal(step.kind, 'text');
    // No third open: the rebuilt query receives the late results as context.
    assert.equal(seen.length, 2);
    assert.equal(pushes.length, 1);
    assert.match(pushes[0] ?? '', /Tool results returned after that turn was interrupted:/);
    assert.match(pushes[0] ?? '', /\[call_1\] late output/);
  });

  it('replays the previous step when the client retries the same request', async () => {
    const pushes: string[] = [];
    const session = new TextSession(pushes);
    let opens = 0;
    const hub = new SessionHub({
      async open(spec) {
        opens++;
        return { session, first: session.pushUser(spec.firstUser) };
      },
    }, () => ({ cwd: 'C:\\work', timeoutMs: 0 }));
    const messages = [{ role: 'user' as const, content: 'hello' }];
    const first = await hub.handle('sess-1', messages, [], 'm');
    const retry = await hub.handle('sess-1', messages, [], 'm');
    assert.deepEqual(retry, first);
    assert.equal(opens, 1);
    assert.equal(pushes.length, 1);
  });

  it('evicts the least recently used live query past the cap', async () => {
    const closed: string[] = [];
    const hub = new SessionHub({
      async open() {
        const session = new TextSession(closed);
        return { session, first: Promise.resolve({ kind: 'text' as const, text: 'ok' }) };
      },
    }, () => ({ cwd: 'C:\\work', timeoutMs: 0, maxSlots: 1 }));
    await hub.handle('sess-a', [{ role: 'user', content: 'a' }], [], 'm');
    await hub.handle('sess-b', [{ role: 'user', content: 'b' }], [], 'm');
    // The oldest idle query is released; its persisted UUID, if any, still resumes.
    assert.deepEqual(closed, ['close']);
  });

  it('caps live queries even when every one still has a parked call', async () => {
    const closed: string[] = [];
    const hub = new SessionHub({
      async open(spec) {
        const session = new FakeSession(closed);
        return { session, first: session.pushUser(spec.firstUser) };
      },
    }, () => ({ cwd: 'C:\\work', timeoutMs: 0, maxSlots: 1 }));
    const tools = [{ type: 'function' as const, function: { name: 'bash', parameters: {} } }];
    await hub.handle('sess-a', [{ role: 'user', content: 'a' }], tools, 'm');
    await hub.handle('sess-b', [{ role: 'user', content: 'b' }], tools, 'm');
    // A parked query is still evictable: its next request seeds instead of resuming.
    assert.deepEqual(closed.filter((line) => line === 'close'), ['close']);
  });

  it('drops an idle live query but keeps its persisted id', async () => {
    const log: string[] = [];
    const hub = new SessionHub({
      async open(spec) {
        log.push(`open:${contentText(spec.firstUser)}:${spec.resume ?? ''}`);
        const session = new TextSession(log);
        return { session, first: session.pushUser(spec.firstUser) };
      },
    }, () => ({ cwd: 'C:\\work', timeoutMs: 0, idleMs: 10 }));
    await hub.handle('sess-1', [{ role: 'user', content: 'first' }], [], 'm');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(log.includes('close'));
    await hub.handle('sess-1', [{ role: 'user', content: 'second' }], [], 'm');
    assert.equal(log.filter((line) => line.startsWith('open:')).length, 2);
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
          seen.push({ ...(spec.resume ? { resume: spec.resume } : {}), firstUser: contentText(spec.firstUser) });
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

  it('settles a tool result into the live query when the tool schema changed mid-turn', async () => {
    const log: string[] = [];
    const hub = new SessionHub(opener(log), () => ({ cwd: 'C:\\work', timeoutMs: 0 }));
    await hub.handle('sess-1', [{ role: 'user', content: 'go' }], [
      { type: 'function', function: { name: 'bash', parameters: {} } },
    ], 'm');
    const second = await hub.handle('sess-1', [{ role: 'tool', tool_call_id: 'call_1', content: 'ok' }], [
      { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } } },
    ], 'm');
    assert.equal(second.kind, 'text');
    assert.ok(log.includes('tools:call_1'));
  });

  it('rebuilds the Qoder session when a user turn arrives over unanswered tool calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-hub-'));
    try {
      const map = new SessionMap(join(dir, 'sessions.json'), 10);
      const oldId = '00000000-0000-4000-8000-0000000000aa';
      const newId = '00000000-0000-4000-8000-0000000000bb';
      const seen: { firstUser: string; resume?: string }[] = [];
      let opened = 0;
      const hub = new SessionHub({
        async open(spec) {
          seen.push({ firstUser: contentText(spec.firstUser), ...(spec.resume ? { resume: spec.resume } : {}) });
          spec.onQoderSessionId?.(opened++ === 0 ? oldId : newId);
          const session = new FakeSession([]);
          return { session, first: session.pushUser(spec.firstUser) };
        },
      }, () => ({ cwd: 'C:\\work', timeoutMs: 0, sessionMap: map }));
      const tools = [{ type: 'function' as const, function: { name: 'bash', parameters: {} } }];
      const first = await hub.handle('sess-1', [{ role: 'user', content: 'go' }], tools, 'm');
      assert.equal(first.kind, 'tools');

      const second = await hub.handle('sess-1', [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
        { role: 'user', content: 'never mind, do this' },
      ], tools, 'm');
      assert.equal(second.kind, 'tools');
      assert.equal(seen.length, 2);
      assert.equal(seen[1]?.resume, undefined);
      assert.match(seen[1]?.firstUser ?? '', /User:\ngo/);
      assert.match(seen[1]?.firstUser ?? '', /never mind, do this/);
      await map.flushed();
      assert.equal(map.resumeId('intl:sess-1'), newId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rebuilds from the client transcript when the tool set changed after an abort', async () => {
    const log: string[] = [];
    const hub = new SessionHub(opener(log), () => ({ cwd: 'C:\\work', timeoutMs: 0 }));
    await hub.handle('sess-1', [{ role: 'user', content: 'go' }], [
      { type: 'function', function: { name: 'bash', parameters: {} } },
    ], 'm');
    const second = await hub.handle('sess-1', [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
      { role: 'user', content: 'try again' },
    ], [
      { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } } },
    ], 'm');
    assert.equal(second.kind, 'tools');
    assert.ok(log.includes('close'));
    assert.equal(log.filter((line) => line.startsWith('open:')).length, 2);
    assert.match(log.at(-1) ?? '', /try again/);
  });

  it('abandons a silent step and opens a fresh session for the next request', async () => {
    const log: string[] = [];
    let opened = 0;
    const hub = new SessionHub({
      async open(spec) {
        opened += 1;
        if (opened === 1) {
          const session = new HangingSession(log);
          return { session, first: session.pushUser(spec.firstUser) };
        }
        const session = new TextSession(log);
        return { session, first: session.pushUser(spec.firstUser) };
      },
    }, () => ({ cwd: 'C:\\work', timeoutMs: 1000, stepIdleMs: 40 }));
    // The watchdog timers are unref'd so they never keep the gateway alive on
    // their own; in production the HTTP server does. A ref'd timer plays that
    // role here so the watchdog actually gets to fire under the test runner.
    const keepAlive = setInterval(() => undefined, 10);
    try {
      await assert.rejects(
        hub.handle('sess-silent', [{ role: 'user', content: 'go' }], [], 'm'),
        /sent nothing for 40ms/,
      );
      // The wedged query is released so the next request does not queue behind it.
      assert.ok(log.includes('close'));
      const step = await hub.handle('sess-silent', [{ role: 'user', content: 'again' }], [], 'm');
      assert.equal(step.kind, 'text');
      assert.equal(opened, 2);
    } finally {
      clearInterval(keepAlive);
    }
  });
});

function opener(log: string[], stamped?: string): SessionOpener {
  return {
    async open(spec: OpenSpec) {
      log.push(`open:${spec.model}:${contentText(spec.firstUser)}:${spec.system}:${spec.tools.map((tool) => tool.name).join('+')}:${spec.resume ?? ''}`);
      if (stamped) spec.onQoderSessionId?.(stamped);
      const session = new FakeSession(log);
      return { session, first: session.pushUser(spec.firstUser) };
    },
  };
}

class TextSession implements BridgeSession {
  constructor(private readonly log: string[]) {}
  pendingIds(): string[] { return []; }
  setDeltaListener(): void {}
  async pushUser(content: BridgeContent): Promise<BridgeStep> {
    this.log.push(`user:${contentText(content)}`);
    return { kind: 'text', text: 'ok' };
  }
  async settleTools(): Promise<BridgeStep> { return { kind: 'text', text: 'ok' }; }
  interrupt(): void {}
  async close(): Promise<void> { this.log.push('close'); }
}

class FakeSession implements BridgeSession {
  private pending: string[] = [];
  constructor(private readonly log: string[]) {}
  pendingIds(): string[] { return [...this.pending]; }
  setDeltaListener(): void {}
  async pushUser(content: BridgeContent): Promise<BridgeStep> {
    if (!this.log.at(-1)?.startsWith('open:')) this.log.push(`user:${contentText(content)}`);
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

/** A query that accepts a turn and then never emits a frame — the wedged shape. */
class HangingSession implements BridgeSession {
  constructor(private readonly log: string[]) {}
  pendingIds(): string[] { return []; }
  setDeltaListener(): void {}
  pushUser(_content: BridgeContent): Promise<BridgeStep> { return new Promise(() => undefined); }
  settleTools(): Promise<BridgeStep> { return new Promise(() => undefined); }
  interrupt(): void { this.log.push('interrupt'); }
  async close(): Promise<void> { this.log.push('close'); }
}

describe('SessionHub image turns', () => {
  it('seeds a new session with the user image as a content block', async () => {
    const seen: unknown[] = [];
    const hub = new SessionHub(
      {
        async open(spec) {
          seen.push(spec.firstUser);
          const session: BridgeSession = {
            pendingIds: () => [],
            setDeltaListener: () => {},
            pushUser: async () => ({ kind: 'text', text: 'ok' }),
            settleTools: async () => ({ kind: 'text', text: 'ok' }),
            interrupt: () => {},
            close: async () => {},
          };
          return { session, first: Promise.resolve({ kind: 'text' as const, text: 'ok' }) };
        },
      },
      () => ({ cwd: '.', timeoutMs: 0 }),
    );
    await hub.handle('img', [{
      role: 'user',
      content: [
        { type: 'text', text: 'what is this' },
        { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
      ],
    }], [], 'm');
    assert.deepEqual(seen[0], [
      { type: 'text', text: 'what is this' },
      { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } },
    ]);
  });

  it('pushes the newest user image into a live session', async () => {
    const pushed: unknown[] = [];
    const hub = new SessionHub(
      {
        async open() {
          const session: BridgeSession = {
            pendingIds: () => [],
            setDeltaListener: () => {},
            pushUser: async (content) => {
              pushed.push(content);
              return { kind: 'text', text: 'ok' };
            },
            settleTools: async () => ({ kind: 'text', text: 'ok' }),
            interrupt: () => {},
            close: async () => {},
          };
          return { session, first: Promise.resolve({ kind: 'text' as const, text: 'ok' }) };
        },
      },
      () => ({ cwd: '.', timeoutMs: 0 }),
    );
    await hub.handle('img2', [{ role: 'user', content: 'hi' }], [], 'm');
    await hub.handle('img2', [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] },
    ], [], 'm');
    assert.deepEqual(pushed.at(-1), [
      { type: 'text', text: 'look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
    ]);
  });
});
