// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as realReact from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { initReact } from "../react-context";
import { CliModelFlyoutMenu } from "./CliModelFlyoutMenu";
import { DEFAULT_STATE } from "../constants";
import { hydrateModelEfforts, recordModelEfforts } from "../model-metadata";
import type { PluginContext } from "../ccgui-plugin";
import type { PluginState } from "../types";

const mocks = vi.hoisted(() => ({
  applyModelSelectionToHost: vi.fn(),
  applyChannelSelectionToHost: vi.fn(),
  applyCustomPluginChannelToEngine: vi.fn(),
  ensurePiFamilyModelConfigured: vi.fn(),
  updatePiFamilyModelEffort: vi.fn(),
  getSystemProviderChannels: vi.fn(),
  fetchModelsFromProvider: vi.fn(),
  onSave: vi.fn(),
  getDeferredSelectionFor: vi.fn<(...args: unknown[]) => { model?: string; effort?: string } | null>(() => null),
}));

vi.mock("../sync-host", () => ({
  applyModelSelectionToHost: mocks.applyModelSelectionToHost,
  applyChannelSelectionToHost: mocks.applyChannelSelectionToHost,
  beginHostSelectionSwitch: vi.fn(),
  endHostSelectionSwitch: vi.fn(),
  retargetHostEngine: vi.fn(),
  hostSessionSelectionError: vi.fn(() => null),
  captureHostSessionGuard: vi.fn(() => () => {}),
  SESSION_CHANGED_MESSAGE: "当前会话已变化，已停止后续操作，请在目标会话重试",
  findBuiltinTriggerButton: vi.fn(() => null),
  findHostChatStoreForTrigger: vi.fn(() => null),
  getHostCliMenuProps: vi.fn(() => null),
  getTimelineLastUsed: vi.fn(() => null),
  getDeferredSelectionFor: mocks.getDeferredSelectionFor,
  subscribeDeferredSelections: vi.fn(() => () => {}),
  normalizeEffort: (v: unknown) => (typeof v === "string" ? v : undefined),
  repairLegacyHostModel: vi.fn(),
}));

vi.mock("../system-bridge", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getSystemEngines: vi.fn(async () => [{ id: "omp", label: "OMP", available: true, enabled: true }]),
    peekSystemEngines: vi.fn(() => [{ id: "omp", label: "OMP", available: true, enabled: true }]),
    optimisticSystemEngines: vi.fn(() => [{ id: "omp", label: "OMP", available: true, enabled: true }]),
    getSystemProviderChannels: mocks.getSystemProviderChannels,
    applyCustomPluginChannelToEngine: mocks.applyCustomPluginChannelToEngine,
    deleteCustomPluginChannel: vi.fn(async () => {}),
    deleteHostProviderChannel: vi.fn(async () => {}),
    ensurePiFamilyModelConfigured: mocks.ensurePiFamilyModelConfigured,
    removePiFamilyModelFromConfig: vi.fn(async () => false),
    readPiFamilyModelMetadata: vi.fn(async () => null),
    updatePiFamilyModelMetadata: vi.fn(async () => null),
    clearPiFamilyModelMetadata: vi.fn(async () => false),
    updatePiFamilyModelEffort: mocks.updatePiFamilyModelEffort,
    peekNativeCatalog: vi.fn(() => null),
    invalidateNativeCatalogCache: vi.fn(),
    readEnableEffortLevel: vi.fn(async () => false),
  };
});

vi.mock("../api", () => ({
  fetchModelsFromProvider: mocks.fetchModelsFromProvider,
  loadNativeChannelModels: vi.fn(async () => ({ models: [], authoritative: false })),
}));

