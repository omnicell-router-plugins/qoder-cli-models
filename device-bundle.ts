import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BridgeRegion } from './cli-path.js';

/**
 * This plugin's own storage for a console browser sign-in: the device identity
 * the sign-in was bound to, plus one refresh bundle per credential.
 *
 * `qoder-models` keeps a single bundle per exchange gateway, which is enough
 * there: it serves the login the console just wrote into the credential store.
 * This plugin has a second duty — every stored key is its own daemon, and the
 * CLI may ask that daemon for a token at any time (`initial`, `expiring`,
 * `unauthorized`), long after the sign-in finished. A bundle keyed by gateway
 * alone would answer every credential with the newest login, so two accounts
 * would share one token. Keyed by the KEY ITSELF (a digest of it, never the
 * secret), each sign-in refreshes for the credential that started it.
 *
 * The vendor answers a device-token refresh with a NEW token and may rotate the
 * refresh token too, so the bundle is the only durable place that knows the
 * login is still alive: the credential-store row keeps the token written at
 * sign-in time and goes stale, which is why the store is never rewritten from
 * here (ADR-0006 — the OCR file stays the credential truth).
 *
 * machineId and bundles share ONE file, so every write goes through
 * {@link updateFile}: a half-file write would drop the other half — losing the
 * bundles on a machine-id mint (every sign-in stops renewing) or losing the
 * device identity on a bundle save (the next sign-in binds a new device).
 */
export interface DeviceBundle {
  token: string;
  refreshToken: string;
  /** Epoch ms. */
  expiresAt: number;
  refreshExpiresAt?: number;
  uid?: string;
  updatedAt: number;
}

/** The on-disk file: one version, one device identity, one bundle per credential. */
interface AuthFile {
  version: 1;
  machineId?: string;
  bundles: Record<string, DeviceBundle>;
}

const AUTH_FILE = 'qoder-cli-auth.json';
const EXPIRY_MARGIN_MS = 60_000;
const SCHEMA_VERSION = 1 as const;

export function bundlePath(ocrHome: string): string {
  return join(ocrHome, 'plugins', AUTH_FILE);
}

/**
 * Cache key for one credential's bundle: region plus a sha256 digest of the
 * stored key. The secret never becomes a filename or a JSON key — a crash dump,
 * a log line or a stack snapshot must not carry it. The raw key is still needed
 * to CALL the refresh endpoint (the vendor binds the bundle to the login it was
 * issued for), which is why the digest addresses the bundle and the key itself is
 * passed in by the caller.
 */
export function bundleKey(region: BridgeRegion, secret: string): string {
  const digest = createHash('sha256').update(secret.trim()).digest('hex').slice(0, 16);
  return `${region}:${digest}`;
}

function parseFile(raw: string): AuthFile | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const file = parsed as Partial<AuthFile>;
  if (file.version !== SCHEMA_VERSION) return undefined;
  return {
    version: SCHEMA_VERSION,
    ...(typeof file.machineId === 'string' && file.machineId ? { machineId: file.machineId } : {}),
    bundles: file.bundles && typeof file.bundles === 'object' ? (file.bundles as Record<string, DeviceBundle>) : {},
  };
}

/** Cached by mtime: this runs on every credential resolution; the file moves rarely. */
let cache: { path: string; mtimeMs: number; file: AuthFile | undefined } | undefined;

function readFile(path: string): AuthFile | undefined {
  try {
    const stat = statSync(path);
    if (cache?.path === path && cache.mtimeMs === stat.mtimeMs) return cache.file;
    const file = parseFile(readFileSync(path, 'utf8'));
    cache = { path, mtimeMs: stat.mtimeMs, file };
    return file;
  } catch {
    cache = undefined;
    return undefined;
  }
}

/** Atomic replace (tmp + rename, mode 0600); a read-only home throws. */
function writeFile(path: string, data: AuthFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
  // The write just changed the file; drop the cache so the next read re-parses.
  cache = undefined;
}

/**
 * Read-modify-write the whole file, preserving whichever half this change does
 * not own. `undefined` from `mutate` means "nothing changed, do not write".
 */
