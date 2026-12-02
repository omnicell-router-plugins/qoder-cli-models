import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BridgeInputError } from '../errors.js';
import { ToolLatch } from '../latch.js';

describe('ToolLatch', () => {
  it('returns every call once each handler has entered, and parks the promises', async () => {
    const latch = new ToolLatch();
    const seen: { text: string | null; calls: { id: string; name: string; arguments: string }[] }[] = [];
    latch.onReady((step) => { seen.push(step); });
    const first = latch.call('bash');
    const second = latch.call('read');
    assert.equal(seen.length, 0);
    latch.arm([
      { id: 'tu_read', name: 'mcp__pi__read', input: { path: 'a.ts' } },
      { id: 'tu_bash', name: 'mcp__pi__bash', input: { cmd: 'ls' } },
    ], 'looking');
    const armed = seen[0];
    assert.ok(armed);
    assert.equal(armed.text, 'looking');
    assert.deepEqual(armed.calls.map((call) => call.id).sort(), ['tu_bash', 'tu_read']);
    const bash = armed.calls.find((call) => call.id === 'tu_bash');
    assert.equal(bash?.name, 'bash');
    assert.equal(bash?.arguments, '{"cmd":"ls"}');
    assert.deepEqual(latch.pendingIds().sort(), ['tu_bash', 'tu_read']);
    latch.settle('tu_bash', 'ok', false);
    assert.deepEqual(await first, { content: [{ type: 'text', text: 'ok' }] });
    latch.settle('tu_read', 'missing', true);
    assert.equal((await second).isError, true);
    assert.deepEqual(latch.pendingIds(), []);
  });

  it('unwraps a CLI tool_use wrapper down to the tool arguments', () => {
    const latch = new ToolLatch();
    const seen: { calls: { arguments: string }[] }[] = [];
    latch.onReady((step) => seen.push(step));
    void latch.call('echo');
    latch.arm([{
      id: 'tu_echo',
      name: 'mcp__pi__echo',
      input: { toolName: 'mcp__pi__echo', arguments: { text: 'bridge-ok' } },
    }], null);
    assert.equal(seen[0]?.calls[0]?.arguments, '{"text":"bridge-ok"}');
  });

  it('returns a harness MCP tool name intact, including its own __ segments', () => {
    const latch = new ToolLatch();
    const seen: string[] = [];
    latch.onReady((step) => { seen.push(...step.calls.map((call) => call.name)); });
    const declared = 'mcp__github__create_issue';
    latch.arm([{ id: 'call_1', name: `mcp__client__${declared}`, input: { title: 'x' } }], null, new Set([declared]));
    assert.deepEqual(seen, [declared]);
  });

  it('hands every client call over before the CLI invokes the handlers', async () => {
    const latch = new ToolLatch();
    const seen: { calls: { id: string; name: string }[] }[] = [];
    latch.onReady((step) => { seen.push(step); });
    const owned = new Set(['read', 'ls']);
    latch.arm([
      { id: 'call_mcp', name: 'mcp_call', input: {} },
      { id: 'call_read', name: 'mcp__pi__read', input: { path: 'README.md' } },
      { id: 'call_ls_a', name: 'mcp__pi__ls', input: { path: 'src' } },
      { id: 'call_ls_b', name: 'mcp__pi__ls', input: { path: 'data' } },
    ], null, owned);
    assert.deepEqual(seen[0]?.calls.map((call) => call.id), ['call_read', 'call_ls_a', 'call_ls_b']);
    assert.deepEqual(seen[0]?.calls.map((call) => call.name), ['read', 'ls', 'ls']);
    latch.settle('call_read', 'readme', false);
    latch.settle('call_ls_a', 'index.ts', false);
    latch.settle('call_ls_b', 'report.csv', false);
    assert.deepEqual(await latch.call('read'), { content: [{ type: 'text', text: 'readme' }] });
    assert.deepEqual(await latch.call('ls'), { content: [{ type: 'text', text: 'index.ts' }] });
    assert.deepEqual(await latch.call('ls'), { content: [{ type: 'text', text: 'report.csv' }] });
    assert.deepEqual(latch.pendingIds(), []);
  });

  it('delivers a tool that arrives after an earlier one was already handed over', () => {
    const latch = new ToolLatch();
    const seen: string[][] = [];
    latch.onReady((step) => { seen.push(step.calls.map((call) => call.id)); });
    const owned = new Set(['read', 'ls']);
    latch.arm([{ id: 'call_read', name: 'mcp__pi__read', input: {} }], null, owned);
    latch.arm([{ id: 'call_ls', name: 'mcp__pi__ls', input: {} }], null, owned);
    assert.deepEqual(seen, [['call_read'], ['call_ls']]);
  });

  it('keeps a client result that arrives before its handler and does not drop the call', async () => {
    const latch = new ToolLatch();
    latch.arm([{ id: 'call_read', name: 'mcp__pi__read', input: {} }], null, new Set(['read']));
    assert.equal(latch.abandonUnstarted(), false);
    assert.deepEqual(latch.pendingIds(), ['call_read']);
    latch.settle('call_read', 'readme', false);
    assert.deepEqual(await latch.call('read'), { content: [{ type: 'text', text: 'readme' }] });
  });

  it('clears a settled batch so the next assistant text can be delivered', async () => {
    const latch = new ToolLatch();
    latch.arm([{ id: 'call_read', name: 'read', input: {} }], null, new Set(['read']));
    latch.settle('call_read', 'readme', false);
    assert.deepEqual(await latch.call('read'), { content: [{ type: 'text', text: 'readme' }] });
    assert.equal(latch.abandonUnstarted(), true);
    assert.deepEqual(latch.pendingIds(), []);
  });

  it('drops a builtin-only batch when no handler enters', () => {
    const latch = new ToolLatch();
    let ready = 0;
    latch.onReady(() => { ready += 1; });
    latch.arm([{ id: 'tu_1', name: 'mcp_list', input: {} }], 'looking', new Set(['read']));
    assert.equal(latch.abandonUnstarted(), true);
    assert.equal(latch.isWaitingForHandlers(), false);
    assert.equal(ready, 0);
  });

  it('keeps a delivered call once a handler has entered', async () => {
    const latch = new ToolLatch();
    latch.arm([
      { id: 'tu_a', name: 'echo', input: {} },
      { id: 'tu_b', name: 'read', input: {} },
    ], null);
    const pending = latch.call('echo');
    assert.equal(latch.abandonUnstarted(), false);
    assert.deepEqual(latch.pendingIds().sort(), ['tu_a', 'tu_b']);
    latch.failUnarmed(new Error('interrupted'));
    latch.settle('tu_a', 'ok', false);
    assert.equal((await pending).content[0]?.text, 'ok');
  });

  it('rejects a settle for an id the client was not given', () => {
    const latch = new ToolLatch();
    assert.throws(() => latch.settle('nope', 'x', false), BridgeInputError);
  });

  it('releases every leftover when the turn is over so the step can be delivered', async () => {
    const latch = new ToolLatch();
    const armed = latch.call('echo');
    latch.arm([{ id: 'tu_echo', name: 'echo', input: {} }, { id: 'tu_lost', name: 'read', input: {} }], null, new Set(['read']));
    latch.settle('tu_lost', 'late', false);
    const stray = latch.call('never-announced');
    latch.dropTurnState(new Error('turn over'));
    assert.equal((await armed).isError, true);
    assert.equal((await stray).isError, true);
    assert.deepEqual(latch.pendingIds(), []);
    assert.equal(latch.abandonUnstarted(), true);
  });

  it('fails handlers that have not been handed to the client and leaves nothing pending', async () => {
    const latch = new ToolLatch();
    const pending = latch.call('bash');
    latch.failUnarmed(new Error('interrupted'));
    const result = await pending;
    assert.equal(result.isError, true);
    assert.equal(latch.isWaitingForHandlers(), false);
    assert.deepEqual(latch.pendingIds(), []);
  });
});
