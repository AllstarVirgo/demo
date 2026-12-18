import { Check, ChevronDown, Eye, Flag, Gavel, Loader2, Minus, Trophy, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { applyRunEvent, type ChatMessage, type LaneQuality, messageFromStart, type RaceInfo, type RaceJudge, type RaceLane, type RunEvent } from "../../../shared/protocol";
import { api, laneScreenshotUrl, subscribeRun } from "../api";

export interface RaceHandlers {
  /** The lane shown in the preview, if any. */
  activeLaneId?: string;
  onPreviewLane?: (laneId: string, label: string) => void;
  /** Apply a lane to the project; undefined while an agent is working. */
  onPickLane?: (raceId: string, laneId: string) => Promise<void>;
}

interface Props extends RaceHandlers {
  projectId: string;
  race: RaceInfo;
  /** The race is still running (its card streams). */
  live: boolean;
  /** Renders a lane's steps (tool cards and narration), like an agent run's. */
  renderSteps: (rows: ChatMessage[]) => ReactNode;
}

/**
 * Follows a running lane's own event stream: what it is doing now, and its steps so far.
 * The stream replays from the start, so the rows are complete even when joining late.
 */
function useLaneStream(runId: string, enabled: boolean) {
  const [rows, setRows] = useState<ChatMessage[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let current: string | null = null;
    const onEvent = (ev: RunEvent) => {
      if (ev.type === "message_started") {
        current = ev.messageId;
        const fresh = messageFromStart(ev);
        setRows((rs) => [...rs.filter((r) => r.id !== fresh.id), fresh]);
        return;
      }
      const target = current;
      setRows((rs) => rs.map((r) => (r.id === target ? applyRunEvent(r, ev) : r)));
      if (ev.type === "message_finished") current = null;
    };
    setRows([]);
    return subscribeRun(runId, { onEvent, onGone: () => {} });
  }, [runId, enabled]);
  return rows;
}

function activity(rows: ChatMessage[]): string {
  const tools = rows.flatMap((r) => r.blocks).filter((b) => b.type === "tool");
  const last = tools.at(-1);
  if (!last) return "正在思考…";
  const now = last.status === "running" ? `${last.label}${last.detail ? ` ${last.detail}` : ""}${last.progress ? ` · ${last.progress}` : ""}` : "";
  return [`${tools.length} 步`, now].filter(Boolean).join(" · ");
}

function CheckChip({ ok, label, detail }: { ok: boolean | null; label: string; detail?: string }) {
  const cls = ok === true ? "ok" : ok === false ? "bad" : "skip";
  return (
    <span className={`check-chip ${cls}`} title={detail ?? (ok === null ? "未检查" : "")}>
      {ok === true ? <Check size={11} /> : ok === false ? <X size={11} /> : <Minus size={11} />}
      {label}
    </span>
  );
}

const CRITERIA: { key: keyof LaneQuality["scores"]; label: string }[] = [
  { key: "requirement", label: "需求" },
  { key: "interaction", label: "交互" },
  { key: "visual", label: "视觉" },
  { key: "code", label: "代码" },
];

function QualityRow({ quality }: { quality: LaneQuality }) {
  return (
    <div className="lane-quality">
      <div className="quality-scores">
        {CRITERIA.map((c) => (
          <span key={c.key} className="quality-score" title={`${c.label}（满分 10）`}>
            {c.label} <b>{quality.scores[c.key]}</b>
          </span>
        ))}
      </div>
      {quality.comment && <div className="quality-comment">{quality.comment}</div>}
    </div>
  );
}

function JudgeLine({ judge, candidates }: { judge: RaceJudge; candidates: number }) {
  if (judge.status === "running") {
    return (
      <div className="judge-line">
        <Loader2 size={13} className="spin" /> 评审模型正在比较 {candidates} 个方案…
      </div>
    );
  }
  if (judge.status === "done") {
    return (
      <div className="judge-line">
        <Gavel size={13} />
        <span>
          评审：{judge.modelName}（{judge.vision ? "看截图和代码" : "读代码"}）{judge.note ? ` —— ${judge.note}` : ""}
        </span>
      </div>
    );
  }
  return judge.note ? (
    <div className={`judge-line${judge.status === "error" ? " warn" : ""}`}>
      <Gavel size={13} /> <span>{judge.note}</span>
    </div>
  ) : null;
}

