import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  findNativeModelForChannel,
  hydrateModelEfforts,
  lookupOpenRouterMetadata,
  migrateLegacyModelEfforts,
  modelMetadataCacheKey,
  queryModelMetadata,
  queryProviderModelMetadata,
  readCachedModelEffortsSync,
  readCachedModelMetadata,
  recordModelEfforts,
  subscribeModelEfforts,
  writeCachedModelMetadata,
} from "./model-metadata";
import type { PluginContext } from "./ccgui-plugin";

const { fetchEntries } = vi.hoisted(() => ({ fetchEntries: vi.fn() }));
vi.mock("./api", () => ({ fetchProviderModelEntries: fetchEntries }));

const catalog = [
  {
    id: "openai/shared-model",
    context_length: 200_000,
    top_provider: { max_completion_tokens: 8_192 },
  },
  {
    id: "relay-provider/shared-model",
    context_length: 1_000_000,
    top_provider: { max_completion_tokens: 32_768 },
  },
];

interface TestContext {
  bridge: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
  storage: {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: unknown) => Promise<void>;
  };
}

type BridgeHandler = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

function createContext(handler?: BridgeHandler): PluginContext & TestContext {
  const values = new Map<string, unknown>();
  return {
    bridge: {
      invoke: vi.fn(handler ?? (async (_command: string, args?: Record<string, unknown>) => {
        const url = String(args?.url ?? "");
        if (url.startsWith("https://openrouter.ai/api/v1/models")) {
          return { status: 200, body: JSON.stringify({ data: catalog }) };
        }
        return { status: 404, body: "Not Found" };
      })),
    },
    storage: {
      get: vi.fn(async (key: string) => values.get(key) ?? null),
      set: vi.fn(async (key: string, value: unknown) => {
        values.set(key, value);
      }),
    },
  } as unknown as PluginContext & TestContext;
}

