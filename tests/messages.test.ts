import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ChatMessage } from '../../../backend/src/types/openai.js';
import { BridgeInputError } from '../errors.js';
import { contentText, decideTurn, fingerprint, messageText, partialDelta, readAssistantContent, seedPrompt, systemText, usageFromSdk, userContent } from '../messages.js';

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

describe('user content', () => {
  it('keeps a text-only turn as a plain string', () => {
    assert.equal(userContent('hi'), 'hi');
    assert.equal(userContent([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\n\nb');
  });

  it('converts a base64 data URL and an http URL into image blocks', () => {
    assert.deepEqual(
      userContent([
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
      ]),
      [
        { type: 'text', text: 'look' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
        { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } },
      ],
    );
  });

  it('refuses an unsupported part instead of dropping it', () => {
    assert.throws(() => userContent([{ type: 'input_audio' }] as never), BridgeInputError);
  });
});

describe('seedPrompt', () => {
  it('keeps a single user message verbatim and includes earlier turns otherwise', () => {
    assert.equal(seedPrompt([{ role: 'user', content: 'only' }]), 'only');
    const seeded = contentText(seedPrompt([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'old', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '# Sandbox' },
      { role: 'user', content: 'again' },
    ]));
    assert.match(seeded, /User:\nfirst/);
    assert.match(seeded, /Assistant:\nold\n\[call_1\] read \{"path":"README.md"\}/);
    assert.match(seeded, /Tool result:\n\[call_1\] # Sandbox/);
    assert.match(seeded, /User:\nagain/);
    assert.equal(seeded.includes('sys'), false);
  });

  it('keeps a single user image instead of flattening it', () => {
    const seeded = seedPrompt([
      { role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'https://example.test/a.png' } }] },
    ]);
    assert.deepEqual(seeded, [
      { type: 'text', text: 'what is this' },
      { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } },
    ]);
  });
});

describe('decideTurn', () => {
  it('forwards only the latest user message when nothing is parked', () => {
    const action = decideTurn([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'old' },
      { role: 'user', content: 'second' },
    ], []);
    assert.deepEqual(action, { type: 'user', text: 'second', stale: [] });
  });

  it('keeps image blocks on the newest user turn', () => {
    const action = decideTurn([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'old' },
      { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'https://x.test/a.png' } }] },
    ], []);
    assert.equal(action.type, 'user');
    if (action.type !== 'user') return;
    assert.equal(action.text, 'see');
    assert.deepEqual(action.blocks, [
      { type: 'text', text: 'see' },
      { type: 'image', source: { type: 'url', url: 'https://x.test/a.png' } },
    ]);
  });

  it('reports results and an interjection arriving together', () => {
    const action = decideTurn([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_a', content: 'aye' },
      { role: 'user', content: 'also look at b' },
    ], ['call_a']);
    assert.deepEqual(action, {
      type: 'tools',
      results: [{ id: 'call_a', content: 'aye', isError: false }],
      text: 'also look at b',
    });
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

  it('reports a stray tool result without replaying the user message behind it', () => {
    const action = decideTurn([
      { role: 'user', content: 'earlier' },
      { role: 'tool', tool_call_id: 'call_a', content: 'aye' },
    ], []);
    assert.deepEqual(action, {
      type: 'stale-tools',
      results: [{ id: 'call_a', content: 'aye', isError: false }],
    });
  });

  it('keeps an is_error flag a carrier extension left on a tool result', () => {
    const failed = { role: 'tool', tool_call_id: 'call_a', content: 'boom', is_error: true } as unknown as ChatMessage;
    const action = decideTurn([failed], ['call_a']);
    assert.deepEqual(action, {
      type: 'tools',
      results: [{ id: 'call_a', content: 'boom', isError: true }],
    });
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
