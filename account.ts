import { statSync } from 'node:fs';
import { join } from 'node:path';
import { credentialHome, type BridgeRegion } from './cli-path.js';

/**
 * Who the daemon is logged in as. Only `accountId` is load-bearing: it is the
 * identity a Qoder session UUID belongs to, so a transcript bound to one id can
 * never be resumed under another. `plan` is decoration for the operator.
 */
export interface BridgeAccount {
  accountId?: string;
  email?: string;
  plan?: string;
}

/**
 * Login files the two CLIs write on `login`. Both layouts are listed because
 * they differ: the international home keeps `.auth/id`, the China home keeps
 * `.auth/user`. Files that are absent contribute a marker anyway, so deleting a
 * credential (a logout) changes the stamp too.
 */
const CREDENTIAL_FILES = ['.auth/user', '.auth/id', '.auth/machine_id', '.keychain-salt'];

/**
 * Size + mtime signature of the region's on-disk login, or `undefined` when the
 * CLI has written no credential at all (nothing to watch).
 *
 * This is a CHANGE signal, not an identity: the files are encrypted and must
 * stay unread (AGENTS — credentials are the core's truth, a plugin borrows the
 * CLI's login and never parses it). A stamp change says "ask the daemon who you
 * are now", and `daemon.accountInfo()` answers that.
 */
export function credentialStamp(region: BridgeRegion, home: string = credentialHome(region)): string | undefined {
  const parts: string[] = [];
  for (const name of CREDENTIAL_FILES) {
    const stamp = statStamp(join(home, name));
    parts.push(stamp ?? `${name}:-`);
  }
  return parts.some((part) => !part.endsWith(':-')) ? parts.join('|') : undefined;
}

function statStamp(file: string): string | undefined {
  try {
    const info = statSync(file);
    return info.isFile() ? `${info.size}@${Math.round(info.mtimeMs)}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Account view of one daemon answer. `undefined` means the identity is unknown
 * (logged out, or a CLI with no account surface) — never "no account".
 */
export function accountFrom(info: { userId?: unknown; email?: unknown; subscriptionType?: unknown } | null | undefined): BridgeAccount | undefined {
  if (!info) return undefined;
  const accountId = text(info.userId);
  const email = text(info.email);
  const plan = text(info.subscriptionType);
  if (!accountId && !email && !plan) return undefined;
  return {
    ...(accountId ? { accountId } : {}),
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
  };
}

/**
 * How to name an account to an operator: the login's email reads best, the id is
 * the stable fallback, and `undefined` means the CLI would not name it at all
 * (logged out, or an old CLI with no account surface) — which the messages must
 * say by omission rather than with a placeholder.
 */
export function describeAccount(account: BridgeAccount | undefined): string | undefined {
  return account?.email ?? account?.accountId;
}

/** True when the login demonstrably names a different account. */
export function isAccountSwitch(previous: BridgeAccount | undefined, next: BridgeAccount | undefined): boolean {
  const before = previous?.accountId;
  const now = next?.accountId;
  if (!before || !now) return false;
  return before !== now;
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}