function LaneRow({
  projectId,
  raceId,
  lane,
  raceLive,
  interrupted,
  recommended,
  picked,
  anyPicked,
  previewing,
  handlers,
  renderSteps,
}: {
  projectId: string;
  raceId: string;
  lane: RaceLane;
  raceLive: boolean;
  interrupted: boolean;
  recommended: boolean;
  picked: boolean;
  anyPicked: boolean;
  previewing: boolean;
  handlers: RaceHandlers;
  renderSteps: (rows: ChatMessage[]) => ReactNode;
}) {
  const running = raceLive && lane.status === "running";
  const liveRows = useLaneStream(lane.runId, running);
  const [open, setOpen] = useState(false);
  const [savedRows, setSavedRows] = useState<ChatMessage[] | null>(null);
  const [picking, setPicking] = useState(false);

  // Once the lane has finished, its steps come from the server (loaded when first opened).
  useEffect(() => {
    if (!open || running || savedRows) return;
    api.getLaneMessages(projectId, raceId, lane.laneId).then(setSavedRows, () => setSavedRows([]));
  }, [open, running, savedRows, projectId, raceId, lane.laneId]);
  const rows = running ? liveRows : (savedRows ?? liveRows);

  const failed = lane.score?.checks.find((c) => c.ok === false);
  const canPick = !raceLive && !picked && (lane.files ?? 0) > 0 && !!handlers.onPickLane;
  const status =
    lane.status === "running"
      ? interrupted
        ? "已中断"
        : activity(liveRows)
      : lane.status === "scoring"
        ? "正在检查：构建、依赖、浏览器渲染…"
        : lane.status === "aborted"
          ? "已停止"
          : null;

  return (
    <div className={`lane${picked ? " picked" : ""}${previewing ? " previewing" : ""}`}>
      <div className="lane-head">
        <span className="lane-model">{lane.modelName}</span>
        {recommended && (
          <span className="lane-badge recommend">
            <Trophy size={11} /> 推荐
          </span>
        )}
        {picked && <span className="lane-badge picked">已选用</span>}
        <span className="spacer" />
        {lane.quality && (
          <span className="lane-score quality" title="评审给出的质量分（满分 100）">
            质量 {lane.quality.total}
          </span>
        )}
        {lane.score && (
          <span className={`lane-score${lane.score.passed ? " passed" : ""}`} title="可用性得分（满分 100）：运行完成、构建、依赖加载、浏览器渲染">
            {lane.quality ? "可用 " : ""}
            {lane.score.total}
          </span>
        )}
        {(lane.status === "running" || lane.status === "scoring") && !interrupted && <Loader2 size={14} className="spin" />}
      </div>

      <div className={`lane-body${lane.hasScreenshot ? " with-shot" : ""}`}>
        <div className="lane-main">
          {status && <div className="lane-status">{status}</div>}
          {lane.score && (
            <div className="lane-checks">
              {lane.score.checks.map((c) => (
                <CheckChip key={c.key} ok={c.ok} label={c.label} detail={c.detail} />
              ))}
            </div>
          )}
          {failed?.detail && <div className="lane-problem">{failed.detail}</div>}
          {lane.quality && <QualityRow quality={lane.quality} />}
          {lane.status !== "running" && lane.status !== "scoring" && (
            <div className="lane-meta">
              {lane.seconds !== undefined && <span>{lane.seconds} 秒</span>}
              {lane.toolCalls !== undefined && (
                <span>
                  {lane.toolCalls} 次工具调用{lane.failedToolCalls ? `（${lane.failedToolCalls} 次失败）` : ""}
                </span>
              )}
              {lane.files !== undefined && <span>{lane.files} 个文件</span>}
            </div>
          )}
        </div>
        {lane.hasScreenshot && (
          <button
            type="button"
            className="lane-shot"
            title="渲染检查时的截图，点击在右侧预览"
            disabled={!handlers.onPreviewLane}
            onClick={() => handlers.onPreviewLane?.(lane.laneId, `${lane.modelName} 的方案`)}
          >
            <img src={laneScreenshotUrl(projectId, raceId, lane.laneId)} alt={`${lane.modelName} 的方案截图`} loading="lazy" />
          </button>
        )}
      </div>
      <div className="lane-actions">
        <button type="button" className="ghost-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          步骤 <ChevronDown size={13} className={`tool-chevron${open ? " open" : ""}`} />
        </button>
        <button
          type="button"
          className="ghost-btn"
          disabled={!handlers.onPreviewLane || (!running && (lane.files ?? 0) === 0)}
          onClick={() => handlers.onPreviewLane?.(lane.laneId, `${lane.modelName} 的方案`)}
        >
          <Eye size={13} /> 预览
        </button>
        {canPick && (
          <button
            type="button"
            className={recommended && !anyPicked ? "primary-btn small" : "ghost-btn"}
            disabled={picking}
            onClick={async () => {
              setPicking(true);
              try {
                await handlers.onPickLane!(raceId, lane.laneId);
              } finally {
                setPicking(false);
              }
            }}
          >
            {picking ? <Loader2 size={13} className="spin" /> : <Check size={13} />} {anyPicked ? "换成这个" : "选用"}
          </button>
        )}
      </div>
      {open && <div className="lane-steps">{rows.length ? renderSteps(rows) : <span className="muted">还没有步骤</span>}</div>}
    </div>
  );
}

