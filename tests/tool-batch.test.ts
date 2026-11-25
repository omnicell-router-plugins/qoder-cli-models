import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ToolBatch, assistantStop, streamStop } from '../tool-batch.js';

describe('ToolBatch', () => {
  it('holds tool blocks until the message that closes the turn', () => {
    const batch = new ToolBatch();
    assert.equal(batch.add([{ id: 'a', name: 'mcp__pi__read', input: { path: 'README.md' } }], null, null), null);
    assert.equal(batch.add([{ id: 'b', name: 'mcp__pi__ls', input: { path: 'C:/Windows' } }], null, null), null);
    const closed = batch.add([{ id: 'c', name: 'mcp__pi__ls', input: { path: '..' } }], 'checking', 'tool_use');
    assert.deepEqual(closed?.tools.map((tool) => tool.id), ['a', 'b', 'c']);
    assert.equal(closed?.text, 'checking');
    assert.equal(batch.take(), null);
  });

  it('keeps one copy when a later snapshot repeats a tool id', () => {
    const batch = new ToolBatch();
    batch.add([{ id: 'a', name: 'read', input: { path: 'a' } }], null, null);
    const closed = batch.add([
      { id: 'a', name: 'read', input: { path: 'a' } },
      { id: 'b', name: 'ls', input: {} },
    ], null, 'tool_use');
    assert.deepEqual(closed?.tools.map((tool) => tool.id), ['a', 'b']);
  });

  it('assembles a parallel tool call from stream blocks and ignores the replay', () => {
    const batch = new ToolBatch();
    assert.equal(batch.observe({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'a', name: 'mcp__pi__read' } }), null);
    assert.equal(batch.observe({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } }), null);
    assert.equal(batch.observe({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"README.md"}' } }), null);
    assert.equal(batch.observe({ type: 'content_block_stop', index: 1 }), null);
    batch.observe({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'b', name: 'mcp__pi__ls' } });
    batch.observe({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"src"}' } });
    batch.observe({ type: 'content_block_stop', index: 2 });
    const closed = batch.observe({ type: 'message_delta', delta: { stop_reason: 'tool_use' } });
    assert.deepEqual(closed?.tools.map((tool) => tool.id), ['a', 'b']);
    assert.deepEqual(closed?.tools[0]?.input, { path: 'README.md' });
    assert.equal(batch.add([{ id: 'a', name: 'mcp__pi__read', input: { path: 'README.md' } }], null, 'tool_use'), null);
  });

  it('reads stop_reason from the assistant snapshot and from message_delta', () => {
    assert.equal(assistantStop({ message: { stop_reason: 'tool_use', content: [] } }), 'tool_use');
    assert.equal(streamStop({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }), 'tool_use');
    assert.equal(streamStop({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'a' } }), null);
  });
});
