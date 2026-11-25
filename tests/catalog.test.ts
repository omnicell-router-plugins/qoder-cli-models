import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ModelServicePluginHost } from '../../../backend/src/plugins/types.js';
import { dedupeModelInfos, modelInfoToDef, pullBridgeModels, type BridgeModelInfo } from '../catalog.js';
import { BridgeAuthError } from '../errors.js';

const flash: BridgeModelInfo = {
  value: 'qmodel/flash',
  displayName: 'Flash',
  isReasoning: true,
  supportsDisabled: false,
  efforts: ['high', 'low'],
  defaultEffort: 'low',
  isVl: false,
  priceFactor: 0.1,
  maxInputTokens: 128000,
  maxOutputTokens: 8192,
  scene: 'chat',
};

describe('modelInfoToDef', () => {
  it('publishes the effort table without none when thinking cannot be disabled', () => {
    const def = modelInfoToDef(flash);
    assert.equal(def.reasoning, true);
    assert.equal(def.reasoningDisableable, false);
    assert.deepEqual(def.reasoningOptions, [{ type: 'effort', values: ['low', 'high'] }]);
    assert.equal(def.defaultEffort, 'low');
    assert.equal(def.attachment, undefined);
    assert.equal(def.modalities, undefined);
    assert.equal(def.cost, undefined);
    assert.equal(def.tool_call, undefined);
    assert.deepEqual(def.vendor, { price_factor: 0.1, scene: 'chat' });
    assert.deepEqual(def.limit, { input: 128000, output: 8192 });
  });

  it('sets attachment only when the vendor says the model can see images', () => {
    const def = modelInfoToDef({ ...flash, isVl: true, isReasoning: false, efforts: undefined, supportsDisabled: undefined });
    assert.equal(def.attachment, true);
    assert.deepEqual(def.modalities, { input: ['text', 'image'] });
    assert.equal(def.reasoning, undefined);
  });

  it('keeps a disabled row out of the routing pool', () => {
    const def = modelInfoToDef({ ...flash, isEnabled: false });
    assert.equal(def.disabled, true);
  });
});

describe('dedupeModelInfos', () => {
  it('keeps one row per id and prefers the default', () => {
    const rows = dedupeModelInfos([
      { ...flash, scene: 'assistant' },
      { ...flash, scene: 'chat', isDefault: true, displayName: 'Flash default' },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.displayName, 'Flash default');
  });
});

describe('pullBridgeModels', () => {
  it('writes new defs and skips ones the provider already has', async () => {
    const host = fakeHost({ 'qmodel/flash': {} });
    const result = await pullBridgeModels(
      host,
      async () => [flash, { ...flash, value: 'qmodel/pro', displayName: 'Pro', isReasoning: false, efforts: undefined }],
      'qoder-cli',
      {},
    );
    assert.equal(result.httpStatus, 200);
    assert.equal(result.body.pulled, 1);
    assert.equal(result.body.skipped, 1);
    assert.deepEqual(host.written, ['qoder-cli:qmodel/pro']);
  });

  it('reports a missing login without writing', async () => {
    const host = fakeHost({});
    const result = await pullBridgeModels(host, async () => { throw new BridgeAuthError(); }, 'qoder-cli', {});
    assert.equal(result.httpStatus, 401);
    assert.equal(result.body.authHint, true);
    assert.deepEqual(host.written, []);
  });
});

function fakeHost(existing: Record<string, unknown>): ModelServicePluginHost & { written: string[] } {
  const written: string[] = [];
  return {
    written,
    pull: {
      getProviderNode: () => ({ options: {} }),
      getModelDefs: () => existing,
      upsertModel: (_id: string, modelId: string) => {
        written.push(`qoder-cli:${modelId}`);
        return { success: true };
      },
      matchesGlob: (pattern: string, id: string) => id.includes(pattern),
      expandEnvTemplate: (value: string | undefined) => value,
      resolveCredentialKey: () => undefined,
      catalogToDef: (row: Record<string, unknown>) => {
        const { id: _id, ...rest } = row;
        return rest;
      },
      enrichFromCatalog: async (models: unknown[]) => models,
    },
  } as unknown as ModelServicePluginHost & { written: string[] };
}
