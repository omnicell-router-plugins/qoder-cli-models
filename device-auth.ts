import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ModelServicePluginHost } from '../../backend/src/plugins/types.js';
import type { PluginEgressMode } from '../../backend/src/utils/proxy.js';
import { dropBundle, loadBundle, loadDeviceMachineId, needsRefresh, saveBundle, type DeviceBundle } from './device-bundle.js';
import type { BridgeRegion } from './cli-path.js';

/**
 * The official CLI's browser sign-in, driven from the console connect card.
 *
 * `qoder-models` implements the same vendor flow for its own wire; it cannot be
 * shared because the two plugins are separate packages (ADR-0017 — a plugin
 * ships self-contained and never imports a sibling). What IS shared is the
 * protocol: PKCE S256 + nonce, the dashboard's `/device/selectAccounts` page,
 * then a poll of the exchange gateway.
 *
 * The finished token is handed to core as a credential-store key, exactly like a
 * pasted one, so everything downstream (multi-credential spread, takedown, quota
 * pairs) treats a browser sign-in and a pasted PAT the same way. The refreshable
 * half lives in this plugin's own bundle (see `device-bundle.ts`), because the CLI
 * asks its daemon for a token whenever the vendor says `expiring` /
 * `unauthorized`, and a stored key cannot answer that on its own.
 */

let host: ModelServicePluginHost;
export function initDeviceAuthHost(h: ModelServicePluginHost): void {
  host = h;
}

/**
 * Exchange gateway per region, and the dashboard that hosts the authorize page.
 *
 * These are the plugin's only direct vendor URLs: inference never dials one (the
 * SDK spawns the CLI, which owns that transport), so this egress belongs to the
 * console sign-in alone. Both editions are the same hosts `qoder-models` uses.
 */
const HOSTS: Record<BridgeRegion, { gateway: string; web: string }> = {
  intl: { gateway: 'https://openapi.qoder.sh', web: 'https://qoder.com' },
  cn: { gateway: 'https://openapi.qoder.com.cn', web: 'https://qoder.cn' },
};

/** The CLI's shipped production client id (the other UUID is its daily build). */
const DEVICE_CLIENT_ID = 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb';
/** OpenAPI UA: the official `qoder/<version>`, not the inference `qoder-cli/` one. */
const DEVICE_UA = 'qoder/1.1.86-hotfix.17';
/** The CLI gives the human five minutes to finish the browser step. */
const DEVICE_FLOW_TIMEOUT_MS = 5 * 60_000;
const DEVICE_REQUEST_TIMEOUT_MS = 20_000;

/**
 * This package's outbound-egress switch, as the console stores it (ADR-0022
 * amendment — core injects the `egress` row into every package that owns
 * traffic). The sign-in dials below are the only requests this package makes
 * in process (the CLI child owns inference), and they belong on the same egress
 * as the operator chose for everything else, so the switch is threaded through
 * both of them rather than the split alone deciding.
 */
function egressMode(): PluginEgressMode {
  // A missing host means "no switch to read" — `inherit`, never a throw.
  const value = host?.config?.().egress;
  return value === 'proxy' || value === 'direct' ? value : 'inherit';
}

const PKCE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';

/** RFC 7636 S256 pair, generated the way the CLI does (43–128 unreserved chars). */
export function pkcePair(): { verifier: string; challenge: string } {
  const bytes = randomBytes(64);
  let verifier = '';
  for (const byte of bytes) verifier += PKCE_ALPHABET[byte % PKCE_ALPHABET.length];
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

interface PendingLogin {
  nonce: string;
  verifier: string;
  expiresAt: number;
}

/** In-flight console sign-ins, one per provider id (two presets = two browsers). */
const pending = new Map<string, PendingLogin>();

/** The URL the operator's browser opens. */
export function deviceAuthUrl(region: BridgeRegion, login: Pick<PendingLogin, 'nonce' | 'verifier'>, machineId: string): string {
  const challenge = createHash('sha256').update(login.verifier).digest('base64url');
  const params = new URLSearchParams({
    challenge,
    challenge_method: 'S256',
    nonce: login.nonce,
    machine_id: machineId,
    client_id: DEVICE_CLIENT_ID,
  });
  return `${HOSTS[region].web}/device/selectAccounts?${params.toString()}`;
}

export function devicePollUrl(region: BridgeRegion, nonce: string, verifier: string): string {
  const params = new URLSearchParams({ nonce, verifier, challenge_method: 'S256' });
  return `${HOSTS[region].gateway}/api/v1/deviceToken/poll?${params.toString()}`;
}

export function deviceRefreshUrl(region: BridgeRegion): string {
  return `${HOSTS[region].gateway}/api/v1/deviceToken/refresh`;
}

const USER_INFO_TIMEOUT_MS = 5_000;
/** Credential labels are display names; the store caps them at 80 chars. */
const MAX_CREDENTIAL_LABEL_LENGTH = 80;

/** The account's own profile on the exchange gateway. */
export function deviceUserInfoUrl(region: BridgeRegion): string {
  return `${HOSTS[region].gateway}/api/v1/userinfo`;
}

/**
 * The name a NEW credential row starts with: the account's display `name`,
 * falling back to `email`. The `username`/`id` fields are id-like (or an
 * opaque handle) and would name the row something the operator cannot
 * recognize, so they are deliberately never consulted.
 */
export function accountLabelFromUserInfo(raw: unknown): string | undefined {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  for (const candidate of [obj.name, obj.email]) {
    const text = stringField(candidate)?.replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, MAX_CREDENTIAL_LABEL_LENGTH);
  }
  return undefined;
}

