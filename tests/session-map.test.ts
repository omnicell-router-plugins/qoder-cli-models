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

  it('keeps one binding per account, so switching back resumes the right transcript', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-sessions-'));
    try {
      const file = join(dir, 'sessions.json');
      const map = new SessionMap(file, 10);
      map.bind('cn:one', A, 'fp-a', 'user-a');
      map.bind('cn:one', B, 'fp-a', 'user-b');
      await map.flushed();
      const reloaded = new SessionMap(file, 10);
      // A Qoder session id belongs to the account that created it: the other
      // login must not be offered it, and each login keeps its own row.
      assert.equal(reloaded.resumeId('cn:one', 'user-a'), A);
      assert.equal(reloaded.resumeId('cn:one', 'user-b'), B);
      assert.equal(reloaded.resumeId('cn:one', 'user-c'), undefined);
      // A new bind under one login leaves the other login's row intact.
      map.bind('cn:one', C, 'fp-a', 'user-a');
      await map.flushed();
      assert.equal(new SessionMap(file, 10).resumeId('cn:one', 'user-b'), B);
      map.forget('cn:one', 'user-b');
      await map.flushed();
      assert.equal(new SessionMap(file, 10).resumeId('cn:one', 'user-b'), undefined);
      assert.equal(new SessionMap(file, 10).resumeId('cn:one', 'user-a'), C);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('adopts a row written without an account and tags it on the next bind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qoder-cli-sessions-'));
    try {
      const file = join(dir, 'sessions.json');
      // v1 layout: one row per OCR session, no account field at all.
      writeFileSync(file, JSON.stringify({ v: 1, entries: [{ key: 'cn:one', qoderSessionId: A, fingerprint: 'deadbeef' }] }));
      const map = new SessionMap(file, 10);
      // An unattributed row is still worth one resume attempt under the login we
      // can prove; a rejection forgets it rather than losing the turn.
      assert.equal(map.resumeId('cn:one', 'user-a'), A);
      map.bind('cn:one', B, 'fp-b', 'user-a');
      await map.flushed();
      const stored = JSON.parse(readFileSync(file, 'utf8')) as { v: number; entries: { key: string; account?: string }[] };
      assert.equal(stored.v, 2);
      assert.equal(stored.entries.length, 1);
      assert.ok(stored.entries[0]!.key.endsWith('user-a'));
      assert.equal(stored.entries[0]!.account, 'user-a');
      const reloaded = new SessionMap(file, 10);
      // A different login no longer inherits the adopted row.
      assert.equal(reloaded.resumeId('cn:one', 'user-b'), undefined);
      assert.equal(reloaded.resumeId('cn:one', 'user-a'), B);
      // And with no provable account the row is still usable, so a machine whose
      // CLI cannot name its login keeps resuming.
      assert.equal(reloaded.resumeId('cn:one'), B);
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
      map.bind('cn:one', 'not-a-uuid', 'fp-a', 'user-a');
      await map.flushed();
      assert.equal(new SessionMap(file, 10).resumeId('cn:one'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
