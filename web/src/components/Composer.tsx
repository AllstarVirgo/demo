import { ArrowUp, Flag, Hammer, ListChecks, Square } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { Mode } from "../../../shared/protocol";

interface Props {
  placeholder: string;
  running?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  large?: boolean;
  onSend: (text: string) => void | Promise<void>;
  onStop?: () => void;
  /** Lets a parent pre-fill the box (e.g. suggestion chips). */
  value?: string;
  onValueChange?: (v: string) => void;
  /** Build (Alex codes directly) or Plan (Mike writes a plan first). Hidden when not given. */
  mode?: Mode;
  onModeChange?: (m: Mode) => void;
  /** Race mode: several models build in parallel. Offered in build mode when `raceModels` is given. */
  race?: boolean;
  onRaceChange?: (on: boolean) => void;
  raceModels?: string[];
  /** Apply the recommended lane by itself when the race ends. */
  autoPick?: boolean;
  onAutoPickChange?: (on: boolean) => void;
  /** Shown in place of the usual hint while a race runs (messages wait until a lane is picked). */
  runningHint?: string;
}

function ModeSwitch({ mode, onChange }: { mode: Mode; onChange: (m: Mode) => void }) {
  return (
    <div className="mode-switch" role="radiogroup" aria-label="模式">
      <button type="button" role="radio" aria-checked={mode === "build"} className={mode === "build" ? "on" : ""} onClick={() => onChange("build")} title="Alex 直接写代码">
        <Hammer size={13} /> 构建
      </button>
      <button type="button" role="radio" aria-checked={mode === "plan"} className={mode === "plan" ? "on" : ""} onClick={() => onChange("plan")} title="Mike 先出计划，批准后再构建">
        <ListChecks size={13} /> 规划
      </button>
    </div>
  );
}

function RaceToggle({
  on,
  models,
  onChange,
  autoPick,
  onAutoPickChange,
}: {
  on: boolean;
  models: string[];
  onChange: (on: boolean) => void;
  autoPick?: boolean;
  onAutoPickChange?: (on: boolean) => void;
}) {
  return (
    <>
      <button
        type="button"
        className={`race-toggle${on ? " on" : ""}`}
        aria-pressed={on}
        onClick={() => onChange(!on)}
        title={`赛马：${models.join("、")} 同时构建，自动检查、评审打分后推荐一个。消耗 ${models.length} 次生成。`}
      >
        <Flag size={13} /> 赛马{on ? ` ×${models.length}` : ""}
      </button>
      {on && onAutoPickChange && (
        <label className="auto-pick" title="赛马结束后直接采用推荐方案（之后仍可换成别的方案）">
          <input type="checkbox" checked={!!autoPick} onChange={(e) => onAutoPickChange(e.target.checked)} />
          自动选用
        </label>
      )}
    </>
  );
}

export function Composer({
  placeholder,
  running,
  disabled,
  autoFocus,
  large,
  onSend,
  onStop,
  value,
  onValueChange,
  mode,
  onModeChange,
  race,
  onRaceChange,
  raceModels,
  autoPick,
  onAutoPickChange,
  runningHint,
}: Props) {
  const [inner, setInner] = useState("");
  const text = value ?? inner;
  const setText = onValueChange ?? setInner;
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  // While the agent runs, sending is still allowed: the message is read after its current step.
  const submit = async () => {
    const t = text.trim();
    if (!t || disabled) return;
    setText("");
    await onSend(t);
  };

  return (
    <div className={`composer${large ? " composer-large" : ""}`}>
      <textarea
        ref={ref}
        value={text}
        rows={large ? 3 : 2}
        autoFocus={autoFocus}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // Enter sends; Shift+Enter is a newline; never send while an IME is composing (Chinese input).
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <div className="composer-bar">
        {mode && onModeChange && !running && <ModeSwitch mode={mode} onChange={onModeChange} />}
        {mode === "build" && onRaceChange && raceModels && raceModels.length > 1 && !running && (
          <RaceToggle on={!!race} models={raceModels} onChange={onRaceChange} autoPick={autoPick} onAutoPickChange={onAutoPickChange} />
        )}
        <span className="composer-hint">
          {running ? (runningHint ?? "Enter 发送，Alex 会在当前这步之后看到") : "Enter 发送 · Shift+Enter 换行"}
        </span>
        {running && (
          <button type="button" className="icon-btn stop-btn" onClick={onStop} aria-label="停止" title="停止">
            <Square size={13} fill="currentColor" />
          </button>
        )}
        {running && !text.trim() ? null : (
          <button
            type="button"
            className="icon-btn primary"
            onClick={() => void submit()}
            disabled={!text.trim() || disabled}
            aria-label="发送"
            title="发送"
          >
            <ArrowUp size={18} />
          </button>
        )}
      </div>
    </div>
  );
}
