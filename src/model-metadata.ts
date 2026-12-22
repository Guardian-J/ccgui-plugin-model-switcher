import type { PluginContext } from "./ccgui-plugin";
import { fetchProviderModelEntries } from "./api";
import { enqueueSerial } from "./host-transport";
import { normalizeEffortLevels, type EffortLevel } from "./types";

export interface ModelMetadata {
  contextWindow?: number;
  maxTokens?: number;
  /** 模型支持的推理强度档位；缺失时界面回退默认 low~ultra。 */
  efforts?: EffortLevel[];
}

export interface ModelMetadataQuery {
  providerId: string;
  modelId: string;
  baseUrl?: string;
  knownContextWindow?: number;
  force?: boolean;
}

interface OpenRouterEntry {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  max_completion_tokens?: unknown;
  top_provider?: {
    context_length?: unknown;
    max_completion_tokens?: unknown;
  };
  reasoning?: unknown;
  supported_efforts?: unknown;
  reasoning_efforts?: unknown;
  efforts?: unknown;
}

interface OpenRouterCatalog {
  data?: OpenRouterEntry[];
}

interface CachedModelMetadata extends ModelMetadata {
  fetchedAt: number;
  source?: string;
}

interface OpenRouterMatch extends ModelMetadata {
  vendor: string;
  modelId: string;
  score: number;
}

const MODELINFO_DATA_BASE_URL = "https://cdn.jsdmirror.com/gh/Owlbay/modelinfo-data@main/models";
const ZY_MODELS_CN_URL = "https://cdn.jsdmirror.com/gh/ziyou979/zy-models@dist/cn.json";
const OPENROUTER_SEARCH_URL = "https://openrouter.ai/api/v1/models";
const OPENROUTER_SEARCH_LIMIT = 20;
const MODEL_METADATA_TTL_MS = 24 * 60 * 60 * 1000;
const MODEL_EFFORTS_STORAGE_KEY = "model-efforts";
const EFFORTS_SYNC_MAP_KEY = "ccgui.model-switcher.model-efforts:v1";
const LEGACY_EFFORTS_SYNC_PREFIX = "ccgui.model-switcher.efforts-v1:";
const memoryEfforts = new Map<string, EffortLevel[]>();
const effortListeners = new Set<() => void>();
let lastRawLocalMap: string | null = null;
let hydratePromise: Promise<void> | null = null;
let zyCnCache: OpenRouterEntry[] | null = null;
let zyCnExpiresAt = 0;
let zyCnPromise: Promise<OpenRouterEntry[] | null> | null = null;

function sameEffortList(
  a: readonly EffortLevel[] | undefined,
  b: readonly EffortLevel[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function notifyEffortListeners(): void {
  for (const listener of effortListeners) {
    try {
      listener();
    } catch {
      // 忽略单个订阅方异常，保证其余界面同步刷新。
    }
  }
}

export function subscribeModelEfforts(listener: () => void): () => void {
  effortListeners.add(listener);
  return () => {
    effortListeners.delete(listener);
  };
}

function persistLocalEffortsMap(): void {
  if (typeof localStorage === "undefined") return;
  try {
    const serialized = JSON.stringify(Object.fromEntries(memoryEfforts));
    localStorage.setItem(EFFORTS_SYNC_MAP_KEY, serialized);
    lastRawLocalMap = serialized;
  } catch {
    // 同步缓存写入失败时仍保留内存态。
  }
}

function syncFromLocalEffortsMap(): void {
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(EFFORTS_SYNC_MAP_KEY);
    if (!raw || raw === lastRawLocalMap) return;
    lastRawLocalMap = raw;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (memoryEfforts.has(key)) continue;
      const efforts = normalizeEffortLevels(value);
      if (efforts) memoryEfforts.set(key, efforts);
    }
  } catch {
    // 损坏的本地镜像不影响主流程。
  }
}

function rememberModelEfforts(
  providerId: string,
  modelId: string,
  value: unknown,
): boolean {
  const key = modelMetadataCacheKey(providerId, modelId);
  const efforts = normalizeEffortLevels(value);
  const prev = memoryEfforts.get(key);
  if (!efforts) {
    if (!prev) {
      try {
        if (typeof localStorage !== "undefined") localStorage.removeItem(LEGACY_EFFORTS_SYNC_PREFIX + key);
      } catch { /* ignore */ }
      return false;
    }
    memoryEfforts.delete(key);
    persistLocalEffortsMap();
    try {
      if (typeof localStorage !== "undefined") localStorage.removeItem(LEGACY_EFFORTS_SYNC_PREFIX + key);
    } catch { /* ignore */ }
    notifyEffortListeners();
    return true;
  }
  if (sameEffortList(prev, efforts)) return false;
  memoryEfforts.set(key, efforts);
  persistLocalEffortsMap();
  notifyEffortListeners();
  return true;
}

