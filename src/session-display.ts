import { useEffect, useState } from "./react-context";
import { getHostSession, isConcreteModel } from "./selection-policy";
import {
  findBuiltinTriggerButton,
  getDeferredSelectionFor,
  getHostCliMenuProps,
  findHostChatStoreForTrigger,
  getTimelineLastUsed,
  normalizeEffort,
  repairLegacyHostModel,
  type HostCliMenuProps,
  type HostChatStore,
  type HostChatStoreState,
} from "./sync-host";
import type { CliEngineId, EffortLevel, PluginState } from "./types";
import { independentChannelError, isPluginProviderId, pluginProviderId, qualifyEngineModel, stripPluginProviderPrefix } from "./system-bridge";

export interface SessionDisplay {
  /** 含 streaming 标志，变化时阻止弹窗重挂载 */
  sessionKey: string;
  /** 不含 streaming，仅 engine+sessionId+workspacePath，用于对话级渠道记录的存储键 */
  stableKey: string;
  workspacePath: string;
  sessionId: string | null;
  selectedCli: CliEngineId;
  selectedModel: string;
  effort: EffortLevel;
  enable1MContext: boolean;
  selectedProviderId?: string;
}

export function readSessionDisplay(
  anchor?: HTMLElement | null,
  preloaded?: { triggerButton?: HTMLElement | null; host?: HostCliMenuProps | null },
): SessionDisplay | null {
  const btn = preloaded?.triggerButton !== undefined
    ? preloaded.triggerButton
    : findBuiltinTriggerButton(anchor);
  const host = preloaded?.host !== undefined
    ? preloaded.host
    : getHostCliMenuProps(anchor, { includeLastUsed: false, triggerButton: btn });
  let storeState: HostChatStoreState | null = null;
  try {
    if (btn) {
      const store = findHostChatStoreForTrigger(btn);
      if (store) {
        storeState = store.getState();
      }
    }
  } catch {
    // 读取失败时降级
  }
  const session = storeState && storeState.active !== undefined
    ? storeState.active
    : (host?.session !== undefined ? host.session : getHostSession());
  const engine = session?.engine || host?.value;
  if (!engine) return null;
  // The host has already resolved tab override -> runtime/history -> engine default.
  const matchingHost = host?.value === engine ? host : null;
  // 会话级渠道、档位与模型：
  // 1. bySession[sessionKey]（已创建会话的真实 activeModel, activeProvider 和 activeEffort）
  let selectedProviderId = "";
  let sessionActiveEffort: EffortLevel | undefined;
  let sessionActiveModel: string | undefined;
  let tabActiveModel: string | undefined;
  let hasLiveTab = false;
  let engineDefaultModel: string | undefined;
  let hasLiveStoreModels = false;
  let storeProvider = "";
  let hasExplicitTabProvider = false;
  let sessionContextWindow: number | undefined;
  // 从 store / bySession 读取真实状态
  if (storeState) {
    if (storeState.active && storeState.active.engine === engine) {
      hasLiveTab = true;
      if (storeState.active.model) {
        tabActiveModel = storeState.active.model.trim();
      }
      if (!session?.sessionId && typeof storeState.active.provider === "string" && storeState.active.provider.trim()) {
        selectedProviderId = storeState.active.provider.trim();
        hasExplicitTabProvider = true;
      }
    }
    if (storeState.models && typeof storeState.models === "object") {
      hasLiveStoreModels = true;
      const rawDefaultModel = storeState.models[engine];
      if (typeof rawDefaultModel === "string" && rawDefaultModel.trim()) {
        engineDefaultModel = rawDefaultModel.trim();
      }
    }
    if (storeState.providers && typeof storeState.providers === "object") {
      const rawStoreProvider = storeState.providers[engine];
      if (typeof rawStoreProvider === "string" && rawStoreProvider.trim()) {
        storeProvider = rawStoreProvider.trim();
      }
    }
    if (session?.sessionId) {
      const sessionKey = `${engine}/${session.sessionId}`;
      const bySessionState = storeState.bySession?.[sessionKey];
      if (bySessionState && typeof bySessionState === "object") {
        const sessionRecord = bySessionState as Record<string, unknown>;
        const rawProvider = sessionRecord.activeProvider;
        if (typeof rawProvider === "string") {
          selectedProviderId = rawProvider;
        }
        const rawEffort = sessionRecord.activeEffort;
        if (typeof rawEffort === "string") {
          sessionActiveEffort = normalizeEffort(rawEffort);
        }
        const rawModel = sessionRecord.activeModel;
        if (typeof rawModel === "string" && rawModel.trim()) {
          sessionActiveModel = rawModel.trim();
        }
        const usage = sessionRecord.usage;
        if (usage && typeof usage === "object") {
          const u = usage as Record<string, unknown>;
          const cw = u.model_context_window ?? u.context_window ?? u.contextWindow;
          if (typeof cw === "number" && cw > 0) {
            sessionContextWindow = cw;
          }
        }
      }
    }
  }

  // 模型解析优先级（与宿主 useTabModelDisplay / resolveSessionModel 对齐）：
  // 1. 显式选择（session?.model 或 tabActiveModel）
  // 2. 会话真实 activeModel（bySession[sessionKey].activeModel）
  // 3. 消息历史兜底（host?.lastUsedModel）
  // 4. 宿主计算的当前页签权威模型 / 引擎默认模型
  //
  // 新会话页签（sessionId === null）也必须认引擎默认模型：插件选定模型后会写
  // store.models 与 AppSettings.defaultModels（syncAppSettings），宿主发送时
  // resolveSessionModel 正是用它兜底。只认 active.model 会把"已选模型"
  // 误判成未选择，发送守卫因此永远拦截首条消息。
  // 但连活动页签都没有（session === null）时保持原语义：不把引擎默认当作已选。
  if (!selectedProviderId) {
    const localStorageSession = getHostSession();
    // localStorage 的 activeSession 可能是别的页签延迟写入的记录：只认同一个会话的 provider
    const sameStoredSession = Boolean(
      localStorageSession &&
      localStorageSession.engine === engine &&
      (localStorageSession.sessionId ?? null) === (session?.sessionId ?? null) &&
      (localStorageSession.workspacePath ?? "") === (session?.workspacePath ?? ""),
    );
    // 新宿主（无 onChannelChange）自己管理渠道绑定，props 上的 session.provider
    // 可能是早已废弃的历史值；只有旧宿主才认这份会话级绑定
    const legacyBinding = host?.onChannelChange ? session?.provider : undefined;
    selectedProviderId = (
      (!session?.sessionId ? storeProvider : "") ||
      (sameStoredSession ? localStorageSession?.provider : undefined) ||
      legacyBinding ||
      storeProvider ||
      matchingHost?.selectedChannels?.[engine] ||
      ""
    );
  }
  const explicitModel = hasLiveTab ? tabActiveModel : session?.model;
  let lastUsedModel = host?.lastUsedModel;
  let lastUsedEffort = host?.lastUsedEffort;
  if (
    session?.sessionId &&
    ((!explicitModel && !sessionActiveModel && !(hasLiveStoreModels ? engineDefaultModel : matchingHost?.models?.[engine]) && !lastUsedModel) ||
      (!sessionActiveEffort && !session?.effort && !matchingHost?.efforts?.[engine] && !lastUsedEffort))
  ) {
    const timelineUsed = getTimelineLastUsed();
    if (timelineUsed) {
      if (!lastUsedModel) lastUsedModel = timelineUsed.lastUsedModel;
      if (!lastUsedEffort) lastUsedEffort = timelineUsed.lastUsedEffort;
    }
  }
  // omp/pi 切换渠道并清空模型后，历史消息里的旧插件渠道前缀模型不能再回填到新渠道上
  if ((engine === "omp" || engine === "pi") && selectedProviderId && lastUsedModel) {
    const slashIdx = lastUsedModel.indexOf("/");
    if (slashIdx > 0) {
      const prefix = lastUsedModel.slice(0, slashIdx);
      if (isPluginProviderId(prefix) && prefix !== selectedProviderId) {
        lastUsedModel = undefined;
      }
    }
  }
  const isNewSession = !session?.sessionId && !lastUsedModel && !sessionActiveModel;
  // 引擎默认模型只在确实存在活动页签时才算"已选"；优先读实时 store，避免 React props 滞后回读旧值。
  let engineModel = session
    ? (hasLiveStoreModels ? (engineDefaultModel || "") : (matchingHost?.models?.[engine] || engineDefaultModel || ""))
    : "";
  // 新建 omp/pi 页签显式切到目标渠道并清空模型后，宿主 useEngineModels.pinModels 可能
  // 立刻把目录首个旧插件渠道模型回填进 store.models[engine]；页签已有显式 provider 且
  // tabActiveModel 为空时，不得用异渠道的 plugin_ 默认模型反向把渠道拉回旧渠道。
  if ((engine === "omp" || engine === "pi") && hasExplicitTabProvider && !explicitModel && selectedProviderId && engineModel) {
    const slashIdx = engineModel.indexOf("/");
    if (slashIdx > 0) {
      const prefix = engineModel.slice(0, slashIdx);
      if (isPluginProviderId(prefix) && prefix !== selectedProviderId) {
        engineModel = "";
      }
    }
  }
  const model = isNewSession
    ? (explicitModel || engineModel)
    : (explicitModel || sessionActiveModel || lastUsedModel || engineModel || "");
  const effort = (
    sessionActiveEffort ||
    (session?.effort as EffortLevel) ||
    lastUsedEffort ||
    (matchingHost?.efforts?.[engine] as EffortLevel) ||
    "high"
  );

  return {
    // Selection updates must not remount a flyout whose host/storage writes are still in flight.
    sessionKey: JSON.stringify([engine, session?.sessionId ?? null, session?.workspacePath ?? "", host?.streaming ?? false]),
    stableKey: JSON.stringify([engine, session?.sessionId ?? null, session?.workspacePath ?? ""]),
    workspacePath: session?.workspacePath ?? "",
    sessionId: session?.sessionId ?? null,
    selectedCli: engine as CliEngineId,
    selectedModel: isConcreteModel(model) ? model.replace(/\[1m\]$/i, "").trim() : "",
    effort: effort as EffortLevel,
    enable1MContext: (() => {
      if (sessionContextWindow !== undefined) {
        return sessionContextWindow >= 1_000_000;
      }
      if (typeof localStorage !== "undefined" && model) {
        const clean = model.replace(/\[1m\]$/i, "");
        const cached = localStorage.getItem(`ccgui.context-window.${engine}.${model}`) ||
          localStorage.getItem(`ccgui.context-window.${engine}.${clean}[1m]`) ||
          localStorage.getItem(`ccgui.context-window.${engine}.${clean}`);
        const n = Number(cached);
        if (Number.isFinite(n) && n > 0) {
          return n >= 1_000_000;
        }
      }
      return /\[1m\]$/i.test(model);
    })(),
    selectedProviderId,
  };
}
export function withSessionDisplay(state: PluginState, display: SessionDisplay | null): PluginState {
  if (!display) return state;
  const {
    sessionKey: _key,
    stableKey,
    sessionId,
    workspacePath: _workspacePath,
    selectedProviderId,
    effort: displayEffort,
    ...selection
  } = display;
  const unsupportedChannels = independentChannelError(display.selectedCli) !== null;
  const pluginChannels = state.pluginChannels?.[display.selectedCli] || [];

  // 查找插件渠道：尝试完整 providerId 或去掉前缀后的原始 ID。
  // 不支持独立渠道的引擎一律不认插件渠道（旧版本误建的历史数据也要失效）。
  const channel = unsupportedChannels ? undefined : pluginChannels.find(item => {
    const withPrefix = pluginProviderId(item.id);
    return withPrefix === selectedProviderId || item.id === selectedProviderId;
  });

  // 引擎切换时必须重置渠道选择
  const engineChanged = state.selectedCli !== display.selectedCli;
  const piFamily = display.selectedCli === "omp" || display.selectedCli === "pi";

  // 只有插件渠道的前缀是无歧义标识；普通 provider/model 中的 provider 也可能
  // 是模型名本身（例如 OpenRouter），不能据此猜测系统渠道。
  // 新建会话里带 plugin_ 前缀的模型必须归属它自己的插件渠道，即使宿主全局渠道是另一个，
  // 否则显示的是渠道 A 的模型、打开弹窗却是渠道 B（ComposerButton 会再把宿主渠道对齐到 A）。
  const modelPluginChannel = !unsupportedChannels && !sessionId && piFamily
    ? pluginChannels.find(item =>
      display.selectedModel.startsWith(`${pluginProviderId(item.id)}/`)
    )
    : undefined;

  // 确定渠道类型和 ID（优先使用宿主提供的 selectedProviderId）
  let activeChannelType: "system" | "plugin";
  let activePluginChannelId: string | undefined;
  let finalProviderId: string;

  if (modelPluginChannel) {
    activeChannelType = "plugin";
    activePluginChannelId = modelPluginChannel.id;
    finalProviderId = pluginProviderId(modelPluginChannel.id);
  } else if (selectedProviderId) {
    // 宿主提供了明确的 providerId（来自 session.provider 或 selectedChannels[engine]）
    if (channel) {
      // 匹配到插件渠道：使用带前缀的 providerId
      activeChannelType = "plugin";
      activePluginChannelId = channel.id;
      finalProviderId = pluginProviderId(channel.id);
    } else if (isPluginProviderId(selectedProviderId)) {
      // providerId 是插件格式但本引擎查不到（跨 CLI 残留/不支持独立渠道）。
      // omp/pi 的 YAML 渠道可能不在 state.pluginChannels 里，按其 id 保留，
      // 由弹窗合并 YAML 后解析；其余引擎退回系统渠道。留着查不到的 id 会让
      // activeChannel 永远为空，加自选/切模型被静默拦截。
      if (!unsupportedChannels && piFamily) {
        activeChannelType = "plugin";
        activePluginChannelId = stripPluginProviderPrefix(selectedProviderId);
        finalProviderId = selectedProviderId;
      } else {
        activeChannelType = "system";
        activePluginChannelId = undefined;
        finalProviderId = "";
      }
    } else {
      // 系统渠道
      activeChannelType = "system";
      activePluginChannelId = undefined;
      finalProviderId = selectedProviderId;
    }
  } else if (engineChanged) {
    // 引擎切换且宿主未提供 providerId，重置为系统渠道
    finalProviderId = "";
    activeChannelType = "system";
    activePluginChannelId = undefined;
  } else {
    // 宿主未提供 providerId 且未切换引擎，优先从对话级记录恢复，兜底插件当前选择（兼容旧版宿主）
    const sessionRecord = stableKey ? state.sessionChannels?.[stableKey] : undefined;
    // 已经在用对话级记录时，"本页签没有记录"就是真的没有：不能拿别的页签的插件渠道顶上，
    // 否则 flyout 的首次记录写入会把这个错误值固化成本会话的渠道。系统渠道是引擎级
    // 全局选择，新会话可以沿用（宿主也按它发送）。
    const hasSessionRecords = !!state.sessionChannels && Object.keys(state.sessionChannels).length > 0;
    if (sessionRecord) {
      const recordProvider = sessionRecord.selectedProviderId || "";
      const recordPluginCh = unsupportedChannels ? undefined : pluginChannels.find(item => {
        const withPrefix = pluginProviderId(item.id);
        return item.id === sessionRecord.activePluginChannelId
          || withPrefix === recordProvider
          || item.id === recordProvider;
      });
      const recordPlugin = isPluginProviderId(recordProvider);
      if (recordPluginCh) {
        activeChannelType = "plugin";
        activePluginChannelId = recordPluginCh.id;
        finalProviderId = pluginProviderId(recordPluginCh.id);
      } else if (recordPlugin && !unsupportedChannels && piFamily) {
        activeChannelType = "plugin";
        activePluginChannelId = sessionRecord.activePluginChannelId || stripPluginProviderPrefix(recordProvider);
        finalProviderId = recordProvider;
      } else {
        activeChannelType = "system";
        activePluginChannelId = undefined;
        finalProviderId = recordPlugin || unsupportedChannels ? "" : recordProvider;
      }
    } else if (hasSessionRecords) {
      // 系统渠道是引擎级全局选择，新会话可以沿用；插件渠道不能跨页签顶替。
      finalProviderId = state.selectedProviderId && !isPluginProviderId(state.selectedProviderId)
        ? state.selectedProviderId
        : "";
      activeChannelType = "system";
      activePluginChannelId = undefined;
    } else {
      // 无对话级记录，保留当前状态（loadChannels 可能已回填或用户已选择）
      const fallbackPluginCh = unsupportedChannels ? undefined : pluginChannels.find(item => {
        const withPrefix = pluginProviderId(item.id);
        return item.id === state.activePluginChannelId
          || withPrefix === state.selectedProviderId
          || item.id === state.selectedProviderId;
      });
      if (fallbackPluginCh && (state.activeChannelType === "plugin" || isPluginProviderId(state.selectedProviderId || ""))) {
        activeChannelType = "plugin";
        activePluginChannelId = fallbackPluginCh.id;
        finalProviderId = pluginProviderId(fallbackPluginCh.id);
      } else {
        finalProviderId = state.selectedProviderId || "";
        if (finalProviderId && isPluginProviderId(finalProviderId)) {
          if (!unsupportedChannels && piFamily) {
            activeChannelType = "plugin";
            activePluginChannelId = state.activePluginChannelId || stripPluginProviderPrefix(finalProviderId);
          } else {
            activeChannelType = "system";
            activePluginChannelId = undefined;
            finalProviderId = "";
          }
        } else {
          activeChannelType = "system";
          activePluginChannelId = undefined;
        }
      }
    }
  }

  // 生成中延后落地的选择（尚未写入宿主，避免改写进行中回合的幕布显示）：
  // 统一叠加到按钮与再次打开的弹窗视图上，防止被进行中会话的旧档位/旧模型重置。
  const pending = getDeferredSelectionFor(
    display.selectedCli,
    sessionId,
    _workspacePath,
  );
  const pendingEffort = pending?.effort ? normalizeEffort(pending.effort) : undefined;
  const pendingModel = pending?.model !== undefined
    ? pending.model.replace(/\[1m\]$/i, "").trim()
    : undefined;

  return {
    ...state,
    ...selection,
    ...(pendingModel !== undefined ? { selectedModel: pendingModel } : {}),
    effort: pendingEffort || displayEffort || state.effort || "high",
    selectedProviderId: finalProviderId,
    activeChannelType,
    activePluginChannelId,
  };
}

