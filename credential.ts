/**
 * Which credential a daemon runs on.
 *
 * OCR owns the credential store (ADR-0006): the console adds keys, activates one,
 * reorders the chain, and hands the active one to the plugin on every call. This
 * module translates that key into the payload the CLI accepts, and gives the
 * daemon cache a dimension that is never the secret itself — two accounts behind
 * one binary are two daemons, and the cache names them by a digest.
 *
 * The four doors, most specific first:
 * - `device`  a browser sign-in started from the console. The CLI will not read
 *   one as a bearer token, so it is handed over through the host's
 *   `fetch_job_token` callback, which qoderclicn 1.1.100 calls and accepts — and
 *   renews from this plugin's bundle when the vendor rotates it.
 * - `token`   a personal access token pasted in the console (`QODER_…`,
 *   `QODERCN_…`, `pt-…`). The CLI runs its own exchange chain from it.
 * - `env`     the same kind of token taken from the gateway's own environment,
 *   for a headless box with no console.
 * - `machine` no auth payload: borrow this machine's CLI login. Core stores this door
 *   as a credential ROW whose value is the marker `ocr:machine`, so it is visible,
 *   pinnable, disableable and deletable exactly like a real key.
 * - `device` is recognised by core's `dt-` marker OR — because the vendor's token
 *   text carries no guaranteed prefix — by this plugin's own bundle holding a row
 *   for the exact stored value.
 */
import { createHash } from 'node:crypto';
import { accessToken, accessTokenFromEnv, jobToken, qodercliAuth } from '@qoder-ai/qoder-agent-sdk';
import type { StartDaemonOptions } from '@qoder-ai/qoder-agent-sdk';
import type { BridgeRegion } from './cli-path.js';

/** The payload `startDaemon({ auth })` takes. */
export type DaemonAuth = NonNullable<StartDaemonOptions['auth']>;

/** How a daemon got its credential — the door a refusal has to name. */
export type CredentialDoor = 'device' | 'token' | 'env' | 'machine';

export interface BridgeCredential {
  readonly door: CredentialDoor;
  /**
   * This credential's identity for the daemon cache: a digest of the secret, the
   * env var's name, or `machine`. The secret never becomes a map key — a crash
   * dump, a log line or a stack snapshot must not carry it.
   */
  readonly id: string;
  /** Region env var holding the token, when `door === 'env'`. */
  readonly envVar?: string;
  /** What to hand `startDaemon` / `Daemon.auth`. */
  readonly auth: DaemonAuth;
}

/** The door id of this machine's CLI login — the only one a terminal moves. */
export const MACHINE_DOOR = 'machine';

/**
 * A browser (device-flow) token. Core presents a console sign-in under this
 * `dt-` marker, and a row pasted from another machine may carry it too — but the
 * vendor's own token text has no guaranteed prefix, so this is NOT the only way a
 * sign-in is recognized (see `signInTokenProbe`).
 */
const DEVICE_RE = /^dt-/i;

/**
 * How a browser authorization is renewed.
 *
 * The CLI asks its daemon for a job token on `initial`, `expiring` and
 * `unauthorized`, and a bearer pasted into a callback cannot answer two of those:
 * the vendor rotates the token on refresh, so the value the console stored goes
 * stale while the LOGIN is still fine. The plugin's own bundle (`device-auth.ts`)
 * knows how to refresh, and this seam is how `credentialFor` — a pure function
 * with no host access — reaches it. Absent (a bare unit test, or a build without
 * the bundle module) leaves the pasted bearer as the only answer, which is the
 * pre-refresh behaviour.
 */
export type DeviceTokenSource = (region: BridgeRegion, secret: string) => Promise<{ token: string; expiresAt?: number } | null>;
/**
 * The second door fact: "did this plugin itself obtain this credential through
 * the browser?" A sign-in token has no stable prefix, so the bundle it left behind
 * is the only evidence — and core's operator-facing `dt-` marker is a display
 * convention, not a fact about the token.
 */
export type SignInTokenProbe = (region: BridgeRegion, secret: string) => boolean;

let deviceTokenSource: DeviceTokenSource | undefined;
let signInTokenProbe: SignInTokenProbe | undefined;

/** Install (or clear) the refresh seam. Called once from the plugin entry. */
export function setDeviceTokenSource(source: DeviceTokenSource | undefined): void {
  deviceTokenSource = source;
}

/** Install (or clear) the "is this a browser sign-in" probe. */
export function setSignInTokenProbe(probe: SignInTokenProbe | undefined): void {
  signInTokenProbe = probe;
}