/**
 * Best-effort profile read after a successful sign-in. Naming is advisory:
 * any failure (network, non-2xx, malformed body) leaves the label undefined so
 * the sign-in still completes.
 */
async function fetchAccountLabel(region: BridgeRegion, token: string, providerId: string): Promise<string | undefined> {
  try {
    const res = await host.fetch(deviceUserInfoUrl(region), {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': DEVICE_UA },
      signal: AbortSignal.timeout(USER_INFO_TIMEOUT_MS),
    }, { provider: providerId }, egressMode());
    if (!res.ok) return undefined;
    return accountLabelFromUserInfo(await res.json());
  } catch {
    return undefined;
  }
}

function stringField(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function epochMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw > 1e12 ? raw : raw * 1000;
  if (typeof raw === 'string' && raw.trim()) {
    if (/^\d+(?:\.\d+)?$/.test(raw.trim())) {
      const n = Number(raw.trim());
      return n > 1e12 ? n : n * 1000;
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Normalize a poll/refresh body. `expires_in` is SECONDS on this wire; an absent
 * expiry falls back to one hour so the next request refreshes rather than
 * trusting the token forever. Undefined when the body carries no token (a poll
 * answers 404 while pending, so a 200 without a token is malformed).
 */
export function parseDeviceResponse(raw: unknown, now = Date.now()): DeviceBundle | undefined {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const token = stringField(obj.token) ?? stringField(obj.device_token) ?? stringField(obj.access_token);
  if (!token) return undefined;
  const expiresIn = typeof obj.expires_in === 'number' && obj.expires_in > 0 ? obj.expires_in : undefined;
  const expiresAt = epochMs(obj.expires_at) ?? now + (expiresIn ? expiresIn * 1000 : 3_600_000);
  const refreshExpiresAt = epochMs(obj.refresh_token_expires_at);
  const uid = stringField(obj.user_id) ?? stringField(obj.uid) ?? stringField(obj.userId);
  return {
    token,
    refreshToken: stringField(obj.refresh_token) ?? '',
    expiresAt,
    ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
    ...(uid ? { uid } : {}),
    updatedAt: now,
  };
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Qoder device flow returned a non-JSON body: ${text.slice(0, 200)}`);
  }
}

export type DeviceLoginPollResult = { done: boolean; error?: string; token?: string; label?: string };

/**
 * One in-flight poll per provider. The console's timer fires without awaiting
 * the previous answer, and the profile read after a completed handshake adds
 * latency in which an overlapping call would otherwise find the pending
 * session already gone and report it as "no session in flight".
 */
const polling = new Map<string, Promise<DeviceLoginPollResult>>();
/**
 * The finished handshake's answer, replayed to overlapping callers until the
 * next `start` clears it. Without this, the call that arrives between "pending
 * deleted" and "done returned" would be told the session never existed.
 */
const completed = new Map<string, DeviceLoginPollResult>();

/** Begin a console sign-in for one provider; returns the browser URL. */
export async function startDeviceLogin(providerId: string, region: BridgeRegion): Promise<{ authUrl: string }> {
  const { verifier } = pkcePair();
  const nonce = randomUUID();
  const machineId = loadDeviceMachineId(host.ocrHome());
  const login: PendingLogin = { nonce, verifier, expiresAt: Date.now() + DEVICE_FLOW_TIMEOUT_MS };
  pending.set(providerId, login);
  completed.delete(providerId);
  return { authUrl: deviceAuthUrl(region, login, machineId) };
}

/**
 * Poll the in-flight sign-in once. `done: false` with no error means the human has
 * not finished; `done: true` carries the token core writes into the store. The
 * refreshable bundle is persisted here, keyed by that same token, so the daemon
 * started on this credential can renew it without another browser round-trip.
 * The account's display name rides along as an advisory `label` for a NEW row.
 */
async function pollDeviceLoginOnce(providerId: string, region: BridgeRegion): Promise<DeviceLoginPollResult> {
  const login = pending.get(providerId);
  if (!login) return { done: false, error: 'no web-login session in flight — click the sign-in button again' };
  if (Date.now() > login.expiresAt) {
    pending.delete(providerId);
    return { done: false, error: 'web login timed out — click the sign-in button again' };
  }
  let res: Response;
  try {
    res = await host.fetch(devicePollUrl(region, login.nonce, login.verifier), {
      headers: { accept: 'application/json', 'user-agent': DEVICE_UA },
      signal: AbortSignal.timeout(DEVICE_REQUEST_TIMEOUT_MS),
    }, { provider: providerId }, egressMode());
  } catch (err) {
    return { done: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (res.status === 404) return { done: false }; // the human has not finished yet
  if (!res.ok) return { done: false, error: `Qoder device-login poll failed: HTTP ${res.status}` };
  let bundle: DeviceBundle | undefined;
  try {
    bundle = parseDeviceResponse(await readJson(res));
  } catch (err) {
    return { done: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!bundle) return { done: false, error: 'Qoder device-login poll returned no token' };
  // A concurrent `start` may have replaced this session while the handshake was
  // completing; only clear the one this poll actually consumed.
  if (pending.get(providerId) === login) pending.delete(providerId);
  // Keyed by the token CORE will store, so the daemon opened on that key finds it.
  saveBundle(host.ocrHome(), region, bundle.token, bundle);
  const label = await fetchAccountLabel(region, bundle.token, providerId);
  return { done: true, token: bundle.token, ...(label ? { label } : {}) };
}

export async function pollDeviceLogin(providerId: string, region: BridgeRegion): Promise<DeviceLoginPollResult> {
  const reported = completed.get(providerId);
  if (reported) return reported;
  const inflight = polling.get(providerId);
  if (inflight) return inflight;
  const run = pollDeviceLoginOnce(providerId, region).then((result) => {
    if (result.done) completed.set(providerId, result);
    return result;
  });
  polling.set(providerId, run);
  try {
    return await run;
  } finally {
    if (polling.get(providerId) === run) polling.delete(providerId);
  }
}

/** Forget a pending sign-in (the console dialog was closed). */
export function cancelDeviceLogin(providerId: string): void {
  pending.delete(providerId);
  polling.delete(providerId);
  completed.delete(providerId);
}

/**
 * The token this credential's daemon should hold right now, or `null` when this
 * credential never came through the browser flow.
 *
 * The credential-store row holds the access token written at sign-in; silent
 * refresh rotates it upstream, so a live bundle wins over the stored row. A
 * rejected refresh (400/401/403 — the vendor answers "token was expired" with a
 * 400) is a dead login: the bundle is dropped so the next attempt reports the
 * credential as refused instead of replaying a chain that cannot work.
 */
export async function resolveDeviceToken(
  region: BridgeRegion,
  secret: string,
  provider?: string,
): Promise<{ token: string; expiresAt?: number } | null> {
  const home = host.ocrHome();
  const stored = loadBundle(home, region, secret);
  if (!stored) return null;
  const stale = { token: stored.token, expiresAt: stored.expiresAt };
  if (!needsRefresh(stored) || !stored.refreshToken) return stale;
  let res: Response;
  try {
    res = await host.fetch(deviceRefreshUrl(region), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': DEVICE_UA },
      body: JSON.stringify({ refresh_token: stored.refreshToken, machine_id: loadDeviceMachineId(home) }),
      signal: AbortSignal.timeout(DEVICE_REQUEST_TIMEOUT_MS),
    }, provider ? { provider } : undefined, egressMode());
  } catch {
    // Transport trouble is not a credential verdict: serve the old token and let
    // the vendor's answer, not the network, decide what the refusal is.
    return stale;
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    dropBundle(home, region, secret);
    return stale;
  }
  if (!res.ok) return stale;
  let next: DeviceBundle | undefined;
  try {
    next = parseDeviceResponse(await readJson(res));
  } catch {
    return stale;
  }
  if (!next) return stale;
  const merged: DeviceBundle = {
    ...next,
    refreshToken: next.refreshToken || stored.refreshToken,
    ...(next.uid ?? stored.uid ? { uid: next.uid ?? stored.uid } : {}),
    ...(next.refreshExpiresAt ?? stored.refreshExpiresAt
      ? { refreshExpiresAt: next.refreshExpiresAt ?? stored.refreshExpiresAt }
      : {}),
  };
  saveBundle(home, region, secret, merged);
  return { token: merged.token, expiresAt: merged.expiresAt };
}