export interface SessionRecoveryPlan {
  engine: CliEngineId;
  providerId?: string;
  channelRef: { id: string; isPlugin: boolean } | null;
  /** 仅当 record 存了具体模型且与当前会话不同时才有值；undefined 表示不改模型。 */
  hostModel?: string;
  /** 仅当 record 存了档位且与当前会话不同时才有值。 */
  effort?: EffortLevel;
  enable1M: boolean;
}

/**
 * 切到已有会话时计算需要从对话级记录恢复的增量。
 * 没有对话级记录（例如新开会话刚拿到 sessionId 的首轮对话）必须返回 null，
 * 绝不能用全局 savedState.effort 配空 model:"" 调用宿主切换，否则会把正在跑或刚中止的模型清空。
 */
export function resolveSessionRecovery(
  display: SessionDisplay | null,
  savedState: PluginState,
): SessionRecoveryPlan | null {
  if (!display?.sessionId || !display.stableKey) return null;
  const record = savedState.sessionChannels?.[display.stableKey];
  if (!record) return null;

  const engine = record.selectedCli || display.selectedCli;
  const pluginCh = savedState.pluginChannels?.[engine]?.find((c) =>
    c.id === record.activePluginChannelId
    || c.id === record.selectedProviderId
    || pluginProviderId(c.id) === record.selectedProviderId,
  );
  const isPluginRec = Boolean(
    pluginCh
    || record.activeChannelType === "plugin"
    || (record.selectedProviderId && isPluginProviderId(record.selectedProviderId)),
  );
  const rawProviderId = record.selectedProviderId?.trim() || "";
  const resolvedProviderId = isPluginRec
    ? (pluginCh ? pluginProviderId(pluginCh.id) : (rawProviderId ? pluginProviderId(rawProviderId) : undefined))
    : (rawProviderId || undefined);
  const channelRef = pluginCh
    ? { id: pluginCh.id, isPlugin: true }
    : (resolvedProviderId ? { id: resolvedProviderId, isPlugin: isPluginRec } : null);

  const rawModel = record.selectedModel?.trim() || "";
  const qualifiedRecordModel = rawModel && isConcreteModel(rawModel)
    ? qualifyEngineModel(engine, channelRef, rawModel)
    : undefined;
  const currentQualifiedModel = display.selectedModel
    ? qualifyEngineModel(engine, channelRef, display.selectedModel)
    : "";

  const needProvider = resolvedProviderId && resolvedProviderId !== (display.selectedProviderId || "")
    ? resolvedProviderId
    : undefined;
  const needModel = qualifiedRecordModel && qualifiedRecordModel !== currentQualifiedModel
    ? qualifiedRecordModel
    : undefined;
  const needEffort = record.effort && record.effort !== display.effort
    ? record.effort
    : undefined;

  if (!needProvider && !needModel && !needEffort) return null;

  return {
    engine,
    providerId: needProvider,
    channelRef,
    hostModel: needModel,
    effort: needEffort,
    enable1M: (engine === "claude" || engine === "codex" || engine === "omp" || engine === "pi")
      ? Boolean(record.enable1MContext)
      : false,
  };
}

