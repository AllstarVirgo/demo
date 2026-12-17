import { AlertTriangle, Check, ChevronDown, FileCode2, GitCommitVertical, Loader2, RotateCcw, X } from "lucide-react";
import { useState } from "react";
import { AGENTS, type Block, type ChatMessage } from "../../../shared/protocol";
import { Markdown } from "./Markdown";

function time(ts: number) {
  return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function ToolCard({ block }: { block: Extract<Block, { type: "tool" }> }) {
  const [open, setOpen] = useState(false);
  const hasDetail = block.status === "error" && !!block.summary;
  return (
    <div className={`tool-card tool-${block.status}`}>
      <button type="button" className="tool-row" onClick={() => hasDetail && setOpen(!open)} disabled={!hasDetail}>
        <span className="tool-status" aria-hidden>
          {block.status === "running" ? (
            <Loader2 size={14} className="spin" />
          ) : block.status === "done" ? (
            <Check size={14} />
          ) : (
            <X size={14} />
          )}
        </span>
        <span className="tool-label">{block.label}</span>
        {block.detail && <span className="tool-detail">{block.detail}</span>}
        {block.status === "done" && block.summary && block.name === "check_build" && (
          <span className="tool-summary">{block.summary}</span>
        )}
        {hasDetail && <ChevronDown size={14} className={`tool-chevron${open ? " open" : ""}`} />}
      </button>
      {open && <pre className="tool-error">{block.summary}</pre>}
    </div>
  );
}

interface Props {
  message: ChatMessage;
  activeVersionId?: string;
  onPreviewVersion?: (versionId: string) => void;
  onRestoreVersion?: (versionId: string, seq: number) => void;
}

export function MessageView({ message, onPreviewVersion, onRestoreVersion, activeVersionId }: Props) {
  if (message.role === "user") {
    const text = message.blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
    return (
      <div className="msg-user">
        <div className="bubble">{text}</div>
      </div>
    );
  }

  const agent = AGENTS[message.agent ?? "alex"];
  const streaming = message.status === "streaming";
  const last = message.blocks[message.blocks.length - 1];
  const working = streaming && (!last || last.type !== "text");

  return (
    <div className="msg-agent">
      <div className="agent-head">
        <span className={`avatar avatar-${message.agent ?? "alex"}`} aria-hidden>
          {agent.name[0]}
        </span>
        <span className="agent-name">{agent.name}</span>
        <span className="agent-role">{agent.role}</span>
        <span className="agent-time">{time(message.createdAt)}</span>
      </div>
      <div className="agent-body">
        {message.blocks.map((b, i) => {
          switch (b.type) {
            case "text":
              return <Markdown key={i} text={b.text} />;
            case "tool":
              return <ToolCard key={b.toolCallId} block={b} />;
            case "version":
              return (
                <div key={i} className={`version-card${activeVersionId === b.versionId ? " active" : ""}`}>
                  <GitCommitVertical size={16} />
                  <div className="version-text">
                    <strong>版本 {b.seq}</strong>
                    <span>{b.summary}</span>
                  </div>
                  <div className="version-actions">
                    <button type="button" className="ghost-btn" onClick={() => onPreviewVersion?.(b.versionId)} title="预览这个版本">
                      <FileCode2 size={14} /> 预览
                    </button>
                    <button type="button" className="ghost-btn" onClick={() => onRestoreVersion?.(b.versionId, b.seq)} title="把代码恢复到这个版本">
                      <RotateCcw size={14} /> 恢复
                    </button>
                  </div>
                </div>
              );
            case "error":
              return (
                <div key={i} className="error-card">
                  <AlertTriangle size={16} />
                  <span>{b.text}</span>
                </div>
              );
          }
        })}
        {working && (
          <div className="working">
            <span className="dot" /> {agent.name} 正在工作…
          </div>
        )}
        {message.status === "aborted" && <div className="muted-note">已停止</div>}
      </div>
    </div>
  );
}
