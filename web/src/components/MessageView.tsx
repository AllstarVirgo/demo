import { AlertTriangle, Check, ChevronDown, FileCode2, Flag, GitCommitVertical, Hammer, ListChecks, Loader2, RotateCcw, X } from "lucide-react";
import { useState } from "react";

import { AGENTS, type Block, type ChatMessage, type PlanInfo } from "../../../shared/protocol";
import { splitSuggestions } from "../../../shared/suggestions";
import { Markdown } from "./Markdown";
import { RaceCard, type RaceHandlers } from "./RaceCard";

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
        {block.status === "running" && block.progress && <span className="tool-progress">{block.progress}</span>}
        {block.status === "done" && block.summary && block.name === "check_build" && (
          <span className="tool-summary">{block.summary}</span>
        )}
        {hasDetail && <ChevronDown size={14} className={`tool-chevron${open ? " open" : ""}`} />}
      </button>
      {open && <pre className="tool-error">{block.summary}</pre>}
      {block.name === "generate_image" && block.status === "done" && block.summary?.startsWith("/a/") && (
        <img className="tool-thumb" src={block.summary} alt={block.detail} loading="lazy" />
      )}
    </div>
  );
}

interface VersionHandlers extends RaceHandlers {
  /** Needed by race cards (to load a lane's steps). */
  projectId?: string;
  /** The run this row belongs to is still in progress (a race card streams its lanes). */
  live?: boolean;
  activeVersionId?: string;
  onPreviewVersion?: (versionId: string) => void;
  onRestoreVersion?: (versionId: string, seq: number) => void;
  /** Approve a pending plan (race: build it with several models); undefined while an agent is working. */
  onApprovePlan?: (planId: string, race?: boolean) => void;
  /** How many models a race uses; under two, the plan card offers no race. */
  raceModelCount?: number;
}

function PlanCard({ plan, onApprove, raceModels = 0 }: { plan: PlanInfo; onApprove?: (planId: string, race?: boolean) => void; raceModels?: number }) {
  const [open, setOpen] = useState(plan.status === "pending");
  return (
    <div className={`plan-card${plan.status === "approved" ? " approved" : ""}`}>
      <div className="plan-head">
        <ListChecks size={16} />
        <div className="plan-title">
          <strong>{plan.title}</strong>
          <span>{plan.summary}</span>
        </div>
        {plan.status === "approved" && <span className="plan-badge">已批准</span>}
      </div>
      <button type="button" className="plan-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "收起计划" : "查看完整计划"}
        <ChevronDown size={14} className={`tool-chevron${open ? " open" : ""}`} />
      </button>
      {open && (
        <div className="plan-body">
          <Markdown text={plan.markdown} />
        </div>
      )}
      {plan.status === "pending" && (
        <div className="plan-actions">
          <button type="button" className="primary-btn" disabled={!onApprove} onClick={() => onApprove?.(plan.planId)}>
            <Hammer size={14} /> 批准并开始构建
          </button>
          {raceModels > 1 && (
            <button
              type="button"
              className="ghost-btn"
              disabled={!onApprove}
              onClick={() => onApprove?.(plan.planId, true)}
              title={`${raceModels} 个模型同时按计划构建，评审打分后推荐一个；消耗 ${raceModels} 次生成`}
            >
              <Flag size={14} /> 赛马构建 ×{raceModels}
            </button>
          )}
          <span className="hint">或者直接回复修改意见</span>
        </div>
      )}
    </div>
  );
}

/** A user message, or every assistant row of one run (its steps and its answer). */
export type ChatItem =
  | { type: "user"; key: string; message: ChatMessage }
  | { type: "agent"; key: string; runId: string | null; rows: ChatMessage[] };

/**
 * Groups consecutive assistant rows of the same run. Rows saved before per-turn storage have no
 * run and each stand alone. While `activeRunId` has produced no row yet, an empty group stands in
 * for it so the "working" indicator shows right away.
 */
export function groupChat(messages: ChatMessage[], activeRunId: string | null): ChatItem[] {
  const items: ChatItem[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      items.push({ type: "user", key: m.id, message: m });
      continue;
    }
    const prev = items[items.length - 1];
    if (prev?.type === "agent" && m.runId && prev.runId === m.runId) prev.rows.push(m);
    // Keyed by its first row: one run can appear as several groups when the user interjects.
    else items.push({ type: "agent", key: m.id, runId: m.runId, rows: [m] });
  }
  const last = items[items.length - 1];
  if (activeRunId && !(last?.type === "agent" && last.runId === activeRunId)) {
    items.push({ type: "agent", key: `pending-${activeRunId}-${items.length}`, runId: activeRunId, rows: [] });
  }
  return items;
}

export function UserMessage({ message }: { message: ChatMessage }) {
  const text = message.blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
  return (
    <div className="msg-user">
      <div className="bubble">{text}</div>
    </div>
  );
}