function isSameSessionDisplay(a: SessionDisplay | null, b: SessionDisplay | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.sessionKey === b.sessionKey &&
    a.stableKey === b.stableKey &&
    a.workspacePath === b.workspacePath &&
    a.sessionId === b.sessionId &&
    a.selectedCli === b.selectedCli &&
    a.selectedModel === b.selectedModel &&
    a.effort === b.effort &&
    a.enable1MContext === b.enable1MContext &&
    a.selectedProviderId === b.selectedProviderId
  );
}

export function useSessionDisplay(anchor?: { current: HTMLElement | null }): SessionDisplay | null {
  const [display, setDisplay] = useState(() => readSessionDisplay(anchor?.current));
  useEffect(() => {
    let disposed = false;
    let observed: HTMLElement | null = null;
    let subscribedStore: HostChatStore | null = null;
    let unsubscribeStore: (() => void) | null = null;
    let microtaskQueued = false;
    const observer = new MutationObserver(() => scheduleRefresh());

    const refresh = () => {
      if (disposed) return;
      const anchorEl = anchor?.current;
      const trigger = findBuiltinTriggerButton(anchorEl);
      if (trigger !== observed) {
        observer.disconnect();
        observed = trigger;
        if (trigger) {
          // 只观察 attributes，不观察 subtree 内的 DOM 变动
          // subtree:true 会在 streaming 期间每帧触发，导致高频 Fiber 树扫描
          observer.observe(trigger, { attributes: true, attributeFilter: ["aria-label", "disabled", "data-value"] });
        }
      }
      const store = trigger ? findHostChatStoreForTrigger(trigger) : null;
      if (store !== subscribedStore) {
        unsubscribeStore?.();
        unsubscribeStore = null;
        subscribedStore = store;
        if (store && typeof store.subscribe === "function") {
          unsubscribeStore = store.subscribe(() => scheduleRefresh());
        }
      }
      const host = trigger
        ? getHostCliMenuProps(anchorEl, { includeLastUsed: false, triggerButton: trigger })
        : null;
      repairLegacyHostModel(anchorEl, host);
      const next = readSessionDisplay(anchorEl, { triggerButton: trigger, host });
      setDisplay((prev) => (isSameSessionDisplay(prev, next) ? prev : next));
    };

    const scheduleRefresh = () => {
      if (disposed || microtaskQueued) return;
      microtaskQueued = true;
      queueMicrotask(() => {
        microtaskQueued = false;
        refresh();
      });
    };

    refresh();
    const timer = window.setInterval(refresh, 1500);
    window.addEventListener("storage", scheduleRefresh);
    window.addEventListener("ccgui:model-changed", scheduleRefresh);
    window.addEventListener("ccgui:channel-changed", scheduleRefresh);
    return () => {
      disposed = true;
      observer.disconnect();
      unsubscribeStore?.();
      clearInterval(timer);
      window.removeEventListener("storage", scheduleRefresh);
      window.removeEventListener("ccgui:model-changed", scheduleRefresh);
      window.removeEventListener("ccgui:channel-changed", scheduleRefresh);
    };
  }, [anchor]);
  return display;
}
