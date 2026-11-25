import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { SessionMap } from '../session-map.js';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';

describe('SessionMap', () => {
  it('keeps the newest binding at the head and reloads it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-sessions-'));
    try {
      const file = join(dir, 'sessions.json');
      const map = new SessionMap(file, 2);
      map.bind('cn:one', A, 'fp-a');
      map.bind('cn:two', B, 'fp-b');
      map.bind('cn:three', C, 'fp-c');
      await map.flushed();
      const reloaded = new SessionMap(file, 2);
      assert.equal(reloaded.resumeId('cn:three'), C);
      assert.equal(reloaded.resumeId('cn:two'), B);
      assert.equal(reloaded.resumeId('cn:one'), undefined);
      await reloaded.flushed();
      const stored = JSON.parse(readFileSync(file, 'utf8')) as { entries: { key: string }[] };
      assert.deepEqual(stored.entries.map((entry) => entry.key), ['cn:two', 'cn:three']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('moves a resumed row to the head even when the tool fingerprint differs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-sessions-'));
    try {
      const file = join(dir, 'sessions.json');
      const map = new SessionMap(file, 10);
      map.bind('cn:old', A, 'fp-a');
      map.bind('cn:new', B, 'fp-b');
      assert.equal(map.resumeId('cn:old'), A);
      await map.flushed();
      const stored = JSON.parse(readFileSync(file, 'utf8')) as { entries: { key: string }[] };
      assert.equal(stored.entries[0]?.key, 'cn:old');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores a non-uuid id and a corrupt file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-sessions-'));
    try {
      const file = join(dir, 'sessions.json');
      writeFileSync(file, '{not json');
      const map = new SessionMap(file, 10);
      map.bind('cn:one', 'not-a-uuid', 'fp-a');
      await map.flushed();
      assert.equal(new SessionMap(file, 10).resumeId('cn:one'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