vi.mock("../host-transport", () => ({
  invokeHost: vi.fn(async () => ({})),
  enqueueSerial: (_key: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock("../model-context-override", () => ({
  readModelContextOverride: vi.fn(async () => undefined),
  writeModelContextOverride: vi.fn(async () => {}),
  clearModelContextOverride: vi.fn(async () => {}),
  clearChannelContextOverrides: vi.fn(async () => {}),
}));

vi.mock("../session-display", () => {
  const stableDisplay = {
    sessionKey: '["omp",null,"/ws",false]',
    stableKey: '["omp",null,"/ws"]',
    workspacePath: "/ws",
    sessionId: null,
    selectedCli: "omp" as const,
    selectedModel: "plugin_model-switcher_chA/model-a1",
    effort: "high" as const,
    enable1MContext: false,
    selectedProviderId: "plugin_model-switcher_chA",
  };
  return {
    useSessionDisplay: () => stableDisplay,
    withSessionDisplay: (state: PluginState) => state,
  };
});

initReact(realReact as unknown as Parameters<typeof initReact>[0]);
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  configurable: true,
  value: true,
});

const ctx = {
  storage: { get: vi.fn(), set: vi.fn() },
  theme: { injectCss: vi.fn(() => () => {}) },
} as unknown as PluginContext;

function makeInitialState(): PluginState {
  return {
    ...DEFAULT_STATE,
    selectedCli: "omp",
    selectedProviderId: "plugin_model-switcher_chA",
    selectedModel: "model-a1",
    activeChannelType: "plugin",
    activePluginChannelId: "chA",
    activeChannelName: "渠道 A",
    pluginChannels: {
      omp: [
        { id: "chA", name: "渠道 A", baseUrl: "https://a.example/v1", apiKey: "ka", api: "openai-completions" },
        { id: "chB", name: "渠道 B", baseUrl: "https://b.example/v1", apiKey: "kb", api: "openai-completions" },
      ],
    },
    customModels: {
      "omp:chA": ["model-a1", "model-a2"],
      "omp:chB": ["model-b1", "model-b2"],
    },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** 固定微任务轮次在并行测试负载下会偶发不足，落盘断言改用 vi.waitFor 轮询。 */
async function expectModelCommitted(model: string) {
  await vi.waitFor(() => {
    expect(mocks.applyModelSelectionToHost).toHaveBeenCalledWith(
      expect.objectContaining({ engine: "omp", model }),
    );
  }, { timeout: 3_000 });
}

describe("CliModelFlyoutMenu 单次点击选模型回归", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = "";
    mocks.applyModelSelectionToHost.mockResolvedValue(undefined);
    mocks.applyChannelSelectionToHost.mockResolvedValue(undefined);
    mocks.applyCustomPluginChannelToEngine.mockResolvedValue(undefined);
    mocks.ensurePiFamilyModelConfigured.mockResolvedValue(undefined);
    mocks.updatePiFamilyModelEffort.mockResolvedValue(undefined);
    mocks.getSystemProviderChannels.mockResolvedValue({ current: "plugin_model-switcher_chA", channels: [] });
    mocks.fetchModelsFromProvider.mockResolvedValue(["model-a1", "model-a2"]);
    mocks.onSave.mockResolvedValue(undefined);
  });

  it("切换渠道尚未落盘时点击新渠道模型，只需点一次即可排队自动生效", async () => {
    const channelGate = deferred<void>();
    mocks.applyChannelSelectionToHost.mockImplementationOnce(() => channelGate.promise);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        realReact.createElement(CliModelFlyoutMenu, {
          ctx,
          state: makeInitialState(),
          triggerRef: { current: null },
          onSave: mocks.onSave,
          onClose: vi.fn(),
        }),
      );
    });
    await flushMicrotasks();

    // 1. 点击切换到渠道 B（applyChannelSelectionToHost 故意悬停在 channelGate）
    const channelBBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("渠道 B"),
    );
    expect(channelBBtn).toBeDefined();
    await act(async () => {
      channelBBtn!.click();
    });

    // 2. 渠道切换尚在 IPC 途中，用户立刻点击新渠道下的 model-b1（只点一次）
    const modelB1Btn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("model-b1"),
    );
    expect(modelB1Btn).toBeDefined();
    await act(async () => {
      modelB1Btn!.click();
    });

    // 乐观高亮应立即切到 model-b1
    expect(modelB1Btn!.getAttribute("aria-pressed")).toBe("true");

    // 3. 放行渠道切换，排队的 model-b1 应自动提交到宿主，无需点第二次
    channelGate.resolve();
    await expectModelCommitted("plugin_model-switcher_chB/model-b1");

    await act(async () => {
      root.unmount();
    });
  });

  it("搜索框自动拉取模型进行中（fetchingModels=true）时点击自选模型，只需点一次即可生效", async () => {
    const fetchGate = deferred<string[]>();
    mocks.fetchModelsFromProvider.mockImplementationOnce(() => fetchGate.promise);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        realReact.createElement(CliModelFlyoutMenu, {
          ctx,
          state: makeInitialState(),
          triggerRef: { current: null },
          onSave: mocks.onSave,
          onClose: vi.fn(),
        }),
      );
    });
    await flushMicrotasks();

    // 聚焦搜索框触发远端拉取模型（fetchingModels=true）
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索或选择模型"]');
    expect(searchInput).not.toBeNull();
    await act(async () => {
      searchInput!.dispatchEvent(new FocusEvent("focus", { bubbles: true }));
    });

    // 拉取尚未返回时直接点自选模型 model-a2（只点一次）
    const modelA2Btn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("model-a2"),
    );
    expect(modelA2Btn).toBeDefined();
    await act(async () => {
      modelA2Btn!.click();
    });
    await flushMicrotasks();

    expect(mocks.applyModelSelectionToHost).toHaveBeenCalledWith(
      expect.objectContaining({
        engine: "omp",
        model: "plugin_model-switcher_chA/model-a2",
      }),
    );

    fetchGate.resolve(["model-a1", "model-a2"]);
    await flushMicrotasks();
    await act(async () => {
      root.unmount();
    });
  });

  it("已缓存的推理强度在模型切换首帧即覆盖默认 low~ultra", async () => {
    const effortsCtx = {
      storage: {
        get: vi.fn(async (key: string) =>
          key === "model-efforts"
            ? {
                "model-metadata:plugin_model-switcher_chA:model-a1": ["low", "high"],
                "model-metadata:plugin_model-switcher_chA:model-a2": ["low", "medium", "high"],
              }
            : null,
        ),
        set: vi.fn(async () => {}),
      },
    } as unknown as PluginContext;
    await hydrateModelEfforts(effortsCtx);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          realReact.createElement(CliModelFlyoutMenu, {
            ctx,
            state: { ...makeInitialState(), effort: "ultra" },
            triggerRef: { current: null },
            onSave: mocks.onSave,
            onClose: vi.fn(),
          }),
        );
      });

      // 首帧即严格按 ["low","high"] 渲染 2 档（不再把不支持的 ultra 塞回滑块）
      const range = container.querySelector<HTMLInputElement>('input[type="range"]');
      expect(range?.max).toBe("1");
      expect(container.querySelector("output")?.textContent).toBe("high");

      // 切换到支持 ["low","medium","high"] 的 model-a2 时，自动把 ultra 收敛为 high 提交
      const modelA2Btn = Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("model-a2"),
      );
      expect(modelA2Btn).toBeDefined();
      await act(async () => {
        modelA2Btn!.click();
      });
      await flushMicrotasks();

      expect(container.querySelector<HTMLInputElement>('input[type="range"]')?.max).toBe("2");
      expect(mocks.applyModelSelectionToHost).toHaveBeenCalledWith(
        expect.objectContaining({
          engine: "omp",
          model: "plugin_model-switcher_chA/model-a2",
          effort: "high",
        }),
      );
      expect(mocks.updatePiFamilyModelEffort).toHaveBeenCalledWith(
        "omp",
        expect.anything(),
        "model-a2",
        "high",
        false,
        ["low", "medium", "high"],
      );
    } finally {
      await recordModelEfforts(effortsCtx, "plugin_model-switcher_chA", "model-a1", null);
      await recordModelEfforts(effortsCtx, "plugin_model-switcher_chA", "model-a2", null);
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("前一次模型提交仍在 IPC 途中时快速点击另一个模型，只点一次即按最终选择落盘", async () => {
    const firstModelGate = deferred<void>();
    mocks.applyModelSelectionToHost
      .mockImplementationOnce(() => firstModelGate.promise)
      .mockResolvedValueOnce(undefined);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        realReact.createElement(CliModelFlyoutMenu, {
          ctx,
          state: makeInitialState(),
          triggerRef: { current: null },
          onSave: mocks.onSave,
          onClose: vi.fn(),
        }),
      );
    });
    await flushMicrotasks();

    const findModelBtn = (name: string) =>
      Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes(name));

    // 先点 model-a2（挂起在 firstModelGate），未等落盘立刻点 model-a1
    await act(async () => {
      findModelBtn("model-a2")!.click();
    });
    await act(async () => {
      findModelBtn("model-a1")!.click();
    });

    firstModelGate.resolve();
    await flushMicrotasks(10);

    const calledModels = mocks.applyModelSelectionToHost.mock.calls.map((c) => c[0]?.model);
    expect(calledModels).toEqual([
      "plugin_model-switcher_chA/model-a2",
      "plugin_model-switcher_chA/model-a1",
    ]);

    await act(async () => {
      root.unmount();
    });
  });

  it("生成中切换推理档位并关闭后再次打开弹窗，保持新档位而不重置回进行中会话的旧档位", async () => {
    mocks.getDeferredSelectionFor.mockReturnValue({ effort: "low" });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      // 模拟再次打开弹窗：即便 sessionDisplay 仍是进行中会话的旧档位（high），
      // 存在待落地档位（low）时，滑块必须选中 low（索引 0）而非被重置回 high
      await act(async () => {
        root.render(
          realReact.createElement(CliModelFlyoutMenu, {
            ctx,
            state: { ...makeInitialState(), effort: "high" },
            triggerRef: { current: null },
            onSave: mocks.onSave,
            onClose: vi.fn(),
          }),
        );
      });
      await flushMicrotasks();

      const slider = container.querySelector<HTMLInputElement>('input[type="range"]');
      expect(slider?.value).toBe("0");
    } finally {
      mocks.getDeferredSelectionFor.mockReturnValue(null);
      await act(async () => {
        root.unmount();
      });
    }
  });
});