describe("model-metadata", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("uses provider and model id as the result cache key", () => {
    expect(modelMetadataCacheKey("provider-a", "Model/Name")).toBe(
      "model-metadata:provider-a:model/name",
    );
    expect(modelMetadataCacheKey("provider-b", "Model/Name")).not.toBe(
      modelMetadataCacheKey("provider-a", "Model/name"),
    );
  });

  it("prefers the exact vendor when the same model id exists under multiple vendors", () => {
    expect(lookupOpenRouterMetadata(catalog, {
      providerId: "relay-provider",
      modelId: "shared-model",
    })).toEqual({ contextWindow: 1_000_000, maxTokens: 32_768 });
  });

  it("uses a known context window to disambiguate colliding vendor models", () => {
    expect(lookupOpenRouterMetadata(catalog, {
      providerId: "plugin_model-switcher_custom_1",
      modelId: "shared-model",
      knownContextWindow: 200_000,
    })).toEqual({ contextWindow: 200_000, maxTokens: 8_192 });
  });

  it("strips gateway routing prefixes when matching model ids", () => {
    const entries = [
      { id: "moonshotai/kimi-k3.1-pro", context_length: 1_048_576, top_provider: { max_completion_tokens: 943_718 } },
    ];
    expect(lookupOpenRouterMetadata(entries, {
      providerId: "cdn-sta1n",
      modelId: "[Cloud]Kimi-K3.1-Pro",
    })).toEqual({ contextWindow: 1_048_576, maxTokens: 943_718 });
  });

  it("does not guess when colliding models provide different windows", () => {
    expect(lookupOpenRouterMetadata(catalog, {
      providerId: "plugin_model-switcher_custom_1",
      modelId: "shared-model",
    })).toBeNull();
  });

  it("reads reasoning effort levels from OpenRouter reasoning.supported_efforts", () => {
    const entries = [
      {
        id: "openai/reasoning-model",
        context_length: 200_000,
        top_provider: { max_completion_tokens: 8_192 },
        reasoning: { supported_efforts: ["max", "high", "low", "none", "minimal"] },
      },
    ];
    expect(lookupOpenRouterMetadata(entries, {
      providerId: "openai",
      modelId: "reasoning-model",
    })).toEqual({
      contextWindow: 200_000,
      maxTokens: 8_192,
      efforts: ["low", "high", "max"],
    });
  });

  it("hits modelinfo-data directly without falling back to zy-models or OpenRouter when complete", async () => {
    const ctx = createContext(async (_command, args) => {
      const url = String(args?.url ?? "");
      if (url === "https://cdn.jsdmirror.com/gh/Owlbay/modelinfo-data@main/models/claude-opus-4.6.json") {
        return { status: 404, body: "Not Found" };
      }
      if (url === "https://cdn.jsdmirror.com/gh/Owlbay/modelinfo-data@main/models/claude-opus-4-6.json") {
        return {
          status: 200,
          body: JSON.stringify({
            id: "claude-opus-4-6",
            limits: { context: 1_000_000, output: 128_000 },
            reasoning: { supported: true, efforts: ["max", "high", "medium", "low"] },
          }),
        };
      }
      throw new Error(`unexpected url: ${url}`);
    });

    await expect(queryModelMetadata(ctx, {
      providerId: "anthropic",
      modelId: "claude-opus-4.6",
    })).resolves.toEqual({
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      efforts: ["low", "medium", "high", "max"],
    });
    expect(ctx.storage.set).toHaveBeenCalledWith(
      "model-metadata:anthropic:claude-opus-4.6",
      expect.objectContaining({ source: "modelinfo-data" }),
    );
    expect(ctx.bridge.invoke).toHaveBeenCalledTimes(2);
  });

  it("fills missing efforts from zy-models cn.json and skips OpenRouter once complete", async () => {
    const urls: string[] = [];
    const ctx = createContext(async (_command, args) => {
      const url = String(args?.url ?? "");
      urls.push(url);
      if (url === "https://cdn.jsdmirror.com/gh/Owlbay/modelinfo-data@main/models/deepseek-v4-flash.json") {
        return {
          status: 200,
          body: JSON.stringify({
            id: "deepseek-v4-flash",
            limits: { context: 1_048_576, output: 393_216 },
            reasoning: { supported: true, efforts: [] },
          }),
        };
      }
      if (url === "https://cdn.jsdmirror.com/gh/ziyou979/zy-models@dist/cn.json") {
        return {
          status: 200,
          body: JSON.stringify({
            deepseek: {
              models: {
                "deepseek-flash": {
                  id: "deepseek-flash",
                  aliases: ["deepseek-v4-flash"],
                  limit: { context: 1_048_576, output: 393_216 },
                  reasoning_options: [
                    { type: "toggle" },
                    { type: "effort", values: ["low", "high", "max"] },
                  ],
                },
              },
            },
          }),
        };
      }
      throw new Error(`unexpected url: ${url}`);
    });

    await expect(queryModelMetadata(ctx, {
      providerId: "deepseek",
      modelId: "deepseek-v4-flash",
      force: true,
    })).resolves.toEqual({
      contextWindow: 1_048_576,
      maxTokens: 393_216,
      efforts: ["low", "high", "max"],
    });
    expect(urls).toEqual([
      "https://cdn.jsdmirror.com/gh/Owlbay/modelinfo-data@main/models/deepseek-v4-flash.json",
      "https://cdn.jsdmirror.com/gh/ziyou979/zy-models@dist/cn.json",
    ]);
    expect(ctx.storage.set).toHaveBeenCalledWith(
      "model-metadata:deepseek:deepseek-v4-flash",
      expect.objectContaining({ source: "modelinfo-data+zy-models-cn" }),
    );
  });

  it("reuses fresh zy-models cn.json cache on force query when efforts are already present", async () => {
    const urls: string[] = [];
    const ctx = createContext(async (_command, args) => {
      const url = String(args?.url ?? "");
      urls.push(url);
      return { status: 404, body: "Not Found" };
    });

    await expect(queryModelMetadata(ctx, {
      providerId: "deepseek",
      modelId: "deepseek-v4-flash",
      force: true,
    })).resolves.toEqual({
      contextWindow: 1_048_576,
      maxTokens: 393_216,
      efforts: ["low", "high", "max"],
    });
    expect(urls).toEqual([
      "https://cdn.jsdmirror.com/gh/Owlbay/modelinfo-data@main/models/deepseek-v4-flash.json",
    ]);
  });

  it("falls back to OpenRouter search endpoint and retries dotted Claude id without fetching full catalog", async () => {
    const urls: string[] = [];
    const ctx = createContext(async (_command, args) => {
      const url = String(args?.url ?? "");
      urls.push(url);
      if (url === "https://openrouter.ai/api/v1/models?q=claude-opus-4-6&limit=20") {
        return { status: 200, body: JSON.stringify({ data: [] }) };
      }
      if (url === "https://openrouter.ai/api/v1/models?q=claude-opus-4.6&limit=20") {
        return {
          status: 200,
          body: JSON.stringify({
            data: [{
              id: "anthropic/claude-opus-4.6",
              context_length: 1_000_000,
              top_provider: { max_completion_tokens: 128_000 },
              reasoning: { supported_efforts: ["max", "high", "medium", "low", "none"] },
            }],
          }),
        };
      }
      return { status: 404, body: "Not Found" };
    });

    await expect(queryModelMetadata(ctx, {
      providerId: "anthropic",
      modelId: "claude-opus-4-6",
      force: true,
    })).resolves.toEqual({
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      efforts: ["low", "medium", "high", "max"],
    });
    expect(urls).toEqual([
      "https://cdn.jsdmirror.com/gh/Owlbay/modelinfo-data@main/models/claude-opus-4-6.json",
      "https://cdn.jsdmirror.com/gh/ziyou979/zy-models@dist/cn.json",
      "https://openrouter.ai/api/v1/models?q=claude-opus-4-6&limit=20",
      "https://openrouter.ai/api/v1/models?q=claude-opus-4.6&limit=20",
    ]);
    expect(ctx.storage.set).toHaveBeenCalledWith(
      "model-metadata:anthropic:claude-opus-4-6",
      expect.objectContaining({ source: "openrouter" }),
    );
  });

  it("caches metadata per provider and model without fetching a second time", async () => {
    const ctx = createContext();

    await expect(queryModelMetadata(ctx, {
      providerId: "plugin_model-switcher_custom_1",
      modelId: "shared-model",
      baseUrl: "https://api.openai.com/v1",
    })).resolves.toEqual({ contextWindow: 200_000, maxTokens: 8_192 });
    await expect(queryModelMetadata(ctx, {
      providerId: "plugin_model-switcher_custom_2",
      modelId: "shared-model",
      baseUrl: "https://api.openai.com/v1",
    })).resolves.toEqual({ contextWindow: 200_000, maxTokens: 8_192 });

    expect(ctx.storage.set).toHaveBeenCalledWith(
      "model-metadata:plugin_model-switcher_custom_1:shared-model",
      expect.objectContaining({ contextWindow: 200_000, maxTokens: 8_192, source: "openrouter" }),
    );
    expect(ctx.storage.set).toHaveBeenCalledWith(
      "model-metadata:plugin_model-switcher_custom_2:shared-model",
      expect.objectContaining({ contextWindow: 200_000, maxTokens: 8_192 }),
    );
  });

  it("caches reasoning effort levels with the metadata", async () => {
    const ctx = createContext(async (_command, args) => {
      const url = String(args?.url ?? "");
      if (url.startsWith("https://openrouter.ai/api/v1/models?q=shared-model&limit=20")) {
        return {
          status: 200,
          body: JSON.stringify({
            data: [{
              id: "openai/shared-model",
              context_length: 200_000,
              top_provider: { max_completion_tokens: 8_192 },
              reasoning: { supported_efforts: ["max", "medium", "low"] },
            }],
          }),
        };
      }
      return { status: 404, body: "Not Found" };
    });

    await expect(queryModelMetadata(ctx, {
      providerId: "plugin_model-switcher_custom_1",
      modelId: "shared-model",
      force: true,
    })).resolves.toEqual({
      contextWindow: 200_000,
      maxTokens: 8_192,
      efforts: ["low", "medium", "max"],
    });
    const callsAfterFirst = vi.mocked(ctx.bridge.invoke).mock.calls.length;
    await expect(queryModelMetadata(ctx, {
      providerId: "plugin_model-switcher_custom_1",
      modelId: "shared-model",
    })).resolves.toEqual({
      contextWindow: 200_000,
      maxTokens: 8_192,
      efforts: ["low", "medium", "max"],
    });
    expect(ctx.bridge.invoke).toHaveBeenCalledTimes(callsAfterFirst);
  });

  it("exposes reasoning efforts synchronously without waiting for storage persistence", async () => {
    const ctx = createContext();
    vi.mocked(ctx.storage.set).mockReturnValueOnce(new Promise<void>(() => {}));
    void writeCachedModelMetadata(ctx, "provider-sync", "sync-model", {
      efforts: ["low", "max"],
    });
    expect(readCachedModelEffortsSync("provider-sync", "sync-model")).toEqual(["low", "max"]);
  });

  it("skips duplicate alias request when modelinfo-data fails with a network error", async () => {
    const urls: string[] = [];
    const ctx = createContext(async (_command, args) => {
      const url = String(args?.url ?? "");
      urls.push(url);
      if (url.includes("modelinfo-data")) throw new Error("network unreachable");
      if (url.includes("openrouter.ai/api/v1/models")) {
        return {
          status: 200,
          body: JSON.stringify({
            data: [{
              id: "anthropic/claude-opus-4.6",
              context_length: 1_000_000,
              top_provider: { max_completion_tokens: 128_000 },
              reasoning: { supported_efforts: ["low", "high", "max"] },
            }],
          }),
        };
      }
      return { status: 404, body: "Not Found" };
    });

    await expect(queryModelMetadata(ctx, {
      providerId: "anthropic",
      modelId: "claude-opus-4.6",
      force: true,
    })).resolves.toEqual({
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      efforts: ["low", "high", "max"],
    });
    expect(urls).toEqual([
      "https://cdn.jsdmirror.com/gh/Owlbay/modelinfo-data@main/models/claude-opus-4.6.json",
      "https://openrouter.ai/api/v1/models?q=claude-opus-4.6&limit=20",
    ]);
  });

  it("hydrates permanent model-efforts and migrates legacy model-metadata entries without 24h expiry", async () => {
    const ctx = createContext();
    const expiredAt = Date.now() - 48 * 60 * 60 * 1000;
    await ctx.storage.set("model-efforts", {
      "model-metadata:provider-hydrated:model-h": ["low", "medium", "high"],
    });
    await ctx.storage.set("model-metadata:provider-legacy:model-l", {
      contextWindow: 1_048_576,
      maxTokens: 943_718,
      efforts: ["low", "high", "max"],
      fetchedAt: expiredAt,
      source: "query",
    });

    const notified = vi.fn();
    const unsubscribe = subscribeModelEfforts(notified);
    await hydrateModelEfforts(ctx);
    expect(readCachedModelEffortsSync("provider-hydrated", "model-h")).toEqual(["low", "medium", "high"]);

    await migrateLegacyModelEfforts(ctx, [
      { providerId: "provider-legacy", modelId: "model-l" },
    ]);
    expect(readCachedModelEffortsSync("provider-legacy", "model-l")).toEqual(["low", "high", "max"]);
    expect(notified).toHaveBeenCalled();

    await recordModelEfforts(ctx, "provider-live", "model-live", ["high", "xhigh"]);
    expect(readCachedModelEffortsSync("provider-live", "model-live")).toEqual(["high", "xhigh"]);
    expect(await ctx.storage.get("model-efforts")).toEqual({
      "model-metadata:provider-hydrated:model-h": ["low", "medium", "high"],
      "model-metadata:provider-legacy:model-l": ["low", "high", "max"],
      "model-metadata:provider-live:model-live": ["high", "xhigh"],
    });
    unsubscribe();
  });

  it("does not let stale legacy model-metadata overwrite hydrated efforts in memory", async () => {
    const ctx = createContext();
    await ctx.storage.set("model-efforts", {
      "model-metadata:provider-race:model-r": ["low", "high"],
    });
    await ctx.storage.set("model-metadata:provider-race:model-r", {
      contextWindow: 1_048_576,
      efforts: ["low", "medium", "high", "max"],
      fetchedAt: Date.now() - 48 * 60 * 60 * 1000,
      source: "query",
    });

    await hydrateModelEfforts(ctx);
    await expect(readCachedModelMetadata(ctx, "provider-race", "model-r")).resolves.toBeNull();
    expect(readCachedModelEffortsSync("provider-race", "model-r")).toEqual(["low", "high"]);
    expect(await ctx.storage.get("model-efforts")).toEqual({
      "model-metadata:provider-race:model-r": ["low", "high"],
    });
  });

  it("scopes native model lookup to the active provider so same-named models across channels never collide", () => {
    const catalogModels = [
      { id: "plugin_model-switcher_old/gemini-4-neon", provider: "plugin_model-switcher_old", contextWindow: 200_000 },
      { id: "plugin_model-switcher_sta1n/gemini-4-neon", provider: "plugin_model-switcher_sta1n", contextWindow: 1_048_576 },
      { id: "gpt-5.1", contextWindow: 400_000 },
    ];

    expect(findNativeModelForChannel(catalogModels, "gemini-4-neon", "plugin_model-switcher_sta1n"))
      .toEqual(catalogModels[1]);
    expect(findNativeModelForChannel(catalogModels, "gemini-4-neon", "plugin_model-switcher_other"))
      .toBeUndefined();
    expect(findNativeModelForChannel(catalogModels, "gpt-5.1", "openai"))
      .toEqual(catalogModels[2]);
    expect(findNativeModelForChannel(catalogModels, "gemini-4-neon", "__native__"))
      .toEqual(catalogModels[0]);
  });
});

