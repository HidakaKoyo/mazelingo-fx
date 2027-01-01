/**
 * TranslateBatch orchestration, extracted from the background service worker.
 *
 * Pulls config + cache + LLM as injected deps so the whole flow (cache check →
 * LLM call → reconcile → retry → resplit → cache store) can be tested with a
 * fake storage backend and a mocked LLM, no chrome.* mocks needed.
 */
import { namesFor, translateUncached } from "./translate-core";
import type { ReadonlyConfig, ReadonlyTranslationBlock, TranslateDeps } from "./translate-core";
import type { IndexedBlock, TranslatePayload, TranslationBlock } from "./messages";
import { CUSTOM_MODEL_PREFIX } from "./local-endpoint";
import { translatePlamoUncached } from "./plamo-translation";
import {
  localModelCacheContext,
  modelChainCacheContext,
  plamoCacheContext,
} from "./translation-cache-key";
import type { TranslationCacheContext } from "./translation-cache-key";

interface CachedResolution {
  blocks: (TranslationBlock | null)[];
  uncachedIndices: number[];
  uncachedBlocks: IndexedBlock[];
}
type ReadonlyPayload = Readonly<
  Omit<TranslatePayload, "htmlBlocks"> & { htmlBlocks: readonly string[] }
>;

async function resolveCachedBlocks(
  source: ReadonlyArray<Readonly<{ html: string; index: number }>>,
  from: string,
  to: string,
  cacheContext: Readonly<TranslationCacheContext>,
  deps: Readonly<TranslateDeps>,
): Promise<CachedResolution> {
  const blocks: (TranslationBlock | null)[] = Array.from({ length: source.length }, () => null);
  const uncachedIndices: number[] = [];
  const uncachedBlocks: IndexedBlock[] = [];
  const lookups = source.map((item) => deps.cache.lookup(item.html, from, to, cacheContext));
  const entries = await Promise.all(lookups);
  let i = 0;
  for (const item of source) {
    const entry = entries[i] ?? null;
    if (entry) {
      blocks[item.index] = entry.block;
    } else {
      uncachedIndices.push(item.index);
      uncachedBlocks.push({ html: item.html, i: item.index });
    }
    i += 1;
  }
  return { blocks, uncachedIndices, uncachedBlocks };
}

async function storeFresh(
  htmlBlocks: readonly string[],
  uncachedIndices: readonly number[],
  fresh: ReadonlyArray<ReadonlyTranslationBlock | null>,
  from: string,
  to: string,
  cacheContext: Readonly<TranslationCacheContext>,
  deps: Readonly<TranslateDeps>,
): Promise<void> {
  const stores: Promise<void>[] = [];
  for (let i = 0; i < uncachedIndices.length; i++) {
    const idx = uncachedIndices[i];
    const html = idx === undefined ? undefined : htmlBlocks[idx];
    const block = fresh[i] ?? null;
    if (block !== null && block.sentences.length > 0 && html !== undefined) {
      stores.push(
        deps.cache.store(html, from, to, cacheContext, { sentences: [...block.sentences] }),
      );
    }
  }
  await Promise.all(stores);
}

function buildFinalBlocks(
  cached: ReadonlyArray<ReadonlyTranslationBlock | null>,
  uncachedIndices: readonly number[],
  fresh: ReadonlyArray<ReadonlyTranslationBlock | null>,
): (TranslationBlock | null)[] {
  const merged: (TranslationBlock | null)[] = cached.map((block) =>
    block === null ? null : { sentences: [...block.sentences] },
  );
  for (let i = 0; i < uncachedIndices.length; i++) {
    const idx = uncachedIndices[i];
    const next = fresh[i];
    if (idx !== undefined && next !== null && next !== undefined) {
      merged[idx] = { sentences: [...next.sentences] };
    }
  }
  return merged;
}

interface PendingBatch {
  payload: ReadonlyPayload;
  deps: Readonly<TranslateDeps>;
  config: ReadonlyConfig;
  result: Promise<{ blocks: (TranslationBlock | null)[] }>;
}

// Only retain active work. Compare provider settings in memory without
// serializing credentials into a cache key or persisting the request.
const pending = new Set<PendingBatch>();

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, i) => item === right[i]);
}

function sameProvider(left: ReadonlyConfig, right: ReadonlyConfig): boolean {
  return (
    left.translationMode === right.translationMode &&
    left.localModelId === right.localModelId &&
    left.localEndpoint.baseUrl === right.localEndpoint.baseUrl &&
    left.localEndpoint.apiKey === right.localEndpoint.apiKey &&
    sameList(left.models, right.models) &&
    Object.keys(left.apiKeys).length === Object.keys(right.apiKeys).length &&
    Object.entries(left.apiKeys).every(([name, value]) => right.apiKeys[name] === value)
  );
}

export async function translateBatch(
  payload: ReadonlyPayload,
  deps: Readonly<TranslateDeps>,
): Promise<{
  blocks: (TranslationBlock | null)[];
  error?: string;
}> {
  const config = await deps.getConfig();
  if (payload.htmlBlocks.length === 0) {
    return { blocks: [] };
  }
  const active = [...pending].find(
    (batch) =>
      batch.deps.cache === deps.cache &&
      batch.deps.llm === deps.llm &&
      batch.payload.from === payload.from &&
      batch.payload.to === payload.to &&
      sameList(batch.payload.htmlBlocks, payload.htmlBlocks) &&
      sameProvider(batch.config, config),
  );
  if (active) return structuredClone(await active.result);
  const batch = { config, deps, payload, result: runBatch(payload, deps, config) };
  pending.add(batch);
  try {
    return await batch.result;
  } finally {
    pending.delete(batch);
  }
}

async function runBatch(
  payload: ReadonlyPayload,
  deps: Readonly<TranslateDeps>,
  config: ReadonlyConfig,
): Promise<{ blocks: (TranslationBlock | null)[] }> {
  const { htmlBlocks, from, to } = payload;
  const cacheContext =
    config.translationMode === "plamo"
      ? plamoCacheContext(config.localModelId, config.localEndpoint.baseUrl)
      : config.translationMode === "local-model"
        ? localModelCacheContext(config.localModelId, config.localEndpoint.baseUrl)
        : modelChainCacheContext(config.models);
  const resolution = await resolveCachedBlocks(
    htmlBlocks.map((html, index) => ({ html, index })),
    from,
    to,
    cacheContext,
    deps,
  );
  if (resolution.uncachedBlocks.length === 0) {
    return { blocks: resolution.blocks };
  }
  const translationConfig =
    config.translationMode === "local-model"
      ? { ...config, models: [`${CUSTOM_MODEL_PREFIX}${config.localModelId}`] }
      : config;
  const fresh =
    config.translationMode === "plamo"
      ? await translatePlamoUncached(resolution.uncachedBlocks, from, to, config)
      : await translateModelChain(resolution.uncachedBlocks, from, to, deps, translationConfig);
  await storeFresh(htmlBlocks, resolution.uncachedIndices, fresh, from, to, cacheContext, deps);
  return { blocks: buildFinalBlocks(resolution.blocks, resolution.uncachedIndices, fresh) };
}

function translateModelChain(
  blocks: readonly Readonly<IndexedBlock>[],
  from: "en" | "ja",
  to: "en" | "ja",
  deps: Readonly<TranslateDeps>,
  config: Parameters<typeof translateUncached>[4],
): Promise<readonly (ReadonlyTranslationBlock | null)[]> {
  const { fromName, toName } = namesFor(from, to);
  return translateUncached(blocks, fromName, toName, deps, config);
}
