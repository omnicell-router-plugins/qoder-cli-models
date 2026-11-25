import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BridgeInputError } from '../errors.js';
import { decideTurn, fingerprint, messageText, partialDelta, readAssistantContent, seedPrompt, systemText, usageFromSdk } from '../messages.js';

describe('message text', () => {
  it('joins leading system and developer blocks and stops at the first other role', () => {
    const text = systemText([
      { role: 'system', content: 'alpha' },
      { role: 'developer', content: [{ type: 'text', text: 'beta' }] },
      { role: 'user', content: 'later' },
      { role: 'system', content: 'ignored' },
    ]);
    assert.equal(text, 'alpha\n\nbeta');
  });

  it('refuses a non-text part instead of dropping it', () => {
    assert.throws(
      () => messageText([{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'http://img' } }]),
      BridgeInputError,
    );
  });
});

describe('seedPrompt', () => {
  it('keeps a single user message verbatim and includes earlier turns otherwise', () => {
    assert.equal(seedPrompt([{ role: 'user', content: 'only' }]), 'only');
    const seeded = seedPrompt([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'old', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '# Sandbox' },
      { role: 'user', content: 'again' },
    ]);
    assert.match(seeded, /User:\nfirst/);
    assert.match(seeded, /Assistant:\nold\nread \{"path":"README.md"\}/);
    assert.match(seeded, /Tool result:\n# Sandbox/);
    assert.match(seeded, /User:\nagain/);
    assert.equal(seeded.includes('sys'), false);
  });
});

describe('decideTurn', () => {
  it('forwards only the latest user message when nothing is parked', () => {
    const action = decideTurn([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'old' },
      { role: 'user', content: 'second' },
    ], []);
    assert.deepEqual(action, { type: 'user', text: 'second' });
  });

  it('requires every parked tool result and ignores older ones', () => {
    const action = decideTurn([
      { role: 'tool', tool_call_id: 'old', content: 'stale' },
      { role: 'tool', tool_call_id: 'call_b', content: 'bee' },
      { role: 'tool', tool_call_id: 'call_a', content: 'aye' },
    ], ['call_a', 'call_b']);
    assert.deepEqual(action, {
      type: 'tools',
      results: [
        { id: 'call_b', content: 'bee', isError: false },
        { id: 'call_a', content: 'aye', isError: false },
      ],
    });
  });

  it('names the tool results that are still missing', () => {
    const action = decideTurn([{ role: 'tool', tool_call_id: 'call_a', content: 'aye' }], ['call_a', 'call_b']);
    assert.equal(action.type, 'error');
    if (action.type === 'error') assert.match(action.message, /call_b/);
  });

  it('does not replay an older user message behind a stray tool result', () => {
    const action = decideTurn([
      { role: 'user', content: 'earlier' },
      { role: 'tool', tool_call_id: 'call_a', content: 'aye' },
    ], []);
    assert.equal(action.type, 'error');
  });
});

describe('fingerprint', () => {
  it('ignores tool order and changes when a schema changes', () => {
    const a = fingerprint('m', 'sys', [
      { name: 'b', parameters: { type: 'object' } },
      { name: 'a', parameters: { type: 'object' } },
    ]);
    const b = fingerprint('m', 'sys', [
      { name: 'a', parameters: { type: 'object' } },
      { name: 'b', parameters: { type: 'object' } },
    ]);
    const c = fingerprint('m', 'sys', [
      { name: 'a', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      { name: 'b', parameters: { type: 'object' } },
    ]);
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});

describe('partial deltas', () => {
  it('keeps text and thinking deltas and drops tool-argument fragments', () => {
    assert.deepEqual(partialDelta({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } }), { kind: 'text', text: 'hi' });
    assert.deepEqual(partialDelta({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } }), { kind: 'reasoning', text: 'hmm' });
    assert.equal(partialDelta({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{' } }), null);
    assert.equal(partialDelta({ type: 'content_block_start' }), null);
  });
});

describe('assistant content and usage', () => {
  it('keeps tool_use ids and joins text blocks', () => {
    const parsed = readAssistantContent([
      { type: 'text', text: 'one' },
      { type: 'tool_use', id: 'tu_1', name: 'bash', input: { cmd: 'ls' } },
      { type: 'text', text: 'two' },
    ]);
    assert.equal(parsed.text, 'one\n\ntwo');
    assert.deepEqual(parsed.tools, [{ id: 'tu_1', name: 'bash', input: { cmd: 'ls' } }]);
  });

  it('maps cache read onto prompt_tokens_details and into the prompt total', () => {
    const usage = usageFromSdk({ input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 1, output_tokens: 3 });
    assert.deepEqual(usage, {
      prompt_tokens: 15,
      completion_tokens: 3,
      total_tokens: 18,
      prompt_tokens_details: { cached_tokens: 4 },
    });
  });

  it('drops an all-zero usage skeleton', () => {
    assert.equal(usageFromSdk({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 }), undefined);
  });
});
