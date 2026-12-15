import { React, useEffect, useMemo, useRef, useState } from "../react-context";
import { EFFORT_LEVELS, clampEffortToLevels, normalizeEffortLevels, type EffortLevel } from "../types";
import { EffortSlider } from "./EffortSlider";

interface Props {
  engine?: string;
  effort: EffortLevel;
  /** 模型查询到的推理强度档位；为空时回退默认 low~ultra。 */
  efforts?: readonly EffortLevel[];
  onChange: (level: EffortLevel) => boolean | void | Promise<boolean | void>;
  disabled?: boolean;
  enable1M: boolean;
  onToggle1M: (enabled: boolean) => void;
}

function useEffortState(effort: EffortLevel, disabled: boolean, levels: readonly EffortLevel[]) {
  const savedIndex = Math.max(0, levels.indexOf(effort));
  const [preview, setPreview] = useState<number | null>(null);
  const draft = useRef(savedIndex);
  const pointer = useRef<number | null>(null);
  const keyboard = useRef(false);
  const saving = useRef(false);
  const [pending, setPending] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!saving.current && pointer.current === null && !keyboard.current) {
      draft.current = savedIndex;
      setPreview(null);
    }
  }, [savedIndex, levels]);

  return {
    savedIndex,
    preview,
    draft,
    pointer,
    keyboard,
    saving,
    pending,
    saveError,
    setPreview,
    setPending,
    setSaveError,
  };
}

function useMediaQueries() {
  const [reducedMotion, setReducedMotion] = useState(() =>
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false
  );
  const [visible, setVisible] = useState(() => !document.hidden);

  useEffect(() => {
    const updateVisibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!media) return;
    const update = () => setReducedMotion(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  return { reducedMotion, visible };
}

export function EffortSection({
  engine,
  effort,
  efforts,
  onChange,
  disabled = false,
  enable1M,
  onToggle1M,
}: Props) {
  const levels = useMemo<readonly EffortLevel[]>(
    () => normalizeEffortLevels(efforts) ?? EFFORT_LEVELS,
    [efforts],
  );
  const effectiveEffort = clampEffortToLevels(effort, levels);
  const state = useEffortState(effectiveEffort, disabled, levels);
  const { reducedMotion, visible } = useMediaQueries();

  const maxIndex = Math.max(0, levels.length - 1);
  const position = Math.max(0, Math.min(maxIndex, state.preview ?? state.savedIndex));
  const index = Math.round(position);
  const dragging = state.pointer.current !== null;
  const isMax = levels.length > 1 && index === levels.length - 1 && !dragging && !state.keyboard.current && !state.pending;

  const blast = useMemo(() => levels.map(() => ({
    x: -(70 + Math.random() * 130),
    y: (Math.random() - 0.5) * 70,
    rotate: (Math.random() - 0.5) * 720,
    delay: Math.random() * 0.3,
  })), [isMax, levels]);

  const updatePreview = (value: number) => {
    state.draft.current = value;
    state.setPreview(value);
  };

  const cancelPreview = () => {
    state.pointer.current = null;
    state.keyboard.current = false;
    state.draft.current = state.savedIndex;
    state.setPreview(null);
  };

  const commit = async () => {
    if (state.saving.current) return;
    const next = Math.max(0, Math.min(maxIndex, Math.round(state.draft.current)));
    const targetLevel = levels[next];
    if (disabled || !targetLevel || targetLevel === effort) {
      cancelPreview();
      return;
    }
    updatePreview(next);
    state.setSaveError(null);
    state.saving.current = true;
    state.setPending(true);
    try {
      await onChange(targetLevel);
    } catch (error) {
      state.setSaveError(error instanceof Error ? error.message : "推理强度保存失败，请重试");
    } finally {
      state.saving.current = false;
      state.setPending(false);
      state.setPreview(null);
    }
  };

  const is1MSupported = engine === "claude" || engine === "codex" || engine === "omp" || engine === "pi";
  const effective1M = is1MSupported && enable1M;

  return (
    <div className="ms-effort" data-dragging={dragging || state.keyboard.current || undefined}>
      <div className="ms-effort-heading">
        <span className="ms-effort-label">
          推理强度 <output key={levels[index]}>{levels[index]}</output>
        </span>
        <EffortSlider
          levels={levels}
          position={position}
          savedIndex={state.savedIndex}
          disabled={disabled || levels.length <= 1}
          pending={state.pending}
          isMax={isMax}
          reducedMotion={reducedMotion}
          visible={visible}
          blast={blast}
          onUpdatePreview={updatePreview}
          onCommit={commit}
          onCancel={cancelPreview}
          pointerRef={state.pointer}
          keyboardRef={state.keyboard}
          savingRef={state.saving}
          draftRef={state.draft}
        />
        {is1MSupported ? (
          <button
            type="button"
            role="switch"
            aria-label="1M 上下文"
            aria-checked={effective1M}
            disabled={disabled || state.pending}
            title="1M 上下文（需要模型支持）"
            onClick={() => onToggle1M(!effective1M)}
            className="ms-switch-button"
          >
            <span>1M 上下文</span>
            <span aria-hidden className="ms-switch">
              <span />
            </span>
          </button>
        ) : (
          <button
            type="button"
            role="switch"
            aria-label="1M 上下文"
            aria-checked={false}
            disabled={true}
            title="仅 Claude / Codex 支持 1M 上下文扩展（已锁定）"
            className="ms-switch-button"
            style={{ opacity: 0.5, cursor: "not-allowed" }}
          >
            <span>1M 上下文</span>
            <span aria-hidden className="ms-switch">
              <span />
            </span>
          </button>
        )}
      </div>
      {state.saveError && <div role="alert">{state.saveError}</div>}
    </div>
  );
}
