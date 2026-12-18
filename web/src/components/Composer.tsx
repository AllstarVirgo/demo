import { ArrowUp, Square } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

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
}

export function Composer({ placeholder, running, disabled, autoFocus, large, onSend, onStop, value, onValueChange }: Props) {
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
        <span className="composer-hint">{running ? "Enter 发送，Alex 会在当前这步之后看到" : "Enter 发送 · Shift+Enter 换行"}</span>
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
