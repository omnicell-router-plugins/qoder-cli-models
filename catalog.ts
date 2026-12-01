import type { ModelServicePluginHost } from '../../backend/src/plugins/types.js';
import { toOcrDef, type VendorCapabilities, type VendorReasoning } from '../../backend/src/plugins/catalog-def.js';
import { BridgeAuthError, BridgeEntitlementError } from './errors.js';

/**
 * The fields `daemon.getModels()` publishes that this plugin is willing to
 * read. Anything else stays out of the def — a missing field is "not stated".
 */
export interface BridgeModelInfo {
  value: string;
  modelId?: string;
  displayName?: string;
  isEnabled?: boolean;
  isDefault?: boolean;
  isReasoning?: boolean;
  isVl?: boolean;
  priceFactor?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  efforts?: string[];
  defaultEffort?: string;
  supportsDisabled?: boolean;
  defaultContextWindow?: number;
  /** Supported configurable window sizes; the largest is the fallback when no default is designated. */
  availableContextWindows?: number[];
  scene?: string;
}

export function modelIdOf(row: BridgeModelInfo): string {
  return (row.modelId || row.value || '').trim();
}

/** Same id can show up once per scene. A row marked default replaces an earlier one. */
export function dedupeModelInfos(rows: BridgeModelInfo[]): BridgeModelInfo[] {
  const byId = new Map<string, BridgeModelInfo>();
  for (const row of rows) {
    const id = modelIdOf(row);
    if (!id) continue;
    const prev = byId.get(id);
    if (!prev || (row.isDefault === true && prev.isDefault !== true)) byId.set(id, row);
  }
  return [...byId.values()];
}

export function modelInfoToDef(row: BridgeModelInfo): Record<string, unknown> {
  const id = modelIdOf(row);
  const caps: VendorCapabilities = { id };
  const name = row.displayName?.trim();
  if (name) caps.name = name;
  const reasoning = reasoningOf(row);
  if (reasoning) caps.reasoning = reasoning;
  if (row.isVl === true) caps.inputModalities = ['text', 'image'];
  const limit: NonNullable<VendorCapabilities['limit']> = {};
  // `defaultContextWindow` is the vendor's designated tier; `maxInputTokens` is
  // a DIFFERENT fact (the prompt cap). When the daemon omits the default but
  // still lists `availableContextWindows`, the largest listed tier is the
  // honest window — the same rule the CLI's own `deriveModelConfig` applies
  // (`Math.max(...available_context_windows)`). Without either, `context` stays
  // ABSENT: catalog-def.ts iron rule 4 forbids inventing it from `input`.
  const window =
    positive(row.defaultContextWindow) === true
      ? row.defaultContextWindow
      : largestWindow(row.availableContextWindows);
  if (positive(window)) limit.context = window;
  if (positive(row.maxInputTokens)) limit.input = row.maxInputTokens;
  if (positive(row.maxOutputTokens)) limit.output = row.maxOutputTokens;
  if (Object.keys(limit).length > 0) caps.limit = limit;
  // `isEnabled` is account STATE, not catalog truth — whether a model works is
  // proven by calling it. It rides along under `vendor` for observability only
  // and never becomes a def-level hide.
  const vendor: Record<string, unknown> = {};
  if (typeof row.isEnabled === 'boolean') vendor.isEnabled = row.isEnabled;
  if (typeof row.priceFactor === 'number' && Number.isFinite(row.priceFactor)) vendor.price_factor = row.priceFactor;
  if (row.scene) vendor.scene = row.scene;
  if (Object.keys(vendor).length > 0) caps.vendor = vendor;
  return toOcrDef(caps);
}

