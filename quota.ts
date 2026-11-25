import type { QuotaAdapterContext, QuotaProbeOutcome, QuotaWindow } from '../../backend/src/quota/types.js';
import type { BridgeRegion } from './cli-path.js';

/** Daemon usage read. Field names match `UsageInfo`; the account id is not kept. */
export interface CliUsage {
  userQuota?: { total?: number; used?: number; remaining?: number; percentage?: number };
  orgResourcePackage?: { used?: number; cap?: number; remaining?: number; available?: boolean };
  expiresAt?: number;
  isQuotaExceeded?: boolean;
}

export interface CliQuotaRead {
  authed: boolean;
  usage?: CliUsage | null;
  plan?: string;
  error?: unknown;
}

interface PoolLegs {
  used: number | null;
  total: number | null;
  remaining: number | null;
  percentage: number | null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Epoch ms from seconds or milliseconds (magnitude rule). */
function epochMs(value: unknown): number | null {
  const n = num(value);
  if (n === null || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n;
}

/**
 * One window from one pool. When two of used/total/remaining are present they
 * decide the third; `percentage` is only a fallback. `total = 0` and not
 * exceeded means no stated cap.
 */
function poolWindow(name: string, nameCode: string | undefined, legs: PoolLegs, resetAt: number | null, exceeded: boolean): QuotaWindow | undefined {
  const { used, total, remaining, percentage } = legs;
  if (used === null && total === null && remaining === null && percentage === null) return undefined;
  const cap = total ?? (used !== null && remaining !== null ? used + remaining : null);
  const spent = used ?? (cap !== null && remaining !== null ? cap - remaining : null);
  const left = remaining ?? (cap !== null && spent !== null ? cap - spent : null);
  const remainingPct = cap !== null && cap > 0 && left !== null
    ? Math.max(0, Math.min(100, (left / cap) * 100))
    : percentage !== null
      ? Math.max(0, Math.min(100, percentage <= 1 ? percentage * 100 : percentage))
      : null;
  const unlimited = cap === 0 && !exceeded;
  return {
    name,
    ...(nameCode === undefined ? {} : { nameCode }),
    used: spent,
    total: unlimited ? null : cap,
    remainingPct,
    resetAt,
    unlimited,
  };
}

function orgWindow(pkg: CliUsage['orgResourcePackage'], resetAt: number | null, exceeded: boolean): QuotaWindow | undefined {
  if (!pkg || pkg.available === false) return undefined;
  const cap = num(pkg.cap);
  return poolWindow(
    'Org pool',
    'orgPool',
    { used: num(pkg.used), total: cap !== null && cap < 0 ? null : cap, remaining: num(pkg.remaining), percentage: null },
    resetAt,
    exceeded,
  );
}

/** Account pool plus the org package when this account actually has one. */
export function quotaFromUsage(usage: CliUsage, plan?: string): { windows: QuotaWindow[]; plan?: string } | undefined {
  const bucket = usage.userQuota;
  if (!bucket) return undefined;
  const exceeded = usage.isQuotaExceeded === true;
  const resetAt = epochMs(usage.expiresAt);
  const account = poolWindow(
    plan && plan.length > 0 ? plan : 'Credits',
    plan ? undefined : 'credits',
    { used: num(bucket.used), total: num(bucket.total), remaining: num(bucket.remaining), percentage: num(bucket.percentage) },
    resetAt,
    exceeded,
  );
  if (!account) return undefined;
  const org = orgWindow(usage.orgResourcePackage, resetAt, exceeded);
  return { windows: org ? [account, org] : [account], ...(plan ? { plan } : {}) };
}

function classifyThrown(err: unknown): 'timeout' | 'network' {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const name = e?.name ?? '';
  const code = typeof e?.cause?.code === 'string' ? e.cause.code : '';
  if (
    name === 'HeadersTimeoutError' ||
    name === 'BodyTimeoutError' ||
    code === 'ETIMEDOUT' ||
    /timed out|timeout/i.test(`${name} ${e?.message ?? ''} ${e?.cause?.message ?? ''}`)
  ) {
    return 'timeout';
  }
  return 'network';
}

function causeLine(err: unknown): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const parts = [e?.name ?? 'Error', e?.message, e?.cause?.code, e?.cause?.message].filter((part): part is string => typeof part === 'string' && part.length > 0);
  const flat = parts.join(': ').replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
}

const USAGE_URL = 'qodercli://get_usage_info';

/**
 * Quota for the machine CLI login. `ctx.key` is empty: this provider stores
 * no OCR credential, and the daemon reads the CLI's own login.
 */
export async function checkCliQuota(
  ctx: QuotaAdapterContext,
  region: BridgeRegion,
  load: () => Promise<CliQuotaRead>,
): Promise<QuotaProbeOutcome> {
  const started = (ctx.now ?? Date.now)();
  const cmd = region === 'cn' ? 'qoderclicn' : 'qodercli';
  let read: CliQuotaRead;
  try {
    read = await load();
  } catch (err) {
    const reason = classifyThrown(err);
    return {
      ok: false,
      reason,
      http: { url: USAGE_URL, ok: false, durationMs: (ctx.now ?? Date.now)() - started, error: reason, detail: causeLine(err) },
    };
  }
  const durationMs = (ctx.now ?? Date.now)() - started;
  if (!read.authed) {
    return {
      ok: false,
      reason: 'auth',
      http: { url: USAGE_URL, ok: false, durationMs, detail: `${cmd} is not logged in on this machine. Run \`${cmd} login\`, then retry.` },
    };
  }
  const usage = read.usage ?? null;
  const parsed = usage ? quotaFromUsage(usage, read.plan) : undefined;
  const body = usage
    ? { userQuota: usage.userQuota, orgResourcePackage: usage.orgResourcePackage, isQuotaExceeded: usage.isQuotaExceeded, expiresAt: usage.expiresAt, plan: read.plan }
    : undefined;
  if (!parsed) {
    return { ok: false, reason: 'shape', http: { url: USAGE_URL, ok: false, durationMs, ...(body ? { body } : {}), detail: `${cmd} returned no quota buckets` } };
  }
  return { ok: true, windows: parsed.windows, ...(parsed.plan ? { plan: parsed.plan } : {}), http: { url: USAGE_URL, ok: true, durationMs, body } };
}
