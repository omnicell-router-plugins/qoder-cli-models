import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Disk cap for OCR session → Qoder session bindings. Newest stays at the head. */
export const SESSION_MAP_LIMIT = 10_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Entry {
  key: string;
  qoderSessionId: string;
  fingerprint: string;
}

/**
 * Persisted binding of one OCR session to the Qoder session UUID.
 * Index 0 is the newest bind or resume. Past the cap, the tail (oldest) is dropped.
 */
export class SessionMap {
  private entries: Entry[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly limit = SESSION_MAP_LIMIT,
  ) {
    this.entries = load(file, limit);
  }

  /**
   * Qoder id to resume. The stored fingerprint is not a reason to skip it:
   * a tool or system change still continues the same transcript.
   * A hit moves to the head so a session that just continued is the last to be evicted.
   */
  resumeId(key: string): string | undefined {
    const idx = this.entries.findIndex((entry) => entry.key === key);
    if (idx < 0) return undefined;
    const entry = this.entries[idx]!;
    if (idx === 0) return entry.qoderSessionId;
    this.entries.splice(idx, 1);
    this.entries.unshift(entry);
    this.persist();
    return entry.qoderSessionId;
  }

  /** Record the Qoder UUID for this OCR session. Ignores a non-UUID id. */
  bind(key: string, qoderSessionId: string, fingerprint: string): void {
    if (!UUID_RE.test(qoderSessionId)) return;
    const hash = digest(fingerprint);
    const idx = this.entries.findIndex((entry) => entry.key === key);
    if (idx === 0) {
      const head = this.entries[0]!;
      if (head.qoderSessionId === qoderSessionId && head.fingerprint === hash) return;
    }
    if (idx >= 0) this.entries.splice(idx, 1);
    this.entries.unshift({ key, qoderSessionId, fingerprint: hash });
    if (this.entries.length > this.limit) this.entries.length = this.limit;
    this.persist();
  }

  /** The Qoder session can no longer be resumed. The next user turn opens a new one. */
  forget(key: string): void {
    const idx = this.entries.findIndex((entry) => entry.key === key);
    if (idx < 0) return;
    this.entries.splice(idx, 1);
    this.persist();
  }

  /** Resolves when the last scheduled disk write has finished. */
  flushed(): Promise<void> {
    return this.writeChain;
  }

  private persist(): void {
    const snapshot = JSON.stringify({ v: 1, entries: this.entries });
    const file = this.file;
    this.writeChain = this.writeChain.then(() => writeAtomic(file, snapshot)).catch(() => undefined);
  }
}

export function sessionMapPath(ocrHome: string): string {
  return join(ocrHome, 'plugins', 'qoder-cli-models-sessions.json');
}

function digest(fingerprint: string): string {
  return createHash('sha256').update(fingerprint).digest('hex');
}

function load(file: string, limit: number): Entry[] {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; entries?: unknown };
    if (parsed.v !== 1 || !Array.isArray(parsed.entries)) return [];
    const entries: Entry[] = [];
    for (const row of parsed.entries) {
      if (!row || typeof row !== 'object') continue;
      const item = row as Partial<Entry>;
      if (typeof item.key !== 'string' || !item.key) continue;
      if (typeof item.qoderSessionId !== 'string' || !UUID_RE.test(item.qoderSessionId)) continue;
      if (typeof item.fingerprint !== 'string' || !item.fingerprint) continue;
      entries.push({ key: item.key, qoderSessionId: item.qoderSessionId, fingerprint: item.fingerprint });
      if (entries.length >= limit) break;
    }
    return entries;
  } catch {
    return [];
  }
}

function writeAtomic(file: string, data: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  try {
    renameSync(tmp, file);
  } catch {
    rmSync(file, { force: true });
    renameSync(tmp, file);
  }
}
