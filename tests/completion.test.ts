import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { completionFromStep, streamLive, streamOf } from '../provider.js';

describe('completionFromStep', () => {
  it('returns tool calls with a null content when the step has no text', () => {
    const completion = completionFromStep('qmodel/flash', {
      kind: 'tools',
      text: null,
      calls: [{ id: 'tu_1', name: 'bash', arguments: '{"cmd":"ls"}' }],
    });
    assert.equal(completion.choices[0]?.finish_reason, 'tool_calls');
    assert.equal(completion.choices[0]?.message.content, null);
    assert.equal(completion.choices[0]?.message.tool_calls?.[0]?.function.name, 'bash');
  });

  it('keeps cached tokens on the streamed usage frame', async () => {
    const completion = completionFromStep('qmodel/flash', {
      kind: 'text',
      text: 'hello',
      usage: { prompt_tokens: 15, completion_tokens: 2, total_tokens: 17, prompt_tokens_details: { cached_tokens: 4 } },
    });
    const chunks = [];
    for await (const chunk of streamOf(completion, true)) chunks.push(chunk);
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0]?.choices[0]?.delta.content, 'hello');
    assert.equal(chunks[1]?.choices[0]?.finish_reason, 'stop');
    assert.equal(chunks[1]?.usage?.prompt_tokens_details?.cached_tokens, 4);
  });
});

describe('streamLive', () => {
  it('yields text as it arrives and does not repeat it on the finish chunk', async () => {
    const chunks = [];
    for await (const chunk of streamLive('qmodel/flash', true, async (emit) => {
      emit({ kind: 'reasoning', text: 'hmm' });
      emit({ kind: 'text', text: 'hel' });
      emit({ kind: 'text', text: 'lo' });
      return completionFromStep('qmodel/flash', {
        kind: 'text',
        text: 'hello',
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, prompt_tokens_details: { cached_tokens: 0 } },
      });
    })) chunks.push(chunk);
    assert.equal(chunks[0]?.choices[0]?.delta.reasoning_content, 'hmm');
    assert.equal(chunks[1]?.choices[0]?.delta.content, 'hel');
    assert.equal(chunks[2]?.choices[0]?.delta.content, 'lo');
    assert.equal(chunks[3]?.choices[0]?.finish_reason, 'stop');
    assert.equal(chunks[3]?.choices[0]?.delta.content, undefined);
    assert.equal(chunks[3]?.usage?.completion_tokens, 1);
    assert.equal(chunks.map((chunk) => chunk.choices[0]?.delta.content ?? '').join(''), 'hello');
  });

  it('sends the whole answer in one chunk when no partial arrived', async () => {
    const chunks = [];
    for await (const chunk of streamLive('qmodel/flash', false, async () => completionFromStep('qmodel/flash', { kind: 'text', text: 'all' }))) {
      chunks.push(chunk);
    }
    assert.equal(chunks[0]?.choices[0]?.delta.content, 'all');
    assert.equal(chunks[1]?.choices[0]?.finish_reason, 'stop');
  });
});