async function persistModelEffortsUpdates(
  ctx: PluginContext,
  updates: Record<string, EffortLevel[] | null>,
): Promise<void> {
  if (Object.keys(updates).length === 0) return;
  return enqueueSerial(`model_efforts_rmw:${ctx.pluginId ?? "default"}`, async () => {
    try {
      const existing = await ctx.storage.get<Record<string, unknown>>(MODEL_EFFORTS_STORAGE_KEY);
      const next: Record<string, EffortLevel[]> = {};
      if (existing && typeof existing === "object" && !Array.isArray(existing)) {
        for (const [k, v] of Object.entries(existing)) {
          const normalized = normalizeEffortLevels(v);
          if (normalized) next[k] = normalized;
        }
      }
      for (const [k, v] of Object.entries(updates)) {
        if (v && v.length > 0) next[k] = v;
        else delete next[k];
      }
      await ctx.storage.set(MODEL_EFFORTS_STORAGE_KEY, next);
    } catch {
      // 存储失败时内存与 localStorage 镜像仍保持有效。
    }
  });
}

/** 同步写入内存/localStorage 并立即通知订阅方，同时持久化到插件永久推理强度表（无 24h 过期）。 */
export function recordModelEfforts(
  ctx: PluginContext,
  providerId: string,
  modelId: string,
  value: unknown,
): Promise<void> {
  const key = modelMetadataCacheKey(providerId, modelId);
  const efforts = normalizeEffortLevels(value);
  const changed = rememberModelEfforts(providerId, modelId, efforts);
  if (!efforts && !changed) return Promise.resolve();
  return persistModelEffortsUpdates(ctx, { [key]: efforts ?? null });
}

/** 插件激活时一次性把持久化的全部模型推理强度预热进内存与 localStorage，避免切模型首帧闪烁默认 low~ultra。 */
export function hydrateModelEfforts(ctx: PluginContext): Promise<void> {
  syncFromLocalEffortsMap();
  const pending = ctx.storage.get<Record<string, unknown>>(MODEL_EFFORTS_STORAGE_KEY)
    .then((saved) => {
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
      let changed = false;
      for (const [key, value] of Object.entries(saved)) {
        if (memoryEfforts.has(key)) continue;
        const efforts = normalizeEffortLevels(value);
        if (!efforts) continue;
        memoryEfforts.set(key, efforts);
        changed = true;
      }
      if (changed) {
        persistLocalEffortsMap();
        notifyEffortListeners();
      }
    })
    .catch(() => {
      // 预热失败不妨碍后续按需读取。
    });
  hydratePromise = pending;
  return pending;
}

/** 把历史按单模型存放的 `model-metadata:*` 中的推理强度一次性迁移进永久表，消除老缓存切换延迟。 */
export async function migrateLegacyModelEfforts(
  ctx: PluginContext,
  entries: ReadonlyArray<{ providerId: string; modelId: string }>,
): Promise<void> {
  if (hydratePromise) await hydratePromise;
  syncFromLocalEffortsMap();
  const seen = new Set<string>();
  const pendingKeys: string[] = [];
  for (const entry of entries) {
    const providerId = entry.providerId.trim();
    const modelId = entry.modelId.trim();
    if (!providerId || !modelId) continue;
    const key = modelMetadataCacheKey(providerId, modelId);
    if (seen.has(key) || memoryEfforts.has(key)) continue;
    seen.add(key);
    pendingKeys.push(key);
    if (pendingKeys.length >= 80) break;
  }
  if (pendingKeys.length === 0) return;

  const updates: Record<string, EffortLevel[]> = {};
  await Promise.all(pendingKeys.map(async (key) => {
    try {
      const raw = await ctx.storage.get<Partial<CachedModelMetadata>>(key);
      if (!raw || typeof raw !== "object") return;
      const efforts = normalizeEffortLevels(raw.efforts);
      if (!efforts) return;
      if (!memoryEfforts.has(key)) {
        memoryEfforts.set(key, efforts);
      }
      updates[key] = efforts;
    } catch {
      // 忽略单条历史缓存读取异常。
    }
  }));

  if (Object.keys(updates).length === 0) return;
  persistLocalEffortsMap();
  notifyEffortListeners();
  await persistModelEffortsUpdates(ctx, updates);
}