describe("queryProviderModelMetadata", () => {
  beforeEach(() => {
    fetchEntries.mockReset();
  });

  it("reads context/output limits from the provider model entry", async () => {
    fetchEntries.mockResolvedValue([
      { id: "other-model", context_window: 64_000 },
      { id: "provider-a/model-a", context_window: 128_000, max_tokens: 8_192 },
    ]);

    await expect(queryProviderModelMetadata({} as PluginContext, {
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      modelId: "model-a",
    })).resolves.toEqual({ contextWindow: 128_000, maxTokens: 8_192 });
    expect(fetchEntries).toHaveBeenCalledWith(expect.anything(), "https://api.example.com/v1", "sk-test");
  });

  it("supports nested limit objects and returns null when nothing matches", async () => {
    fetchEntries.mockResolvedValueOnce([
      { id: "model-a", limit: { context: 200_000, output: 16_384 } },
    ]);
    await expect(queryProviderModelMetadata({} as PluginContext, {
      baseUrl: "https://api.example.com/v1",
      modelId: "model-a",
    })).resolves.toEqual({ contextWindow: 200_000, maxTokens: 16_384 });

    fetchEntries.mockResolvedValueOnce([{ id: "model-a" }, { id: "model-b", context_window: 64_000 }]);
    await expect(queryProviderModelMetadata({} as PluginContext, {
      baseUrl: "https://api.example.com/v1",
      modelId: "model-a",
    })).resolves.toBeNull();
  });

  it("reads reasoning effort levels from the provider model entry", async () => {
    fetchEntries.mockResolvedValue([
      {
        id: "provider-a/model-a",
        context_window: 128_000,
        max_tokens: 8_192,
        reasoning: { supported_efforts: ["high", "low", "none"] },
      },
    ]);

    await expect(queryProviderModelMetadata({} as PluginContext, {
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      modelId: "model-a",
    })).resolves.toEqual({
      contextWindow: 128_000,
      maxTokens: 8_192,
      efforts: ["low", "high"],
    });
  });

  it("returns efforts even when the provider entry has no window fields", async () => {
    fetchEntries.mockResolvedValue([
      { id: "model-a", supported_efforts: ["xhigh", "low"] },
    ]);

    await expect(queryProviderModelMetadata({} as PluginContext, {
      baseUrl: "https://api.example.com/v1",
      modelId: "model-a",
    })).resolves.toEqual({ efforts: ["low", "xhigh"] });
  });

  it("returns null without a baseUrl or when the request fails", async () => {
    await expect(queryProviderModelMetadata({} as PluginContext, { modelId: "model-a" })).resolves.toBeNull();
    expect(fetchEntries).not.toHaveBeenCalled();

    fetchEntries.mockRejectedValue(new Error("network down"));
    await expect(queryProviderModelMetadata({} as PluginContext, {
      baseUrl: "https://api.example.com/v1",
      modelId: "model-a",
    })).resolves.toBeNull();
  });
});