async function deviceJobToken(region: BridgeRegion, bearer: string): Promise<{ token: string; expiresAt?: number }> {
  const fresh = await deviceTokenSource?.(region, bearer).catch(() => null);
  if (!fresh?.token) return { token: bearer };
  return fresh.expiresAt ? { token: fresh.token, expiresAt: fresh.expiresAt } : { token: fresh.token };
}

/**
 * The stored value that means "hand the CLI NO credential — borrow the login this
 * machine already holds". Must match core's `MACHINE_LOGIN_VALUE`
 * (`backend/src/opencode/credentials/types.ts`), which owns the spelling because the
 * value is a stored credential.
 *
 * This is the WHOLE difference on the execution line: the daemon, its cache key, the
 * chain and the spread are unchanged — only the auth payload differs (no
 * `accessToken`, so `qodercliAuth()` borrows the machine login). Without it, any
 * stored credential made this plugin's own login unreachable.
 */
export const MACHINE_LOGIN_VALUE = 'ocr:machine';

/**
 * The credential for this region, given whatever key the core handed the plugin.
 * An empty key is not a failure — it is the machine's own CLI login, the door this
 * plugin started with and the one a headless box still uses. The marker above lands
 * on that same door.
 */
export function credentialFor(region: BridgeRegion, secret?: string): BridgeCredential {
  const value = typeof secret === 'string' ? secret.trim() : '';
  // The marker falls THROUGH to the machine door below: it is a credential row whose
  // meaning is "no auth payload", not a secret.
  if (value && value !== MACHINE_LOGIN_VALUE) {
    const id = `key:${createHash('sha256').update(value).digest('hex').slice(0, 12)}`;
    // A browser sign-in: the console's `dt-` marker, OR this plugin's own bundle
    // for the exact stored value (the vendor's token text has no guaranteed
    // prefix, so the bundle is the authoritative evidence).
    if (DEVICE_RE.test(value) || signInTokenProbe?.(region, value) === true) {
      // The CLI asks the host for a job token on `initial`, `expiring` and
      // `unauthorized`; the bundle can silently renew, and when it cannot the
      // stored bearer is returned so the vendor's refusal is what an operator
      // sees — never a pretend refresh.
      return { door: 'device', id, auth: jobToken(async () => deviceJobToken(region, value)) };
    }
    // A token of an unrecognized shape still goes out as a token: the vendor's
    // answer decides, and its answer is what the refusal reports.
    return { door: 'token', id, auth: accessToken(value) };
  }
  const envVar = patEnvVar(region);
  if (envVar) return { door: 'env', id: `env:${envVar}`, envVar, auth: accessTokenFromEnv(envVar) };
  return { door: 'machine', id: MACHINE_DOOR, auth: qodercliAuth() };
}

/**
 * The door in operator's words, for a refusal. `the access token in QODERCN_…`
 * reads better mid-sentence than a category name, and each phrase names the
 * place the operator can actually change.
 */
export function describeDoor(credential: BridgeCredential, region: BridgeRegion): string {
  switch (credential.door) {
    case 'device': return 'the browser authorization added in the console';
    case 'token': return 'the personal access token added in the console';
    case 'env': return `the access token in ${credential.envVar ?? PAT_ENV[region]}`;
    case 'machine': return "this machine's CLI login";
  }
}

/**
 * Where each region may read a personal access token instead of a terminal
 * login. These are the SDK's own region-scoped names, so a token handed over
 * from the vendor's own page needs no `login` at all: the CLI takes it and runs
 * its own exchange chain. An environment variable belongs to the gateway
 * process, so setting one takes a restart — the console's credential store does
 * not, which is why both exist.
 */
export const PAT_ENV: Record<BridgeRegion, string> = {
  intl: 'QODER_PERSONAL_ACCESS_TOKEN',
  cn: 'QODERCN_PERSONAL_ACCESS_TOKEN',
};

/** The env var holding this region's PAT, or `undefined` when none is set. */
export function patEnvVar(region: BridgeRegion): string | undefined {
  const name = PAT_ENV[region];
  return process.env[name]?.trim() ? name : undefined;
}

/** True when the CLI's own credential files are this daemon's credential. */
export function watchesMachineLogin(credential: BridgeCredential): boolean {
  return credential.door === 'machine';
}

/**
 * The door an account switch should be announced to: region plus credential
 * identity, without the binary (a saved path change keeps the same door). The
 * session hub registers under this key, so switching the machine login releases
 * the machine-login hub's live queries and nobody else's.
 */
/**
 * The door an account switch should be announced to. The secret is never part of
 * it — only the door identity — so a listener is bound to one credential and no
 * log line or crash dump can carry the key. A saved path change keeps the same
 * door, which is why the binary is not in the key either.
 */
export function doorKey(region: BridgeRegion, credential: BridgeCredential): string {
  return `${region}:${credential.id}`;
}