/** 同步读取已持久化的模型推理强度档位，供模型切换首帧立即覆盖默认 low~ultra。 */
export function readCachedModelEffortsSync(
  providerId: string,
  modelId: string,
): readonly EffortLevel[] | undefined {
  const key = modelMetadataCacheKey(providerId, modelId);
  const memory = memoryEfforts.get(key);
  if (memory) return memory;
  syncFromLocalEffortsMap();
  const afterMap = memoryEfforts.get(key);
  if (afterMap) return afterMap;
  if (typeof localStorage === "undefined") return undefined;
  try {
    const raw = localStorage.getItem(LEGACY_EFFORTS_SYNC_PREFIX + key);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { efforts?: unknown };
    const efforts = normalizeEffortLevels(parsed.efforts);
    if (!efforts) {
      localStorage.removeItem(LEGACY_EFFORTS_SYNC_PREFIX + key);
      return undefined;
    }
    memoryEfforts.set(key, efforts);
    persistLocalEffortsMap();
    localStorage.removeItem(LEGACY_EFFORTS_SYNC_PREFIX + key);
    return efforts;
  } catch {
    return undefined;
  }
}

/**
 * 在原生模型目录里查找当前模型条目：
 * - 当前渠道已有明确 providerId（非空且非 `__native__`）时，只匹配该渠道自己的条目或无 provider 的裸条目，
 *   绝不跨渠道匹配到其他渠道的同名模型（避免 OMP 多渠道同名模型张冠李戴劫持缓存键）。
 * - 原生渠道（`__native__` 或未指定 providerId）才允许按裸模型名/后缀匹配并解析 `native.provider`。
 */
export function findNativeModelForChannel<T extends { id: string; provider?: string }>(
  models: readonly T[],
  modelId: string,
  providerId?: string,
): T | undefined {
  const selected = normalizeMetadataModelId(modelId);
  if (!selected || models.length === 0) return undefined;
  const scopedProvider = providerId && providerId !== "__native__"
    ? providerId.trim().toLowerCase()
    : "";
  if (scopedProvider) {
    const qualifiedTarget = `${scopedProvider}/${selected}`;
    const exactScoped = models.find((model) => {
      const normalizedId = normalizeMetadataModelId(model.id);
      if (normalizedId === qualifiedTarget) return true;
      const modelProvider = model.provider?.trim().toLowerCase() ?? "";
      if (modelProvider !== scopedProvider) return false;
      return normalizedId === selected || normalizedId.endsWith(`/${selected}`);
    });
    if (exactScoped) return exactScoped;
    return models.find((model) => {
      if (model.provider?.trim()) return false;
      const normalizedId = normalizeMetadataModelId(model.id);
      return !normalizedId.includes("/") && normalizedId === selected;
    });
  }
  return models.find((model) => {
    const normalizedId = normalizeMetadataModelId(model.id);
    return normalizedId === selected || normalizedId.endsWith(`/${selected}`);
  });
}

export function modelMetadataCacheKey(providerId: string, modelId: string): string {
  return `model-metadata:${providerId.trim()}:${normalizeMetadataModelId(modelId)}`;
}

export function normalizeMetadataModelId(modelId: string): string {
  return modelId.trim().replace(/\[1m\]$/i, "").toLowerCase();
}

function positiveInteger(value: unknown): number | undefined {
  const numeric = typeof value === "string"
    ? Number(value.trim().replace(/[,_(+\s]/g, "").replace(/\)$/, ""))
    : typeof value === "number" ? value : Number.NaN;
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : undefined;
}

function providerIdAliases(providerId: string): string[] {
  const raw = providerId.trim().toLowerCase().replace(/^plugin_model-switcher_/, "");
  if (/^custom_\d+$/.test(raw)) return [];
  return [raw];
}

function baseUrlAliases(baseUrl?: string): string[] {
  try {
    const host = new URL(String(baseUrl).trim().toLowerCase()).hostname;
    if (host.includes("openai.com")) return ["openai", "chatgpt"];
    if (host.includes("anthropic.com")) return ["anthropic"];
    if (host.includes("deepseek.com")) return ["deepseek"];
    if (host.includes("moonshot")) return ["moonshotai", "moonshotai-cn", "moonshot"];
    if (host.includes("x.ai") || host.includes("xai")) return ["x-ai", "xai", "grok"];
    if (host.includes("openrouter.ai")) return ["openrouter"];
    if (host.includes("groq.com")) return ["groq"];
    if (host.includes("siliconflow.cn")) return ["siliconflow", "siliconflow-cn"];
    if (host.includes("aliyuncs.com")) return ["alibaba", "alibaba-cn", "qwen"];
    if (host.includes("volces.com")) return ["bytedance", "volcengine", "doubao"];
    if (host.includes("minimax")) return ["minimax", "minimax-cn"];
    if (host.includes("z.ai") || host.includes("zhipuai")) return ["z-ai", "zhipuai", "glm", "zhipu"];
    if (host.includes("kimi")) return ["moonshotai", "moonshotai-cn", "kimi"];
    if (host.includes("gemini") || host.includes("generativelanguage")) return ["google"];
  } catch {
    // Relay Base URLs are user input; only known vendors become metadata aliases.
  }
  return [];
}

