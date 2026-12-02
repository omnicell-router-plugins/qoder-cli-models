import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SdkBridgeSession, type SessionStream } from '../runtime.js';
import type { OpenSpec } from '../session.js';

/**
 * Frames the SDK would have written to stdout, fed directly. The reducer is
 * the thing under test: no CLI, no daemon, no timers.
 */
class FakeStream implements SessionStream {
  private readonly queue: unknown[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(message: unknown): void {
    this.queue.push(message);
    this.wake?.();
    this.wake = null;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
    for (;;) {
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
    }
  }

  /** A real interrupt cancels the current turn but keeps the multi-turn stream open. */
  interrupts = 0;

  async interrupt(): Promise<void> {
    this.interrupts += 1;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.wake?.();
    this.wake = null;
  }
}

function assistant(text: string, stop: string | null, usage?: Record<string, number>) {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: text ? [{ type: 'text', text }] : [],
      stop_reason: stop,
      ...(usage ? { usage } : {}),
    },
    parent_tool_use_id: null,
    uuid: '00000000-0000-4000-8000-000000000001',
    session_id: 'qoder-session',
  };
}

function toolUse(id: string, name: string, input: Record<string, unknown>) {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name, input }],
      stop_reason: 'tool_use',
    },
    parent_tool_use_id: null,
    uuid: '00000000-0000-4000-8000-000000000002',
    session_id: 'qoder-session',
  };
}

function result(text: string, subtype: 'success' | 'error_during_execution' = 'success') {
  return {
    type: 'result',
    subtype,
    is_error: subtype !== 'success',
    result: text,
    usage: { input_tokens: 1, output_tokens: 1 },
    errors: subtype === 'success' ? [] : ['boom'],
    uuid: '00000000-0000-4000-8000-000000000003',
    session_id: 'qoder-session',
  };
}

function spec(tools: string[] = []): OpenSpec {
  return {
    model: 'qmodel/flash',
    system: '',
    tools: tools.map((name) => ({ name, parameters: {} })),
    cwd: 'C:\\work',
    region: 'intl',
    firstUser: 'hi',
  };
}

function open(stream: FakeStream, tools: string[] = []): SdkBridgeSession {
  return new SdkBridgeSession(spec(tools), {} as never, stream);
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

describe('SdkBridgeSession turn completion', () => {
  it('answers a text turn from the model stop, with no result frame ever sent', async () => {
    const stream = new FakeStream();
    const session = open(stream);
    const first = session.firstStep();
    stream.push(assistant('hello', 'end_turn', { input_tokens: 5, output_tokens: 2 }));
    const step = await first;
    assert.deepEqual(step, {
      kind: 'text',
      text: 'hello',
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, prompt_tokens_details: { cached_tokens: 0 } },
    });
    await session.close();
  });

  it('does not answer the next request with a late result from the previous turn', async () => {
    const stream = new FakeStream();
    const session = open(stream);
    const first = session.firstStep();
    stream.push(assistant('first', 'end_turn'));
    assert.equal((await first).kind, 'text');

    const next = session.pushUser('second');
    // The previous turn's result may arrive after the next turn was pushed.
    stream.push(result('first'));
    assert.equal(await Promise.race([next, tick().then(() => 'pending')]), 'pending');

    stream.push(assistant('second', 'end_turn'));
    const step = await next;
    assert.equal(step.kind === 'text' ? step.text : '', 'second');
    await session.close();
  });

  it('still answers from the result frame when no assistant stop arrives', async () => {
    const stream = new FakeStream();
    const session = open(stream);
    const first = session.firstStep();
    stream.push(result('from-result'));
    const step = await first;
    assert.equal(step.kind === 'text' ? step.text : '', 'from-result');
    await session.close();
  });

  it('waits out a pause_turn instead of treating it as the answer', async () => {
    const stream = new FakeStream();
    const session = open(stream);
    const first = session.firstStep();
    stream.push(assistant('partial', 'pause_turn'));
    assert.equal(await Promise.race([first, tick().then(() => 'pending')]), 'pending');
    stream.push(assistant('final', 'end_turn'));
    const step = await first;
    assert.equal(step.kind === 'text' ? step.text : '', 'final');
    await session.close();
  });

  it('delivers a tool step once, then the final text, and never replays either from result', async () => {
    const stream = new FakeStream();
    const session = open(stream, ['bash']);
    const first = session.firstStep();
    stream.push(toolUse('call_1', 'bash', { cmd: 'ls' }));
    const tools = await first;
    assert.equal(tools.kind, 'tools');
    if (tools.kind === 'tools') {
      assert.equal(tools.calls.length, 1);
      assert.equal(tools.calls[0]?.name, 'bash');
    }

    const next = session.settleTools([{ id: 'call_1', content: 'a.ts', isError: false }]);
    stream.push(assistant('done', 'end_turn'));
    const text = await next;
    assert.equal(text.kind === 'text' ? text.text : '', 'done');

    // The agent turn's result frame is bookkeeping; it must not deliver again.
    stream.push(result('done'));
    const third = session.pushUser('again');
    assert.equal(await Promise.race([third, tick().then(() => 'pending')]), 'pending');
    stream.push(assistant('third', 'end_turn'));
    const step = await third;
    assert.equal(step.kind === 'text' ? step.text : '', 'third');
    await session.close();
  });

  it('ignores a late error result for a turn the model already answered', async () => {
    const stream = new FakeStream();
    const session = open(stream);
    const first = session.firstStep();
    stream.push(assistant('answer', 'end_turn'));
    await first;
    // A late error for a turn already answered must not poison the session.
    stream.push(result('late', 'error_during_execution'));
    const next = session.pushUser('again');
    stream.push(assistant('second', 'end_turn'));
    const step = await next;
    assert.equal(step.kind === 'text' ? step.text : '', 'second');
    await session.close();
  });

  it('rejects a step from a result error when the CLI never sends a terminal stop', async () => {
    const stream = new FakeStream();
    const session = open(stream);
    const first = session.firstStep();
    stream.push(result('boom', 'error_during_execution'));
    await assert.rejects(first, /boom/);
    await session.close();
  });

  it('rejects an interrupted step and does not let its late result answer the next turn', async () => {
    const stream = new FakeStream();
    const session = open(stream);
    const first = session.firstStep();
    session.interrupt();
    await assert.rejects(first, /interrupted/);
    assert.equal(stream.interrupts, 1);

    // The cancelled turn's result arrives before the CLI processes the next prompt.
    stream.push(result('cancelled'));
    const next = session.pushUser('again');
    stream.push(assistant('second', 'end_turn'));
    const step = await next;
    assert.equal(step.kind === 'text' ? step.text : '', 'second');
    await session.close();
  });
});
