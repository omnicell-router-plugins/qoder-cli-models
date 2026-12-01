/** Operator-facing failures that are not a Qoder transport error. */
import type { BridgeRegion } from './cli-path.js';
import { describeDoor, PAT_ENV, type BridgeCredential } from './credential.js';
export class BridgeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeInputError';
  }
}

/** The machine has no `qodercli login` for the daemon to reuse. */
export class BridgeAuthError extends Error {
  constructor(message = 'qodercli is not logged in on this machine. Run `qodercli login`, then retry.') {
    super(message);
    this.name = 'BridgeAuthError';
  }
}

/**
 * The login works and there is credit left, but this account's plan does not
 * cover the model. Distinct from `BridgeQuotaError`: nothing is spent, and
 * waiting fixes nothing — only another account, or another model, does.
 */
export class BridgeEntitlementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeEntitlementError';
  }
}

/**
 * The login works, the plan would cover the model, and the credits behind it are
 * gone. Qoder answers this with the SAME pricing link it uses for a plan refusal
 * (and `getModels()` flips `isEnabled` to false for every model), so the refusal
 * text cannot tell the two apart and this class must not be guessed at it:
 * `remoteFailure` asks the daemon's usage read first. Distinct from
 * `BridgeEntitlementError` because the fix differs — wait for the reset or top
 * up, instead of changing account or model.
 */
export class BridgeQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeQuotaError';
  }
}

/** The model step exceeded the provider wall clock. The parked tool wait does not use this timer. */
/**
 * How to say "you do not have to log this machine in". A token in the gateway's
 * environment is the headless door and belongs to that process, so setting one
 * takes a restart; the console's own credential store is the live door — add a
 * key, activate it, and the next request runs on it without a restart.
 */
export function patHint(region: BridgeRegion): string {
  return ` Or use an account without a terminal login: add a credential for this provider in the console (a personal access token from the vendor's own page, or a browser authorization), or set ${PAT_ENV[region]} in the gateway's environment, which needs a restart.`;
}

/**
 * How to move this provider onto an account that works, in one sentence, worded
 * for the door in use. A terminal login and a console credential both take
 * effect on the next request; an environment variable belongs to the gateway
 * process and does not.
 */
export function switchHint(region: BridgeRegion, credential?: BridgeCredential): string {
  if (!credential || credential.door === 'machine') {
    return `Log the CLI into an account that may make this call — switching needs no gateway restart.${patHint(region)}`;
  }
  if (credential.door === 'env') {
    return `Replace ${credential.envVar ?? PAT_ENV[region]} with a token whose account may make this call (the variable belongs to the gateway process, so that needs a restart), or add a credential for this provider in the console, which does not.`;
  }
  return `Activate another credential for this provider in the console — or add one — which needs no gateway restart.`;
}

/**
 * What to tell an operator whose daemon holds no usable credential. The advice
 * depends on WHICH door that credential came through: a token is replaced, a
 * browser authorization is re-granted, a machine login is re-run, and only the
 * machine-login case points at the terminal.
 */
export function authAdvice(region: BridgeRegion, credential?: BridgeCredential): string {
  const cmd = region === 'cn' ? 'qoderclicn' : 'qodercli';
  if (credential && credential.door !== 'machine') {
    const kind = credential.door === 'env' ? `the access token in ${credential.envVar ?? PAT_ENV[region]}` : describeDoor(credential, region);
    return `The Qoder API (${cmd}) refused ${kind}. Replace it — a token is set again in the console or in that environment variable, a browser authorization is re-granted from the console — or remove it so this provider falls back to this machine's \`${cmd} login\`.`;
  }
  return `${cmd} is not logged in on this machine. Run \`${cmd} login\`, then retry.${patHint(region)}`;
}
export class BridgeTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeTimeoutError';
  }
}

/**
 * A refusal about credentials, about the credit behind them, or about the plan
 * that holds them. `spend` is the one the link alone cannot resolve: Qoder sends
 * the same pricing page for a spent account and for a model the plan excludes.
 */
export type BridgeRefusal = 'login' | 'spend' | 'quota' | 'entitlement';

/** Qoder points a plan refusal at its pricing page; that link is the tell. */
const PRICING_URL_RE = /https?:\/\/[^\s"'}\]]*pricing[^\s"'}\]]*/i;

/** Codes the CLI's own error table uses when the borrowed login stopped working. */
const LOGIN_RE = /\b401\b|\b402\b|user_not_login_error|auth\.failed|auth\.token\.invalid|auth\.token\.cosy\.invalid|auth\.signature\.mismatch|auth\.user\.mismatch|auth\.user\.not\.found|not logged in|please log\s?in|\blogin\b|unauthoriz|access_token_invalid|access token/i;

/**
 * The CLI's wording for a credential it was HANDED (`accessToken` / `accessTokenFromEnv`)
 * rather than a login it borrowed from the machine: `DaemonRpcError` with
 * `code: 'access_token_invalid'`, "The provided access token was rejected by the API".
 * Verified against qoderclicn 1.1.100 — the daemon still reports `state: 'ready'`,
 * `accountInfo()` and `getUsageInfo()` throw this, and `getModels()` answers ZERO
 * rows, so an unhandled refusal here would otherwise publish an empty catalog.
 */
const TOKEN_RE = /access[\s_-]?token/i;

/** True when the refusal is about a token the operator supplied, not a terminal login. */
export function tokenRefusal(message: string): boolean {
  return TOKEN_RE.test(message);
}

/** Codes that say the plan is not the question and the credits are. */
const QUOTA_RE = /quota\.exceeded|quota\.exhausted|insufficient|out of credit|no credit|credit exhausted/i;

/** Codes that mean the credentials are fine and the plan is not. */
const ENTITLEMENT_RE = /\b403\b|auth\.plan\.not\.supported|auth\.user\.inactive|auth\.user\.plan\.query\.failed|auth\.user\.validation\.failed|not entitled|no permission|permission denied|upgrade|subscription|tier/i;

/**
 * Which family a remote refusal belongs to, or `undefined` when it says nothing
 * about the account.
 *
 * The daemon hands a refusal over as a flat string
 * (`inference.remoteChat.stream failed (403): {"pricingUrl":...}`). Left alone it
 * becomes an anonymous 502, which the core reads as a transport fault and cools
 * the whole model down — a plan limit then reads as "every model on this tier is
 * cooling down, retrying will not help", which is the wrong advice for the
 * operator. Precedence is deliberate: the CLI's signature/token codes arrive on a
 * 403 too, and those are a dead login, not a plan question. A pricing link goes to
 * `spend` rather than a verdict, because it is what Qoder sends both when the plan
 * excludes the model and when the account has simply run out of credit.
 */
export function classifyRefusal(message: string): BridgeRefusal | undefined {
  if (PRICING_URL_RE.test(message)) return 'spend';
  if (QUOTA_RE.test(message)) return 'quota';
  if (LOGIN_RE.test(message)) return 'login';
  return ENTITLEMENT_RE.test(message) ? 'entitlement' : undefined;
}

/** The pricing page named in a refusal, when there is one. */
export function pricingUrlOf(message: string): string | undefined {
  return PRICING_URL_RE.exec(message)?.[0];
}