// 归一模型名：去掉网关路由前缀标签（[Cloud]/[AN] 等）、1M 标记与多余空白，便于跨目录匹配。
function cleanForMatch(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\s+/g, "")
    .trim();
}

function entryContext(entry: OpenRouterEntry): number | undefined {
  return positiveInteger(entry.context_length ?? entry.top_provider?.context_length);
}

function entryMaxTokens(entry: OpenRouterEntry): number | undefined {
  return positiveInteger(entry.top_provider?.max_completion_tokens ?? entry.max_completion_tokens);
}

interface ReasoningEffortFields {
  supported_efforts?: unknown;
  supportedEfforts?: unknown;
  supported_reasoning_efforts?: unknown;
  supportedReasoningEfforts?: unknown;
  reasoning_efforts?: unknown;
  reasoningEfforts?: unknown;
  efforts?: unknown;
  levels?: unknown;
  reasoning?: unknown;
}

function parseReasoningEfforts(record: ReasoningEffortFields): EffortLevel[] | undefined {
  const direct = normalizeEffortLevels(
    record.supported_efforts ??
    record.supportedEfforts ??
    record.supported_reasoning_efforts ??
    record.supportedReasoningEfforts ??
    record.reasoning_efforts ??
    record.reasoningEfforts ??
    record.efforts,
  );
  if (direct) return direct;

  const reasoning = record.reasoning;
  if (!reasoning || typeof reasoning !== "object" || Array.isArray(reasoning)) return undefined;
  const nested = reasoning as ReasoningEffortFields;
  return normalizeEffortLevels(
    nested.supported_efforts ??
    nested.supportedEfforts ??
    nested.supported_reasoning_efforts ??
    nested.supportedReasoningEfforts ??
    nested.efforts ??
    nested.levels,
  );
}


export function lookupOpenRouterMetadata(
  entries: OpenRouterEntry[] | null,
  query: Pick<ModelMetadataQuery, "providerId" | "modelId" | "baseUrl" | "knownContextWindow">,
): ModelMetadata | null {
  if (!entries || entries.length === 0) return null;
  const target = cleanForMatch(query.modelId);
  if (!target) return null;
  const vendorHints = new Set([...providerIdAliases(query.providerId), ...baseUrlAliases(query.baseUrl)]);

  const matches: OpenRouterMatch[] = [];
  for (const entry of entries) {
    const full = cleanForMatch(entry.id ?? entry.name);
    if (!full) continue;
    const segments = full.split("/");
    const last = segments[segments.length - 1] ?? "";
    const vendor = segments.length > 1 ? segments.slice(0, -1).join("/") : "";
    let score = 0;
    if (full === target) score = 3;
    else if (last === target) score = 2;
    else if (full.endsWith(`/${target}`)) score = 2;
    else if (target.endsWith(`/${last}`)) score = 1;
    if (score === 0) continue;
    const contextWindow = entryContext(entry);
    const maxTokens = entryMaxTokens(entry);
    const efforts = parseReasoningEfforts(entry);
    if (contextWindow === undefined && maxTokens === undefined && !efforts) continue;
    let adjusted = score;
    if (vendor && vendorHints.has(vendor)) adjusted += 0.5;
    matches.push({ vendor, modelId: last, score: adjusted, contextWindow, maxTokens, efforts });
  }
  if (matches.length === 0) return null;

  let candidates = matches;
  if (query.knownContextWindow !== undefined) {
    const exact = candidates.filter((match) => match.contextWindow === query.knownContextWindow);
    if (exact.length > 0) candidates = exact;
  }
  const topScore = Math.max(...candidates.map((match) => match.score));
  const top = candidates.filter((match) => match.score === topScore);
  // 同名模型跨厂商版本仍歧义时不臆测，交由本地配置/native/手动覆盖处理。
  if (new Set(top.map((match) =>
    `${match.contextWindow}/${match.maxTokens}/${match.efforts?.join(",") ?? ""}`
  )).size > 1) return null;

  const best = top[0];
  return {
    contextWindow: best.contextWindow,
    maxTokens: best.maxTokens,
    ...(best.efforts ? { efforts: best.efforts } : {}),
  };
}

