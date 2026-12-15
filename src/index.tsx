import { createStateStore } from "./state-store";
import { React, useState, useEffect, useRef, initReact } from "./react-context";
import type { PluginContext, Disposer } from "./ccgui-plugin";
import type { PluginState } from "./types";
import { CliModelFlyoutMenu } from "./components/CliModelFlyoutMenu";
import { GuiThemeManager } from "./theme-manager";
import { ProjectEngineIcon, inferModelEngine } from "./icons";
import { CLI_DISPLAY_NAMES, pluginProviderId, prefetchSystemSnapshot, repairUnsupportedIndependentChannels, updatePiFamilyModelEffort } from "./system-bridge";
import { DEFAULT_STATE } from "./constants";
import { resolveSessionRecovery, useSessionDisplay, withSessionDisplay } from "./session-display";
import { findBuiltinTriggerButton, applyChannelSelectionToHost, applyModelSelectionToHost, disposeDeferredSelections, flushDeferredSelectionsFor, getDeferredSelectionFor, isHostSelectionSwitching, normalizeEffort, repairLegacyContextSelections, subscribeDeferredSelections } from "./sync-host";
import { compactPluginModelLabel, installCompactModelLabels } from "./model-display";
import { hydrateModelEfforts, migrateLegacyModelEfforts, readCachedModelEffortsSync } from "./model-metadata";
import { disposeHostTransport } from "./host-transport";
import { withRemoteStorage } from "./remote-storage";
import { SEND_BLOCKED_TIP, SEND_GUARD_CSS, installComposerSendGuard, isModelRequiredBlocked } from "./send-guard";

function collectStateModelPairs(saved: PluginState): Array<{ providerId: string; modelId: string }> {
  const pairs: Array<{ providerId: string; modelId: string }> = [];
  const push = (providerId: string | undefined, rawModel: string | undefined) => {
    const provider = (providerId || "").trim();
    const raw = (rawModel || "").trim().replace(/\[1m\]$/i, "");
    if (!provider || !raw) return;
    const prefix = `${provider}/`;
    const bare = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    if (bare) pairs.push({ providerId: provider, modelId: bare });
  };
  push(saved.selectedProviderId, saved.selectedModel);
  for (const rec of Object.values(saved.sessionChannels || {})) {
    push(rec.selectedProviderId, rec.selectedModel);
  }
  const pluginIdsByEngine = new Map<string, Set<string>>();
  for (const [engine, list] of Object.entries(saved.pluginChannels || {})) {
    pluginIdsByEngine.set(engine, new Set((list || []).map((c) => c.id)));
  }
  for (const [channelKey, models] of Object.entries(saved.customModels || {})) {
    const colon = channelKey.indexOf(":");
    const engine = colon >= 0 ? channelKey.slice(0, colon) : "";
    const rawChannelId = colon >= 0 ? channelKey.slice(colon + 1) : channelKey;
    const isPlugin = rawChannelId.startsWith("custom_") || Boolean(pluginIdsByEngine.get(engine)?.has(rawChannelId));
    const providerId = isPlugin ? pluginProviderId(rawChannelId) : rawChannelId;
    for (const model of models || []) {
      push(providerId, model);
    }
  }
  return pairs;
}

/**
 * CC GUI 插件入口：模型与供应商切换助手 (原生样式对齐 + GUI 美化扩展)
 */
