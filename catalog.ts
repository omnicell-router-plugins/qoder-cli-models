import type { ModelServicePluginHost } from '../../backend/src/plugins/types.js';
import { toOcrDef, type VendorCapabilities, type VendorReasoning } from '../../backend/src/plugins/catalog-def.js';
import { BridgeAuthError } from './errors.js';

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
  if (positive(row.defaultContextWindow)) limit.context = row.defaultContextWindow;
  if (positive(row.maxInputTokens)) limit.input = row.maxInputTokens;
  if (positive(row.maxOutputTokens)) limit.output = row.maxOutputTokens;
  if (Object.keys(limit).length > 0) caps.limit = limit;
  if (row.isEnabled === false) caps.disabled = true;
  const vendor: Record<string, unknown> = {};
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
  if (opts.dryRun) {
    return { httpStatus: 200, body: { status: 'ok', live: true, matched: matched.length, pullable: pullable.length, models: pullable } };
  }
  let pulled = 0;
  for (const row of pullable) {
    const result = host.pull.upsertModel(id, String(row.id), host.pull.catalogToDef(row));
    if (!result.success) return { httpStatus: 400, body: result };
    pulled++;
  }
  return {
    httpStatus: 200,
    body: {
      status: 'ok',
      success: true,
      live: true,
      matched: matched.length,
      pullable: pullable.length,
      pulled,
      skipped: matched.length - pullable.length,
    },
  };
}