function reasoningOf(row: BridgeModelInfo): VendorReasoning | undefined {
  const efforts = row.efforts?.map((level) => level.trim()).filter(Boolean);
  const thinks = row.isReasoning === true || (efforts?.length ?? 0) > 0;
  if (!thinks) return undefined;
  const reasoning: VendorReasoning = {};
  if (efforts?.length) reasoning.efforts = efforts;
  if (row.defaultEffort?.trim()) reasoning.defaultEffort = row.defaultEffort.trim();
  if (typeof row.supportsDisabled === 'boolean') reasoning.disableable = row.supportsDisabled;
  return reasoning;
}

function positive(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Largest listed `availableContextWindows` tier, or undefined when none is usable. */
function largestWindow(windows: number[] | undefined): number | undefined {
  if (!Array.isArray(windows)) return undefined;
  const usable = windows.filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0);
  return usable.length > 0 ? Math.max(...usable) : undefined;
}

export async function pullBridgeModels(
  host: ModelServicePluginHost,
  listModels: () => Promise<BridgeModelInfo[]>,
  id: string,
  opts: { pattern?: string; ids?: string[]; dryRun?: boolean } = {},
): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  if (!host.pull.getProviderNode(id)) {
    return { httpStatus: 404, body: { success: false, error: `Provider '${id}' is not defined in the provider defs file` } };
  }
  let rows: BridgeModelInfo[];
  try {
    rows = await listModels();
  } catch (err) {
    if (err instanceof BridgeAuthError) {
      return { httpStatus: 401, body: { success: false, authHint: true, error: err.message } };
    }
    // A plan refusal is not a reachability problem: reporting it as
    // `pull_unreachable` would send the operator to check the proxy.
    if (err instanceof BridgeEntitlementError) {
      return { httpStatus: 403, body: { success: false, reasonCode: 'pull_forbidden', error: err.message } };
    }
    return {
      httpStatus: 502,
      body: { success: false, reasonCode: 'pull_unreachable', cause: err instanceof Error ? err.message : String(err) },
    };
  }
  const models = dedupeModelInfos(rows).map((row) => modelInfoToDef(row)).filter((row) => row.id);
  const enriched = (await host.pull.enrichFromCatalog(models, id)) as Array<Record<string, unknown> & { id: string }>;
  const pattern = opts.pattern?.trim();
  const idFilter = opts.ids?.length ? new Set(opts.ids.map(String)) : undefined;
  const matched = enriched.filter(
    (row) => (!pattern || host.pull.matchesGlob(pattern, String(row.id))) && (!idFilter || idFilter.has(String(row.id))),
  );
  const existing = host.pull.getModelDefs(id);
  const pullable = matched.filter((row) => !(String(row.id) in existing));
  // `disabled` on a def is legacy residue (an earlier mapping encoded the
  // account's `isEnabled` flag there; current pulls never write one). Clear it
  // on already-defined models so a stale hide cannot outlive its cause.
  // Operator hides live in the catalog override store and still win.
  const staleHides = matched.filter((row) => (existing as Record<string, any>)[String(row.id)]?.disabled === true);
  if (opts.dryRun) {
    return {
      httpStatus: 200,
      body: { status: 'ok', live: true, matched: matched.length, pullable: pullable.length, cleared: staleHides.length, models: pullable },
    };
  }
  let pulled = 0;
  for (const row of pullable) {
    const result = host.pull.upsertModel(id, String(row.id), host.pull.catalogToDef(row));
    if (!result.success) return { httpStatus: 400, body: result };
    pulled++;
  }
  let cleared = 0;
  for (const row of staleHides) {
    const next = { ...((existing as Record<string, any>)[String(row.id)] ?? {}) };
    delete next.disabled;
    const result = host.pull.upsertModel(id, String(row.id), next);
    if (!result.success) return { httpStatus: 400, body: result };
    cleared++;
  }
  return {
    httpStatus: 200,
    body: {
      status: 'ok',
      success: true,
      live: true,
      matched: matched.length,
      pullable: pullable.length,
      cleared,
      pulled,
      skipped: matched.length - pullable.length,
    },
  };
}