export default function activate(ctx: PluginContext): Disposer {
  ctx = withRemoteStorage(ctx);
  initReact(ctx.react);
  void repairLegacyContextSelections().catch(() => {});
  // 尽早启动 list_engines PATH 探测，避免用户点开弹窗才开始扫盘。
  prefetchSystemSnapshot();
  // 旧版本误给 qoder 等不支持渠道的引擎建过 plugin_ 渠道并把 current 指过去；
  // 宿主不会应用这些渠道，先清掉让 CLI 回到自身账号/服务配置。
  void repairUnsupportedIndependentChannels().catch(() => {});

  // 窗口聚焦时静默后台探测，感知外部 CLI 升级/安装
  let lastFocusProbe = Date.now();
  const handleWindowFocus = () => {
    const now = Date.now();
    if (now - lastFocusProbe > 5_000) {
      lastFocusProbe = now;
      prefetchSystemSnapshot(stateStore.get().selectedCli, true);
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("focus", handleWindowFocus);
  }

  // 主题样式在插件状态读完后、浏览器空闲时再注入，避免挡住宿主首屏。
  const themeManager = new GuiThemeManager(ctx);
  let alive = true;

  const stateStore = createStateStore({ ...DEFAULT_STATE }, (next) => ctx.storage.set("state", next));
  // 尽早一次性预热全部模型推理强度到内存/localStorage，打开弹窗与切模型首帧即可命中。
  void hydrateModelEfforts(ctx);

  ctx.storage
    .get<PluginState>("state")
    .then((saved) => {
      if (!alive) return;
      stateStore.hydrate(saved ? { ...DEFAULT_STATE, ...saved } : null);
      if (saved) void migrateLegacyModelEfforts(ctx, collectStateModelPairs(saved));
      if (saved?.enableTheme === true) void themeManager.init();
    })
    .catch((err) => {
      console.warn("[model-switcher] 读取配置失败:", err);
      if (!alive) return;
      stateStore.hydrate(null);
    });

  function useCurrentState(): PluginState {
    const [state, setState] = useState(stateStore.get());
    useEffect(() => stateStore.subscribe(() => setState({ ...stateStore.get() })), []);
    return state;
  }

  // 1. Composer 插槽组件：完全复刻主项目 Composer 底部按钮原生样式，并隐藏并替代原有的模型选择按钮
  function ComposerButton() {
    const [open, setOpen] = useState(false);
    const savedState = useCurrentState();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const buttonRef = useRef<HTMLButtonElement | null>(null);
    const [sendBlockedNotice, setSendBlockedNotice] = useState(false);
    const blockedNoticeTimerRef = useRef<number | null>(null);
    const sessionDisplay = useSessionDisplay(containerRef);
    const state = withSessionDisplay(savedState, sessionDisplay);
    // 生成中刚切的档位/模型：宿主要等本轮结束才接受（否则会改写这一轮的
    // 历史元信息），但输入框按钮要立刻显示新选择。
    const [, setPendingRevision] = useState(0);
    useEffect(() => subscribeDeferredSelections(() => setPendingRevision((n) => n + 1)), []);
    const pending = getDeferredSelectionFor(
      sessionDisplay?.selectedCli,
      sessionDisplay?.sessionId,
      sessionDisplay?.workspacePath,
    );
    const view: PluginState = {
      ...state,
      ...(pending?.model !== undefined ? { selectedModel: pending.model } : {}),
      ...(pending?.effort ? { effort: normalizeEffort(pending.effort) ?? state.effort } : {}),
    };
    const modelRequiredBlocked = isModelRequiredBlocked(
      sessionDisplay,
      view.selectedModel,
    );

    useEffect(() => {
      prefetchSystemSnapshot(state.selectedCli);
    }, [state.selectedCli]);

    // 对话级渠道隔离：切换到新会话时，恢复该会话上次的渠道和模型选择
    const prevStableKey = useRef<string | null>(null);
    useEffect(() => {
      let cancelled = false;
      const stableKey = sessionDisplay?.stableKey;
      if (!stableKey || stableKey === prevStableKey.current) return;
      prevStableKey.current = stableKey;

      // 只恢复本会话已保存的对话级记录；新开会话首次拿到 sessionId 时无记录，
      // 绝不用全局 savedState.effort + 空 model 覆盖当前正在运行的模型。
      const plan = resolveSessionRecovery(sessionDisplay, savedState);
      if (!plan) return;

      // 后台静默恢复，不阻塞 UI；失败仅记录警告
      void (async () => {
        try {
          if (plan.providerId) {
            await applyChannelSelectionToHost({ engine: plan.engine, providerId: plan.providerId, anchor: containerRef.current });
            if (cancelled || prevStableKey.current !== stableKey) return;
          }
          if (plan.hostModel !== undefined || plan.effort) {
            if (cancelled || prevStableKey.current !== stableKey) return;
            if ((plan.engine === "omp" || plan.engine === "pi") && plan.hostModel && plan.effort) {
              const recoveryProvider = plan.channelRef?.isPlugin
                ? pluginProviderId(plan.channelRef.id)
                : (plan.channelRef?.id || plan.providerId || "");
              const recoveryPrefix = recoveryProvider ? `${recoveryProvider}/` : "";
              const recoveryBare = recoveryPrefix && plan.hostModel.startsWith(recoveryPrefix)
                ? plan.hostModel.slice(recoveryPrefix.length)
                : plan.hostModel;
              const recoveryEfforts = recoveryProvider
                ? readCachedModelEffortsSync(recoveryProvider, recoveryBare)
                : undefined;
              await updatePiFamilyModelEffort(
                plan.engine,
                plan.channelRef,
                plan.hostModel,
                plan.effort,
                plan.enable1M,
                recoveryEfforts,
              ).catch(() => {});
            }
            await applyModelSelectionToHost({
              engine: plan.engine,
              model: plan.hostModel,
              effort: plan.effort,
              enable1M: plan.enable1M,
              ctx,
              anchor: containerRef.current,
            });
          }
        } catch (err) {
          if (cancelled) return;
          // 静默处理渠道不存在等错误，避免干扰用户
          const errMsg = err instanceof Error ? err.message : String(err);
          if (errMsg.includes("not found")) {
            console.warn(`[model-switcher] 会话渠道 ${plan.providerId} 在 ${plan.engine} 中不存在，已跳过恢复`);
          } else {
            console.warn("[model-switcher] 恢复会话渠道失败:", err);
          }
        }
      })();
      return () => {
        cancelled = true;
      };
    }, [sessionDisplay?.stableKey, sessionDisplay?.sessionId, savedState, ctx]);

    // 新建会话：模型带 plugin_ 前缀时渠道必须是这个插件渠道。宿主发送读的是
    // providers[engine]（全局渠道），与模型不一致就会把渠道 A 的模型发给渠道 B。
    const alignKey = !open && !isHostSelectionSwitching() && sessionDisplay && !sessionDisplay.sessionId &&
      state.activeChannelType === "plugin" && state.selectedProviderId &&
      state.selectedProviderId !== sessionDisplay.selectedProviderId
      ? `${sessionDisplay.stableKey}|${state.selectedProviderId}`
      : null;
    const alignedKey = useRef<string | null>(null);
    useEffect(() => {
      if (!alignKey || alignedKey.current === alignKey || !sessionDisplay) return;
      alignedKey.current = alignKey;
      void applyChannelSelectionToHost({
        engine: sessionDisplay.selectedCli,
        providerId: state.selectedProviderId,
        anchor: containerRef.current,
      }).catch((err) => console.warn("[model-switcher] 对齐新会话渠道失败:", err));
    }, [alignKey]);

    const engineName = CLI_DISPLAY_NAMES[state.selectedCli] || state.selectedCli;
    const bareModel = view.selectedModel ? compactPluginModelLabel(view.selectedModel.replace(/\[1m\]$/i, "")) : "未选择模型";
    const is1M = (state.selectedCli === "claude" || state.selectedCli === "omp" || state.selectedCli === "pi") && state.enable1MContext;
    const displayModel = is1M ? `${bareModel} [1m]` : bareModel;
    const effortText = view.effort || "high";
    const modelIconEngine =
      inferModelEngine(view.selectedModel) || state.selectedCli;
    // 渠道显示名：插件渠道显示名称，系统渠道固定显示"系统渠道"
    const channelName = state.activeChannelType === "plugin"
      ? (state.activeChannelName ||
          state.pluginChannels?.[state.selectedCli]?.find(c => c.id === state.activePluginChannelId)?.name ||
          state.selectedProviderId ||
          "插件渠道")
      : "系统渠道";

    // 动态隐藏紧邻的原生 cliMenu 按钮，实现无缝替代
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      let hidden: HTMLElement | null = null;
      let previousDisplay = "";
      const hideOriginalTrigger = () => {
        const trigger = findBuiltinTriggerButton(el);
        if (!trigger || trigger === hidden) return;
        if (hidden) hidden.style.display = previousDisplay;
        hidden = trigger;
        previousDisplay = trigger.style.display;
        trigger.style.display = "none";
      };

      hideOriginalTrigger();
      // 在异步及 DOM 重新渲染后持续保持隐藏
      const timer = setTimeout(hideOriginalTrigger, 50);
      return () => {
        clearTimeout(timer);
        if (hidden) hidden.style.display = previousDisplay;
      };
    }, []);

    // 未选择模型时禁止直接发送对话（拦截发送键与发送按钮点击）
    useEffect(() => {
      if (!modelRequiredBlocked) {
        setSendBlockedNotice(false);
        if (blockedNoticeTimerRef.current !== null) {
          window.clearTimeout(blockedNoticeTimerRef.current);
          blockedNoticeTimerRef.current = null;
        }
        return;
      }
      const el = containerRef.current;
      if (!el) return;
      return installComposerSendGuard(el, () => {
        setSendBlockedNotice(true);
        if (blockedNoticeTimerRef.current !== null) {
          window.clearTimeout(blockedNoticeTimerRef.current);
        }
        blockedNoticeTimerRef.current = window.setTimeout(() => {
          blockedNoticeTimerRef.current = null;
          setSendBlockedNotice(false);
        }, 2600);
      });
    }, [modelRequiredBlocked]);

    useEffect(() => {
      return () => {
        if (blockedNoticeTimerRef.current !== null) {
          window.clearTimeout(blockedNoticeTimerRef.current);
          blockedNoticeTimerRef.current = null;
        }
      };
    }, []);

    return (
      <div
        ref={containerRef}
        data-ccgui-plugin-model-switcher="true"
        className="relative inline-flex min-w-0 items-center"
      >
        {sendBlockedNotice && !open && (
          <button
            type="button"
            role="status"
            aria-live="polite"
            data-ccgui-plugin-btn="true"
            className="ms-send-blocked-tip"
            title="点击选择模型"
            onClick={() => {
              setSendBlockedNotice(false);
              setOpen(true);
            }}
          >
            {SEND_BLOCKED_TIP}
          </button>
        )}
        <button
          ref={buttonRef}
          type="button"
          data-ccgui-plugin-btn="true"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            setSendBlockedNotice(false);
            setOpen((prev) => !prev);
          }}
          title={`引擎: ${state.selectedCli}\n渠道: ${channelName}\n模型: ${view.selectedModel || '未选择'}\n推理强度: ${effortText}`}
          className={`group flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 outline-none transition-colors hover:bg-background-primary-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring${sendBlockedNotice ? " ms-model-btn-attention" : ""}`}
        >
          {/* 1. CLI 引擎 Logo */}
          <ProjectEngineIcon engine={state.selectedCli} size={16} />
          <span className="flex min-w-0 items-center gap-1 text-body-2-medium whitespace-nowrap text-text-secondary transition-colors duration-150 ease group-hover:text-text-primary">
            <span className="shrink-0 max-md:hidden">{engineName}</span>
            <span aria-hidden className="shrink-0 text-text-tertiary max-md:hidden">
              /
            </span>
            {/* 2. 模型品牌 Logo */}
            <ProjectEngineIcon engine={modelIconEngine} size={14} />
            <span className="max-w-44 truncate max-md:max-w-28">{displayModel}</span>
            <span aria-hidden className="shrink-0 text-text-tertiary max-md:hidden">
              ·
            </span>
            <span className="shrink-0 font-normal max-md:hidden">{effortText}</span>
          </span>
        </button>

        {open && (
          <CliModelFlyoutMenu
            key={sessionDisplay ? JSON.stringify([sessionDisplay.sessionId, sessionDisplay.workspacePath]) : "no-session"}
            ctx={ctx}
            state={view}
            themeManager={themeManager}
            triggerRef={buttonRef}
            onSave={stateStore.save}
            onClose={() => setOpen(false)}
          />
        )}
      </div>
    );
  }

  const disposers: Disposer[] = [
    disposeHostTransport,
    disposeDeferredSelections,
    // 生成中切换的模型/档位延后到本轮结束落地。`usage://done`（SDK 0.3.8 起，
    // 引擎 done 事件透传）不依赖 Fiber 找 store，是权威的回合结束信号。
    ctx.events.on("usage://done", flushDeferredSelectionsFor),
    installCompactModelLabels(),
    (() => {
      try {
        return ctx.theme?.injectCss?.(SEND_GUARD_CSS) ?? (() => {});
      } catch (err) {
        console.warn("[model-switcher] 注入发送拦截样式失败:", err);
        return () => {};
      }
    })(),
    // 注册到输入框工具栏 cliMenu 插槽（宿主 SDK 0.3.11 起，registerComposerSlot
    // 与 registerComposerStatusItem 共享同一权限 ui:composer-status；此前
    // registerComposerSlot 误校验不存在的 ui:composer，导致该插槽在 0.3.9~0.3.10
    // 宿主上无法使用，已在宿主侧修复）。
    ctx.ui.registerComposerSlot({
      slot: "cliMenu",
      key: "model-switcher-slot",
      component: ComposerButton,
      order: 1,
    }),
    // 释放主题管理器
    () => {
      alive = false;
      stateStore.dispose();
      themeManager.dispose();
    },
    // 清理窗口聚焦监听
    () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleWindowFocus);
      }
    },
  ];

  return () => {
    disposers.forEach((dispose) => {
      try {
        dispose();
      } catch (e) {
        console.error("[model-switcher] disposer error:", e);
      }
    });
  };
}