function Suggestions({ rows, onPick }: { rows: ChatMessage[]; onPick: (text: string) => void }) {
  const suggestions = rows.flatMap((r) => r.blocks).flatMap((b) => (b.type === "text" ? splitSuggestions(b.text).suggestions : []));
  if (suggestions.length === 0) return null;
  return (
    <div className="suggestions" aria-label="下一步建议">
      {suggestions.map((s) => (
        <button key={s} type="button" className="suggestion" onClick={() => onPick(s)}>
          {s}
        </button>
      ))}
    </div>
  );
}

function Blocks({ blocks, handlers }: { blocks: Block[]; handlers: VersionHandlers }) {
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.type) {
          case "text": {
            const { text } = splitSuggestions(b.text);
            return text ? <Markdown key={i} text={text} /> : null;
          }
          case "tool":
            return <ToolCard key={b.toolCallId} block={b} />;
          case "version":
            return (
              <div key={i} className={`version-card${handlers.activeVersionId === b.versionId ? " active" : ""}`}>
                <GitCommitVertical size={16} />
                <div className="version-text">
                  <strong>版本 {b.seq}</strong>
                  <span>{b.summary}</span>
                </div>
                <div className="version-actions">
                  <button type="button" className="ghost-btn" onClick={() => handlers.onPreviewVersion?.(b.versionId)} title="预览这个版本">
                    <FileCode2 size={14} /> 预览
                  </button>
                  <button type="button" className="ghost-btn" onClick={() => handlers.onRestoreVersion?.(b.versionId, b.seq)} title="把代码恢复到这个版本">
                    <RotateCcw size={14} /> 恢复
                  </button>
                </div>
              </div>
            );
          case "plan":
            return <PlanCard key={b.planId} plan={b} onApprove={handlers.onApprovePlan} raceModels={handlers.raceModelCount} />;
          case "race": {
            const { type: _t, ...race } = b;
            return (
              <RaceCard
                key={b.raceId}
                projectId={handlers.projectId ?? ""}
                race={race}
                live={!!handlers.live}
                activeLaneId={handlers.activeLaneId}
                onPreviewLane={handlers.onPreviewLane}
                onPickLane={handlers.onPickLane}
                renderSteps={(rows) =>
                  rows.map((r) => (
                    <div key={r.id} className="step">
                      <Blocks blocks={r.blocks} handlers={{}} />
                    </div>
                  ))
                }
              />
            );
          }
          case "error":
            return (
              <div key={i} className="error-card">
                <AlertTriangle size={16} />
                <span>{b.text}</span>
              </div>
            );
        }
      })}
    </>
  );
}

interface AgentRunProps extends VersionHandlers {
  rows: ChatMessage[];
  /** The run is still in progress. */
  live: boolean;
  /** Set on the latest finished run: its next-step suggestions become buttons that send them. */
  onSuggestion?: (text: string) => void;
}

/** One run of the agent: its steps folded under "处理了 N 步", then its answer. */
export function AgentRun({ rows, live, onSuggestion, ...rest }: AgentRunProps) {
  const handlers: VersionHandlers = { ...rest, live };
  const steps = rows.filter((r) => r.kind === "step");
  const answers = rows.filter((r) => r.kind !== "step");
  // Open while the run works so progress is visible; folded once it is done, unless the user chose.
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? live;

  const first = rows[0];
  const agentId = first?.agent ?? "alex";
  const agent = AGENTS[agentId];
  const lastRow = rows[rows.length - 1];
  const lastBlock = lastRow?.blocks[lastRow.blocks.length - 1];
  // A race card shows its own progress.
  const working = live && !(lastRow?.status === "streaming" && lastBlock?.type === "text") && lastBlock?.type !== "race";
  const stopped = rows.some((r) => r.status === "aborted");

  return (
    <div className="msg-agent">
      <div className="agent-head">
        <span className={`avatar avatar-${agentId}`} aria-hidden>
          {agent.name[0]}
        </span>
        <span className="agent-name">{agent.name}</span>
        <span className="agent-role">{agent.role}</span>
        {first && <span className="agent-time">{time(first.createdAt)}</span>}
      </div>
      <div className="agent-body">
        {steps.length > 0 && (
          <div className="steps">
            <button type="button" className="steps-head" aria-expanded={open} onClick={() => setUserOpen(!open)}>
              {live ? `正在处理第 ${steps.length} 步` : `处理了 ${steps.length} 步`}
              <ChevronDown size={14} className={`tool-chevron${open ? " open" : ""}`} />
            </button>
            {open && (
              <div className="steps-body">
                {steps.map((s) => (
                  <div key={s.id} className="step">
                    <Blocks blocks={s.blocks} handlers={handlers} />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {answers.map((a) => (
          <Blocks key={a.id} blocks={a.blocks} handlers={handlers} />
        ))}
        {onSuggestion && !live && <Suggestions rows={answers} onPick={onSuggestion} />}
        {working && (
          <div className="working">
            <span className="dot" /> {agent.name} 正在工作…
          </div>
        )}
        {stopped && <div className="muted-note">已停止</div>}
      </div>
    </div>
  );
}