function unwrapBridgeJson<T>(response: { status: number; body: string }): T {
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status}`);
  }
  return JSON.parse(response.body) as T;
}

interface ModelInfoFile {
  limits?: {
    context?: unknown;
    output?: unknown;
  };
  context_window?: unknown;
  context_length?: unknown;
  max_output_tokens?: unknown;
  max_tokens?: unknown;
  reasoning?: unknown;
  supported_efforts?: unknown;
  supportedEfforts?: unknown;
  supported_reasoning_efforts?: unknown;
  supportedReasoningEfforts?: unknown;
  reasoning_efforts?: unknown;
  reasoningEfforts?: unknown;
  efforts?: unknown;
}

interface ZyReasoningOption {
  type?: unknown;
  values?: unknown;
}

interface ZyModelRecord {
  id?: unknown;
  name?: unknown;
  limit?: {
    context?: unknown;
    output?: unknown;
  };
  aliases?: unknown;
  reasoning_options?: unknown;
  reasoning?: unknown;
  supported_efforts?: unknown;
  reasoning_efforts?: unknown;
  efforts?: unknown;
}

interface ZyProviderRecord {
  models?: Record<string, ZyModelRecord>;
}

function modelInfoSlugCandidates(modelId: string): string[] {
  const cleaned = cleanForMatch(modelId);
  if (!cleaned) return [];
  const last = cleaned.split("/").pop() ?? "";
  const rawList = [last];
  if (last.includes(".")) rawList.push(last.replace(/\./g, "-"));
  const result: string[] = [];
  for (const item of rawList) {
    if (!item || !/^[a-z0-9._-]+$/.test(item)) continue;
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

function parseModelInfoMetadata(raw: unknown): ModelMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as ModelInfoFile;
  const limits = record.limits && typeof record.limits === "object" && !Array.isArray(record.limits)
    ? record.limits
    : undefined;
  const contextWindow = positiveInteger(limits?.context ?? record.context_window ?? record.context_length);
  const maxTokens = positiveInteger(limits?.output ?? record.max_output_tokens ?? record.max_tokens);
  const efforts = parseReasoningEfforts(record);
  if (contextWindow === undefined && maxTokens === undefined && !efforts) return null;
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(efforts ? { efforts } : {}),
  };
}

const CDN_NETWORK_FAILURE_TTL_MS = 5 * 60 * 1000;
let jsdmirrorUnavailableUntil = 0;

async function queryModelInfoData(ctx: PluginContext, modelId: string): Promise<ModelMetadata | null> {
  if (Date.now() < jsdmirrorUnavailableUntil) return null;
  for (const slug of modelInfoSlugCandidates(modelId)) {
    try {
      const response = await ctx.bridge.invoke<{ status: number; body: string }>("plugin_http_request", {
        method: "GET",
        url: `${MODELINFO_DATA_BASE_URL}/${encodeURIComponent(slug)}.json`,
        headers: { Accept: "application/json" },
      });
      if (response.status === 404) continue;
      if (response.status >= 500 || response.status === 429) {
        jsdmirrorUnavailableUntil = Date.now() + CDN_NETWORK_FAILURE_TTL_MS;
        return null;
      }
      const parsed = parseModelInfoMetadata(unwrapBridgeJson<unknown>(response));
      if (parsed) return parsed;
    } catch (error) {
      console.warn("[model-switcher] 读取 modelinfo-data 单模型元数据失败:", error);
      // 同一域名网络异常时熔断 5 分钟，跳过后续别名请求与同域名目录请求，立即降级到 OpenRouter。
      jsdmirrorUnavailableUntil = Date.now() + CDN_NETWORK_FAILURE_TTL_MS;
      return null;
    }
  }
  return null;
}

function parseReasoningOptionsEfforts(options: unknown): EffortLevel[] | undefined {
  if (!Array.isArray(options)) return undefined;
  const collected: string[] = [];
  for (const option of options) {
    if (!option || typeof option !== "object" || Array.isArray(option)) continue;
    const typed = option as ZyReasoningOption;
    if (typed.type === "effort" && Array.isArray(typed.values)) {
      for (const value of typed.values) {
        if (typeof value === "string") collected.push(value);
      }
    }
  }
  return normalizeEffortLevels(collected);
}

function flattenZyModelsCatalog(raw: unknown): OpenRouterEntry[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const providers = raw as Record<string, ZyProviderRecord>;
  const entries: OpenRouterEntry[] = [];
  for (const [providerId, provider] of Object.entries(providers)) {
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) continue;
    if (!provider.models || typeof provider.models !== "object" || Array.isArray(provider.models)) continue;
    for (const [modelKey, model] of Object.entries(provider.models)) {
      if (!model || typeof model !== "object" || Array.isArray(model)) continue;
      const limit = model.limit && typeof model.limit === "object" && !Array.isArray(model.limit)
        ? model.limit
        : undefined;
      const idValue = typeof model.id === "string" && model.id.trim() ? model.id.trim() : modelKey;
      const efforts = parseReasoningOptionsEfforts(model.reasoning_options)
        ?? parseReasoningEfforts(model);
      const baseEntry: OpenRouterEntry = {
        id: idValue.includes("/") ? idValue : `${providerId}/${idValue}`,
        name: model.name,
        context_length: limit?.context,
        max_completion_tokens: limit?.output,
        ...(efforts ? { efforts } : {}),
      };
      entries.push(baseEntry);
      if (Array.isArray(model.aliases)) {
        for (const alias of model.aliases) {
          if (typeof alias !== "string" || !alias.trim()) continue;
          const trimmed = alias.trim();
          entries.push({
            ...baseEntry,
            id: trimmed.includes("/") ? trimmed : `${providerId}/${trimmed}`,
          });
        }
      }
    }
  }
  return entries;
}

async function loadZyModelsCnCatalog(ctx: PluginContext, force: boolean): Promise<OpenRouterEntry[] | null> {
  if (!force) {
    if (zyCnCache && zyCnExpiresAt > Date.now()) return zyCnCache;
    if (zyCnPromise) return zyCnPromise;
  }
  if (Date.now() < jsdmirrorUnavailableUntil) return zyCnCache;

  const pending = (async (): Promise<OpenRouterEntry[] | null> => {
    let response: { status: number; body: string };
    try {
      response = await ctx.bridge.invoke<{ status: number; body: string }>("plugin_http_request", {
        method: "GET",
        url: ZY_MODELS_CN_URL,
        headers: { Accept: "application/json" },
      });
    } catch (error) {
      console.warn("[model-switcher] 读取 zy-models 国内模型目录失败:", error);
      jsdmirrorUnavailableUntil = Date.now() + CDN_NETWORK_FAILURE_TTL_MS;
      zyCnCache = null;
      zyCnExpiresAt = 0;
      return null;
    }
    if (response.status >= 500 || response.status === 429) {
      jsdmirrorUnavailableUntil = Date.now() + CDN_NETWORK_FAILURE_TTL_MS;
      return zyCnCache;
    }
    if (response.status === 404) {
      return zyCnCache;
    }
    try {
      const catalog = unwrapBridgeJson<unknown>(response);
      zyCnCache = flattenZyModelsCatalog(catalog);
      zyCnExpiresAt = Date.now() + MODEL_METADATA_TTL_MS;
      return zyCnCache;
    } catch (error) {
      console.warn("[model-switcher] 读取 zy-models 国内模型目录失败:", error);
      zyCnCache = null;
      zyCnExpiresAt = 0;
      return null;
    }
  })();
  zyCnPromise = pending;
  try {
    return await pending;
  } finally {
    if (zyCnPromise === pending) zyCnPromise = null;
  }
}

function openRouterSearchCandidates(modelId: string): string[] {
  const cleaned = cleanForMatch(modelId);
  if (!cleaned) return [];
  const last = cleaned.split("/").pop() ?? cleaned;
  const candidates = [last];
  // Claude 等模型在 OpenRouter 使用点号（claude-opus-4.6），而 Anthropic 原生 ID 使用连字符（claude-opus-4-6）。
  const dotted = last.replace(/(\d)-(\d)(?=$|[-:])/g, "$1.$2");
  if (dotted !== last) candidates.push(dotted);
  return candidates;
}

async function searchOpenRouterMetadata(
  ctx: PluginContext,
  query: Pick<ModelMetadataQuery, "providerId" | "modelId" | "baseUrl" | "knownContextWindow">,
): Promise<ModelMetadata | null> {
  for (const searchTerm of openRouterSearchCandidates(query.modelId)) {
    const params = new URLSearchParams({
      q: searchTerm,
      limit: String(OPENROUTER_SEARCH_LIMIT),
    });
    try {
      const response = await ctx.bridge.invoke<{ status: number; body: string }>("plugin_http_request", {
        method: "GET",
        url: `${OPENROUTER_SEARCH_URL}?${params.toString()}`,
        headers: { Accept: "application/json" },
      });
      const catalog = unwrapBridgeJson<OpenRouterCatalog>(response);
      const entries = Array.isArray(catalog?.data) ? catalog.data : [];
      if (entries.length === 0) continue;
      // 搜索词由连字符改为点号时同步更新匹配目标，保证 lookupOpenRouterMetadata 能精确命中。
      const hit = lookupOpenRouterMetadata(entries, {
        ...query,
        modelId: searchTerm,
      });
      if (hit) return hit;
    } catch (error) {
      console.warn("[model-switcher] 搜索 OpenRouter 模型元数据失败:", error);
      // 同一域名网络异常时跳过后续搜索词，立即返回。
      return null;
    }
  }
  return null;
}

function hasCompleteMetadata(metadata: ModelMetadata | null): boolean {
  return Boolean(
    metadata
    && metadata.contextWindow !== undefined
    && metadata.maxTokens !== undefined
    && metadata.efforts?.length,
  );
}

function mergeMetadataFields(
  primary: ModelMetadata | null,
  fallback: ModelMetadata | null,
): ModelMetadata | null {
  if (!primary) return fallback;
  if (!fallback) return primary;
  const contextWindow = primary.contextWindow ?? fallback.contextWindow;
  const maxTokens = primary.maxTokens ?? fallback.maxTokens;
  const efforts = primary.efforts?.length ? primary.efforts : fallback.efforts;
  if (contextWindow === undefined && maxTokens === undefined && !efforts?.length) return null;
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(efforts?.length ? { efforts } : {}),
  };
}

function readStorageMetadata(value: unknown): CachedModelMetadata | null {
  if (!value || typeof value !== "object") return null;
  const cached = value as Partial<CachedModelMetadata>;
  if (typeof cached.fetchedAt !== "number" || Date.now() - cached.fetchedAt > MODEL_METADATA_TTL_MS) return null;

  const contextWindow = positiveInteger(cached.contextWindow);
  const maxTokens = positiveInteger(cached.maxTokens);
  const efforts = normalizeEffortLevels(cached.efforts);
  if (contextWindow === undefined && maxTokens === undefined && !efforts) return null;
  return {
    fetchedAt: cached.fetchedAt,
    source: cached.source,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(efforts ? { efforts } : {}),
  };
}

export async function readCachedModelMetadata(
  ctx: PluginContext,
  providerId: string,
  modelId: string,
): Promise<ModelMetadata | null> {
  try {
    const key = modelMetadataCacheKey(providerId, modelId);
    const raw = await ctx.storage.get<CachedModelMetadata>(key);
    // 老缓存即使超过 24h TTL，只要曾查出过推理强度，仍迁移进永久表供后续 0 延迟读取。
    if (raw && typeof raw === "object") {
      const legacyEfforts = normalizeEffortLevels((raw as Partial<CachedModelMetadata>).efforts);
      if (legacyEfforts && rememberModelEfforts(providerId, modelId, legacyEfforts)) {
        void persistModelEffortsUpdates(ctx, { [key]: legacyEfforts });
      }
    }
    const cached = readStorageMetadata(raw);
    if (!cached) return null;
    return {
      ...(cached.contextWindow !== undefined ? { contextWindow: cached.contextWindow } : {}),
      ...(cached.maxTokens !== undefined ? { maxTokens: cached.maxTokens } : {}),
      ...(cached.efforts ? { efforts: cached.efforts } : {}),
    };
  } catch {
    return null;
  }
}

export async function writeCachedModelMetadata(
  ctx: PluginContext,
  providerId: string,
  modelId: string,
  metadata: ModelMetadata,
  source = "query",
): Promise<void> {
  const contextWindow = positiveInteger(metadata.contextWindow);
  const maxTokens = positiveInteger(metadata.maxTokens);
  const efforts = normalizeEffortLevels(metadata.efforts);
  if (contextWindow === undefined && maxTokens === undefined && !efforts) return;
  const key = modelMetadataCacheKey(providerId, modelId);
  const fetchedAt = Date.now();
  const effortsChanged = rememberModelEfforts(providerId, modelId, efforts);
  try {
    await ctx.storage.set(key, {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(efforts ? { efforts } : {}),
      fetchedAt,
      source,
    } satisfies CachedModelMetadata);
  } catch {
    // Storage failures still return this turn's metadata.
  }
  if (efforts || effortsChanged) {
    await persistModelEffortsUpdates(ctx, { [key]: efforts ?? null });
  }
}

export async function queryModelMetadata(
  ctx: PluginContext,
  query: ModelMetadataQuery,
): Promise<ModelMetadata | null> {
  if (!query.force) {
    const cached = await readCachedModelMetadata(ctx, query.providerId, query.modelId);
    if (cached) return cached;
  }

  let metadata: ModelMetadata | null = null;
  const sources: string[] = [];
  const mergeStep = (next: ModelMetadata | null, source: string): void => {
    if (!next) return;
    metadata = mergeMetadataFields(metadata, next);
    sources.push(source);
  };
  const currentKnownContext = (): number | undefined => {
    if (query.knownContextWindow !== undefined) return query.knownContextWindow;
    const current = metadata as ModelMetadata | null;
    return current?.contextWindow;
  };

  // 1. 国内 CDN 单文件直查 modelinfo-data（约 4~7 KB），字段齐全直接返回。
  mergeStep(await queryModelInfoData(ctx, query.modelId), "modelinfo-data");

  // 2. 缺字段或未命中时查国内 CDN 的 zy-models/cn.json（约 780 KB，内存缓存 24h，含别名与 reasoning_options）。
  if (!hasCompleteMetadata(metadata)) {
    const lookupQuery = {
      ...query,
      knownContextWindow: currentKnownContext(),
    };
    const wasFresh = Boolean(zyCnCache && zyCnExpiresAt > Date.now());
    let zyCatalog = await loadZyModelsCnCatalog(ctx, false);
    let zyHit = lookupOpenRouterMetadata(zyCatalog, lookupQuery);
    if (query.force && wasFresh && (!zyHit || !zyHit.efforts?.length)) {
      zyCatalog = await loadZyModelsCnCatalog(ctx, true);
      zyHit = lookupOpenRouterMetadata(zyCatalog, lookupQuery);
    }
    mergeStep(zyHit, "zy-models-cn");
  }

  // 3. 仍缺字段时兜底 OpenRouter 服务端搜索（不再拉取全量目录）。
  if (!hasCompleteMetadata(metadata)) {
    const orHit = await searchOpenRouterMetadata(ctx, {
      ...query,
      knownContextWindow: currentKnownContext(),
    });
    mergeStep(orHit, "openrouter");
  }

  if (!metadata) return null;

  await writeCachedModelMetadata(ctx, query.providerId, query.modelId, metadata, sources.join("+"));
  return metadata;
}

export interface ProviderModelMetadataQuery {
  baseUrl?: string;
  apiKey?: string;
  modelId: string;
}

/**
 * 从渠道自己的模型列表接口（/v1/models 等）读取上下文窗口、最大输出与推理强度档位。
 * 部分聚合网关会在模型条目里直接携带 context_window/max_tokens/limit 或
 * reasoning.supported_efforts 字段；取不到的字段返回后由调用方继续用 OpenRouter/默认值兜底。
 */
export async function queryProviderModelMetadata(
  ctx: PluginContext,
  query: ProviderModelMetadataQuery,
): Promise<ModelMetadata | null> {
  if (!query.baseUrl) return null;
  const selected = normalizeMetadataModelId(query.modelId);
  if (!selected) return null;
  try {
    const entries = await fetchProviderModelEntries(ctx, query.baseUrl, query.apiKey ?? "");
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const rawId = record.id ?? record.name;
      if (typeof rawId !== "string") continue;
      const normalized = normalizeMetadataModelId(rawId);
      if (normalized !== selected && !normalized.endsWith(`/${selected}`)) continue;
      const limit = (record.limit && typeof record.limit === "object" ? record.limit : {}) as Record<string, unknown>;
      const contextWindow = positiveInteger(
        record.contextWindow ?? record.context_window ?? record.max_context_length ?? record.maxContextLength
          ?? limit.context ?? limit.contextWindow ?? limit.context_window,
      );
      const maxTokens = positiveInteger(
        record.maxTokens ?? record.max_tokens ?? record.max_output_tokens ?? record.maxOutputTokens
          ?? limit.output ?? limit.maxTokens ?? limit.max_tokens ?? limit.maxOutputTokens,
      );
      const efforts = parseReasoningEfforts(record);
      if (contextWindow !== undefined || maxTokens !== undefined || efforts) {
        return {
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(efforts ? { efforts } : {}),
        };
      }
    }
    return null;
  } catch (error) {
    console.warn("[model-switcher] 从模型接口读取元数据失败:", error);
    return null;
  }
}