function updateFile(ocrHome: string | undefined, mutate: (file: AuthFile) => AuthFile | undefined): void {
  if (!ocrHome) return;
  const path = bundlePath(ocrHome);
  const current = readFile(path) ?? { version: SCHEMA_VERSION, bundles: {} };
  const next = mutate(current);
  if (!next) return;
  writeFile(path, next);
}

function saneBundle(entry: unknown): DeviceBundle | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const raw = entry as Record<string, unknown>;
  const token = typeof raw.token === 'string' ? raw.token : '';
  const refreshToken = typeof raw.refreshToken === 'string' ? raw.refreshToken : '';
  const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0;
  if (!token || !expiresAt) return undefined;
  return {
    token,
    refreshToken,
    expiresAt,
    ...(typeof raw.refreshExpiresAt === 'number' && Number.isFinite(raw.refreshExpiresAt)
      ? { refreshExpiresAt: raw.refreshExpiresAt }
      : {}),
    ...(typeof raw.uid === 'string' && raw.uid ? { uid: raw.uid } : {}),
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  };
}

/** The persisted bundle for one credential, or undefined when none was signed in. */
export function loadBundle(ocrHome: string | undefined, region: BridgeRegion, secret: string): DeviceBundle | undefined {
  if (!ocrHome || !secret.trim()) return undefined;
  return saneBundle(readFile(bundlePath(ocrHome))?.bundles[bundleKey(region, secret)]);
}

/** Persist one credential's bundle. Other credentials, regions and the machine id are preserved. */
export function saveBundle(ocrHome: string | undefined, region: BridgeRegion, secret: string, bundle: DeviceBundle): void {
  if (!ocrHome || !secret.trim()) return;
  updateFile(ocrHome, (file) => ({
    ...file,
    bundles: { ...file.bundles, [bundleKey(region, secret)]: bundle },
  }));
}

/** Drop one credential's bundle (a dead refresh chain has nothing left to serve). */
export function dropBundle(ocrHome: string | undefined, region: BridgeRegion, secret: string): void {
  if (!ocrHome || !secret.trim()) return;
  const key = bundleKey(region, secret);
  updateFile(ocrHome, (file) => {
    if (!(key in file.bundles)) return undefined;
    const bundles = { ...file.bundles };
    delete bundles[key];
    return { ...file, bundles };
  });
}

/**
 * This installation's device identity for a console sign-in, minted on first use.
 *
 * Deliberately NOT the CLI's own `~/.qoder/.auth/machine_id`: that file belongs to
 * the login a plugin borrows and must stay unread (ADR-0006). A console sign-in is
 * this plugin's own client, so it carries its own id, persisted beside the bundles
 * and never re-minted per process — the vendor binds the login to it.
 */
export function loadDeviceMachineId(ocrHome: string | undefined): string {
  if (!ocrHome) return processMachineId();
  const path = bundlePath(ocrHome);
  const existing = readFile(path)?.machineId;
  if (existing) return existing;
  const minted = randomUUID();
  try {
    updateFile(ocrHome, (file) => ({ ...file, machineId: minted }));
  } catch {
    // Read-only home: this process keeps the id it minted; inference is unaffected.
  }
  return minted;
}

let processId: string | undefined;
function processMachineId(): string {
  processId ??= randomUUID();
  return processId;
}

/** True when the token is close enough to expiry that the refresh must run first. */
export function needsRefresh(bundle: DeviceBundle, now = Date.now()): boolean {
  return bundle.expiresAt <= now + EXPIRY_MARGIN_MS;
}

/**
 * True when this exact value is the access token of a bundle THIS plugin wrote.
 *
 * Sign-in tokens carry no guaranteed prefix: the credential shape is decided by
 * its `dt-` marker (which core presents to the operator), but the vendor's actual
 * token text is opaque, so the door cannot be inferred from the string alone. A
 * browser sign-in would then be treated as a bearer to hand over verbatim — the
 * CLI would reject it and the row would look like a bad paste. The bundle is the
 * evidence: it is written keyed by the token core stored, so its presence IS the
 * statement "this credential came through the browser flow".
 */
export function isKnownSignInToken(ocrHome: string | undefined, region: BridgeRegion, secret: string): boolean {
  return loadBundle(ocrHome, region, secret) !== undefined;
}
