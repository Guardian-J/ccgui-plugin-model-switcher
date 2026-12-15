// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import * as realReact from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { initReact } from "../react-context";
import { EffortSection } from "./EffortSection";

initReact(realReact as unknown as Parameters<typeof initReact>[0]);
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  configurable: true,
  value: true,
});

function renderEffort(props: Partial<Parameters<typeof EffortSection>[0]> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(realReact.createElement(EffortSection, {
      effort: "high",
      onChange: vi.fn(() => true),
      enable1M: false,
      onToggle1M: vi.fn(),
      ...props,
    }));
  });
  return { host, root };
}

describe("EffortSection 模型推理强度覆盖", () => {
  it("使用查询到的档位覆盖默认 low~ultra", () => {
    const { host, root } = renderEffort({ efforts: ["low", "high", "max"] });
    const range = host.querySelector<HTMLInputElement>('input[type="range"]');
    expect(range?.max).toBe("2");
    expect(host.querySelectorAll(".ms-effort-ticks span")).toHaveLength(3);
    expect(host.querySelector("output")?.textContent).toBe("high");
    act(() => root.unmount());
  });

  it("缺少或无法识别推理强度时回退默认 low~ultra", () => {
    const { host, root } = renderEffort({ efforts: ["none", "minimal"] as unknown as Parameters<typeof EffortSection>[0]["efforts"] });
    const range = host.querySelector<HTMLInputElement>('input[type="range"]');
    expect(range?.max).toBe("5");
    expect(host.querySelectorAll(".ms-effort-ticks span")).toHaveLength(6);
    act(() => root.unmount());
  });

  it("查询结果缺少当前档位时保留当前档位显示，避免滑块位置失真", () => {
    const { host, root } = renderEffort({ effort: "low", efforts: ["high", "max"] });
    const range = host.querySelector<HTMLInputElement>('input[type="range"]');
    expect(range?.max).toBe("2");
    expect(host.querySelector("output")?.textContent).toBe("low");
    act(() => root.unmount());
  });
});