/** A race: one lane per model, each with its live progress, checks and score. */
export function RaceCard({ projectId, race, live, renderSteps, ...handlers }: Props) {
  const interrupted = !live && race.status === "running";
  const raceLive = live && race.status === "running";
  const finished = race.lanes.filter((l) => l.status !== "running" && l.status !== "scoring").length;
  const candidates = race.lanes.filter((l) => l.score?.checks.find((c) => c.key === "build")?.ok).length;
  const title = raceLive
    ? race.judge?.status === "running"
      ? "全部完成，正在评审"
      : `${race.lanes.length} 个模型同时构建中（${finished}/${race.lanes.length} 完成）`
    : interrupted
      ? "赛马被中断了"
      : race.status === "aborted"
        ? "赛马已停止"
        : race.pickedLaneId
          ? race.autoPick && race.pickedLaneId === race.recommendedLaneId
            ? "赛马结束，已自动选用推荐方案"
            : "赛马结束，已选用方案"
          : race.recommendedLaneId
            ? "赛马结束：预览对比后选一个方案"
            : "赛马结束：没有可用的方案";

  return (
    <div className="race-card">
      <div className="race-head">
        <Flag size={15} />
        <strong>{title}</strong>
      </div>
      {race.judge && !interrupted && <JudgeLine judge={race.judge} candidates={candidates} />}
      <div className="race-lanes">
        {race.lanes.map((lane) => (
          <LaneRow
            key={lane.laneId}
            projectId={projectId}
            raceId={race.raceId}
            lane={lane}
            raceLive={raceLive}
            interrupted={interrupted}
            recommended={lane.laneId === race.recommendedLaneId}
            picked={lane.laneId === race.pickedLaneId}
            anyPicked={!!race.pickedLaneId}
            previewing={lane.laneId === handlers.activeLaneId}
            handlers={handlers}
            renderSteps={renderSteps}
          />
        ))}
      </div>
      {!raceLive && !interrupted && race.recommendedLaneId && !race.pickedLaneId && (
        <p className="race-hint">
          推荐顺序：先看是否可用（运行、构建、依赖、浏览器渲染），再看评审的质量分。评审也会看走眼，最好在预览里亲自比较。
        </p>
      )}
    </div>
  );
}
