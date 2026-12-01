import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Disk cap for OCR session → Qoder session bindings. Newest stays at the head. */
export const SESSION_MAP_LIMIT = 10_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** v1 rows carry no account; they are still readable and get adopted on the next bind. */
const SCHEMA_VERSION = 2;

interface Entry {
  /** Storage key: the OCR binding key, plus the account id when one is known. */
  key: string;
  qoderSessionId: string;
  fingerprint: string;
  account?: string;
}

/**
 * Storage key of one binding. A Qoder session UUID belongs to the account that
 * created it, so one OCR session under two logins keeps two bindings: switching
 * back resumes the transcript that account actually owns instead of resuming a
 * foreign one and seeding over the failure.
 */
function boundKey(key: string, account?: string): string {
  return account ? `${key}\u0000${account}` : key;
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
   * Qoder id to resume, but only one this account may resume. The stored
   * fingerprint is not a reason to skip it: a tool or system change still
   * continues the same transcript. A hit moves to the head so a session that
   * just continued is the last to be evicted.
   */
  resumeId(key: string, account?: string): string | undefined {
    const idx = this.indexOf(boundKey(key, account));
    if (idx >= 0) return this.promote(idx);
    if (account) {
      // A row written before accounts were recorded (v1) is worth one attempt under
      // a login we CAN name. A row tagged with a different account is not: resuming
      // a foreign transcript fails, and the turn is spent finding that out.
      const legacy = this.indexOf(key);
      return legacy >= 0 ? this.promote(legacy) : undefined;
    }
    // The login cannot be proven (an older CLI, or a daemon that will not name its
    // account): any row for this OCR session is a candidate, newest first. A resume
    // the CLI rejects is forgotten and the transcript re-seeds from the client.
    const prefix = `${key}\u0000`;
    const any = this.entries.findIndex((entry) => entry.key === key || entry.key.startsWith(prefix));
    return any >= 0 ? this.promote(any) : undefined;
  }

  /** Record the Qoder UUID for this OCR session under this account. Ignores a non-UUID id. */
  bind(key: string, qoderSessionId: string, fingerprint: string, account?: string): void {
    if (!UUID_RE.test(qoderSessionId)) return;
    const hash = digest(fingerprint);
    const storage = boundKey(key, account);
    const idx = this.indexOf(storage);
    if (idx === 0) {
      const head = this.entries[0]!;
      if (head.qoderSessionId === qoderSessionId && head.fingerprint === hash) return;
    }
    if (idx >= 0) this.entries.splice(idx, 1);
    // An unaccounted row for the same OCR session is superseded by this one.
    // A row tagged with a DIFFERENT account stays: it is that account's transcript.
    if (account) {
      const legacy = this.indexOf(key);
      if (legacy >= 0) this.entries.splice(legacy, 1);
    }
    this.entries.unshift({ key: storage, qoderSessionId, fingerprint: hash, ...(account ? { account } : {}) });
    if (this.entries.length > this.limit) this.entries.length = this.limit;
    this.persist();
  }

  /** The Qoder session can no longer be resumed. The next user turn opens a new one. */
  forget(key: string, account?: string): void {
    let removed = false;
    for (const storage of account ? [boundKey(key, account), key] : [key]) {
      const idx = this.indexOf(storage);
      if (idx >= 0) {
        this.entries.splice(idx, 1);
        removed = true;
      }
    }
    if (removed) this.persist();
  }

  /** Resolves when the last scheduled disk write has finished. */
  flushed(): Promise<void> {
    return this.writeChain;
  }

  private indexOf(storage: string): number {
    return this.entries.findIndex((entry) => entry.key === storage);
  }

  private promote(idx: number): string {
    const entry = this.entries[idx]!;
    if (idx > 0) {
      this.entries.splice(idx, 1);
      this.entries.unshift(entry);
      this.persist();
    }
    return entry.qoderSessionId;
  }

  private persist(): void {
    const snapshot = JSON.stringify({ v: SCHEMA_VERSION, entries: this.entries });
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
    if ((parsed.v !== 1 && parsed.v !== 2) || !Array.isArray(parsed.entries)) return [];
    const entries: Entry[] = [];
    for (const row of parsed.entries) {
      if (!row || typeof row !== 'object') continue;
      const item = row as Partial<Entry>;
      if (typeof item.key !== 'string' || !item.key) continue;
      if (typeof item.qoderSessionId !== 'string' || !UUID_RE.test(item.qoderSessionId)) continue;
      if (typeof item.fingerprint !== 'string' || !item.fingerprint) continue;
      const account = typeof item.account === 'string' && item.account ? item.account : undefined;
      entries.push({ key: item.key, qoderSessionId: item.qoderSessionId, fingerprint: item.fingerprint, ...(account ? { account } : {}) });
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
