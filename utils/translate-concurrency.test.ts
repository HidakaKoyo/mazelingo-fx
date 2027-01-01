import type { DeepReadonly } from "./cache";
import { expect, it, vi } from "vitest";
import { mergeConfig, type Config } from "./config";
import { translateBatch } from "./translate";
import type { TranslateDeps } from "./translate-core";

function setup(): TranslateDeps {
  return {
    cache: {
      clear: vi.fn(),
      flushSave: vi.fn(),
      getCacheStats: vi.fn(),
      lookup: vi.fn().mockResolvedValue(null),
      store: vi.fn(),
    },
    getConfig: () => Promise.resolve(mergeConfig({})),
    llm: vi.fn().mockResolvedValue({
      blocks: [{ i: 0, sentences: [{ source: "<p>Hello</p>", translation: "<p>こんにちは</p>" }] }],
    }),
  };
}

const payload = { from: "en", htmlBlocks: ["<p>Hello</p>"], to: "ja" } as const;

it("shares overlapping identical requests but returns independent results", async () => {
  const deps = setup();
  const other = { ...deps };
  const [first, second] = await Promise.all([
    translateBatch(payload, deps),
    translateBatch(structuredClone(payload), other),
  ]);
  expect(deps.llm).toHaveBeenCalledTimes(1);
  expect(second).toEqual(first);
  await translateBatch(payload, deps);
  expect(deps.llm).toHaveBeenCalledTimes(2);
  expect(second.blocks[0]?.sentences).not.toBe(first.blocks[0]?.sentences);
});

it("does not combine different inputs, language pairs, caches or provider settings", async () => {
  const deps = setup();
  const other = setup();
  const changed = (values: DeepReadonly<Partial<Config>>): TranslateDeps => ({
    ...deps,
    getConfig: () => Promise.resolve(mergeConfig(values)),
  });
  await Promise.all([
    translateBatch(payload, deps),
    translateBatch({ ...payload, htmlBlocks: ["<p>Other</p>"] }, deps),
    translateBatch({ ...payload, from: "ja", to: "en" }, deps),
    translateBatch(payload, { ...deps, cache: other.cache }),
    translateBatch(payload, changed({ models: ["other"] })),
    translateBatch(payload, changed({ apiKeys: { gpt: "other" } })),
    translateBatch(
      payload,
      changed({ localEndpoint: { apiKey: "", baseUrl: "http://localhost:3200" } }),
    ),
  ]);
  expect(deps.llm).toHaveBeenCalledTimes(7);
});

it("releases a failed request so the next call can retry", async () => {
  const deps = setup();
  vi.spyOn(deps.cache, "store").mockRejectedValueOnce(new Error("busy"));
  const results = await Promise.allSettled([
    translateBatch(payload, deps),
    translateBatch(payload, deps),
  ]);
  expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(deps.llm).toHaveBeenCalledTimes(1);
  const next = await translateBatch(payload, deps);
  expect(next.blocks[0]?.sentences).toHaveLength(1);
  expect(deps.llm).toHaveBeenCalledTimes(2);
});
