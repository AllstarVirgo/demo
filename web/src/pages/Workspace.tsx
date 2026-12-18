import { Code2, Eye, ImageIcon, MessageSquare } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { applyRunEvent, type ChatMessage, messageFromStart, type Mode, type ProjectDetail, type RaceInfo, type RunEvent } from "../../../shared/protocol";
import { api, autoPickSetting, type PreviewTarget, subscribeRun } from "../api";
import { AssetsPanel } from "../components/AssetsPanel";
import { CodePanel } from "../components/CodePanel";
import { Composer } from "../components/Composer";
import { Logo } from "../components/Logo";
import { AgentRun, groupChat, UserMessage } from "../components/MessageView";
import { PreviewPanel } from "../components/PreviewPanel";
import { PublishButton } from "../components/PublishButton";

type Tab = "preview" | "code" | "assets";

export function Workspace({ projectId }: { projectId: string }) {
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notFound, setNotFound] = useState(false);
  const [tab, setTab] = useState<Tab>("preview");
  const [mobileView, setMobileView] = useState<"chat" | "panel">("chat");
  const [previewKey, setPreviewKey] = useState(0);
  const [codeKey, setCodeKey] = useState(0);
  const [assetsKey, setAssetsKey] = useState(0);
  const [mode, setMode] = useState<Mode>("build");
  // A version or a race lane shown in the preview instead of the working copy.
  const [view, setView] = useState<PreviewTarget | null>(null);
  const [race, setRace] = useState(false);
  const [raceModels, setRaceModels] = useState<string[]>([]);
  const [autoPick, setAutoPick] = useState(autoPickSetting.get);
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const load = useCallback(async () => {
    try {
      const d = await api.getProject(projectId);
      setDetail(d);
      setMessages(d.messages);
      setFiles(d.files);
      setRunId(d.activeRunId);
      document.title = `${d.name} · Atoms Demo`;
    } catch (e) {
      setNotFound(true);
      setError((e as Error).message);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api.getRaceConfig().then((r) => setRaceModels(r.models.map((m) => m.name)), () => {});
  }, []);

  // Follow the active run's event stream.
  useEffect(() => {
    if (!runId) return;
    // Each model turn is its own row: events apply to the row opened last, until it is finished.
    let currentId: string | null = null;
    let lastRace: RaceInfo | null = null;
    const onEvent = (ev: RunEvent) => {
      if (ev.type === "message_started") {
        // The stream replays from the start, so rebuild the row from scratch.
        currentId = ev.messageId;
        const fresh = messageFromStart(ev);
        setMessages((ms) => (ms.some((m) => m.id === fresh.id) ? ms.map((m) => (m.id === fresh.id ? fresh : m)) : [...ms, fresh]));
        return;
      }
      if (ev.type === "user_message") {
        // Sent while the run was working (by this tab or another one); add it once.
        const m = ev.message;
        setMessages((ms) => (ms.some((x) => x.id === m.id) ? ms : [...ms, m]));
        return;
      }
      if (ev.type === "asset_created") {
        setAssetsKey((k) => k + 1);
        return;
      }
      if (ev.type === "files_changed") {
        setFiles((fs) => [...new Set([...fs, ...ev.paths])].sort());
        setCodeKey((k) => k + 1);
      }
      if (ev.type === "race_updated") lastRace = ev.race;
      const target = currentId;
      setMessages((ms) => ms.map((m) => (m.id === target ? applyRunEvent(m, ev) : m)));
      if (ev.type === "message_finished") currentId = null;
      if (ev.type === "run_finished") {
        setRunId(null);
        // After a race, show the recommended lane so the user can compare before picking.
        const best = lastRace?.lanes.find((l) => l.laneId === lastRace?.recommendedLaneId && !lastRace?.pickedLaneId);
        setView(best ? { kind: "lane", id: best.laneId, label: `${best.modelName} 的方案` } : null);
        setPreviewKey((k) => k + 1);
        setCodeKey((k) => k + 1);
        void load();
      }
    };
    return subscribeRun(runId, { onEvent, onGone: () => void load() });
  }, [runId, load]);

  // Keep the chat scrolled to the bottom unless the user scrolled up to read.
  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const send = async (text: string) => {
    setError("");
    try {
      const r = await api.sendMessage(projectId, text, mode, race && mode === "build" ? { autoPick } : undefined);
      // A race costs a run per model: it is chosen per request, not left on.
      setRace(false);
      stickToBottom.current = true;
      setMessages((ms) => (ms.some((m) => m.id === r.userMessage.id) ? ms : [...ms, r.userMessage]));
      if (!r.queued) setRunId(r.runId);
      setMobileView("chat");
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const approvePlan = async (planId: string, withRace = false) => {
    setError("");
    try {
      const r = await api.approvePlan(projectId, planId, withRace ? { autoPick } : undefined);
      stickToBottom.current = true;
      // The card switches to "approved"; reload the row from the server state.
      setMessages((ms) => [
        ...ms.map((m) => ({ ...m, blocks: m.blocks.map((b) => (b.type === "plan" && b.planId === planId ? { ...b, status: "approved" as const } : b)) })),
        r.userMessage,
      ]);
      setMode("build");
      setRunId(r.runId);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const pickLane = async (raceId: string, laneId: string) => {
    setError("");
    try {
      await api.pickLane(projectId, raceId, laneId);
      setView(null);
      setPreviewKey((k) => k + 1);
      setCodeKey((k) => k + 1);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const restore = async (versionId: string, seq: number) => {
    if (!confirm(`把代码恢复到版本 ${seq}？当前未保存为版本的改动会丢失。`)) return;
    try {
      await api.restoreVersion(projectId, versionId);
      setView(null);
      setPreviewKey((k) => k + 1);
      setCodeKey((k) => k + 1);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (notFound) {
    return (
      <div className="center-page">
        <p>{error || "项目不存在"}</p>
        <Logo />
      </div>
    );
  }

  const running = runId !== null;
  // While a race runs, messages wait: there is no single agent to pass them to.
  const racing = running && messages.some((m) => m.runId === runId && m.blocks.some((b) => b.type === "race"));

  return (
    <div className={`workspace show-${mobileView}`}>
      <aside className="chat">
        <header className="chat-header">
          <Logo compact />
          <h1 title={detail?.name}>{detail?.name ?? "加载中…"}</h1>
          <div className="mobile-switch">
            <button type="button" className="icon-btn" onClick={() => setMobileView("panel")} aria-label="查看预览">
              <Eye size={16} />
            </button>
          </div>
        </header>
        <div
          className="messages"
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          {groupChat(messages, runId).map((item, i, items) =>
            item.type === "user" ? (
              <UserMessage key={item.key} message={item.message} />
            ) : (
              <AgentRun
                key={item.key}
                rows={item.rows}
                // A run split by an interjected message is live only in its latest group.
                live={item.runId !== null && item.runId === runId && !items.slice(i + 1).some((x) => x.type === "agent" && x.runId === runId)}
                // Next-step buttons only under the latest reply, once Alex is done.
                onSuggestion={!running && i === items.length - 1 ? (s) => void send(s) : undefined}
                onApprovePlan={running ? undefined : (planId, withRace) => void approvePlan(planId, withRace)}
                raceModelCount={raceModels.length}
                projectId={projectId}
                activeVersionId={view?.kind === "version" ? view.id : undefined}
                activeLaneId={view?.kind === "lane" ? view.id : undefined}
                onPreviewVersion={(id) => {
                  const v = detail?.versions.find((x) => x.id === id);
                  setView({ kind: "version", id, label: `版本 ${v?.seq ?? ""}` });
                  setTab("preview");
                  setMobileView("panel");
                }}
                onPreviewLane={(id, label) => {
                  setView({ kind: "lane", id, label });
                  setTab("preview");
                  setMobileView("panel");
                }}
                onPickLane={running ? undefined : pickLane}
                onRestoreVersion={restore}
              />
            ),
          )}
        </div>
        <div className="chat-input">
          {error && <p className="form-error">{error}</p>}
          <Composer
            placeholder={
              racing
                ? "赛马进行中，可以随时停止"
                : running
                  ? "正在工作，可以补充要求或随时停止"
                  : mode === "plan"
                    ? "告诉 Mike 你想做什么，他会先出计划"
                    : race
                      ? `告诉 Alex 你想怎么改，${raceModels.length} 个模型会同时做`
                      : "告诉 Alex 你想怎么改"
            }
            running={running}
            disabled={racing}
            runningHint={racing ? "选定方案后再继续修改" : undefined}
            mode={mode}
            onModeChange={setMode}
            race={race}
            onRaceChange={setRace}
            raceModels={raceModels}
            autoPick={autoPick}
            onAutoPickChange={(on) => {
              autoPickSetting.set(on);
              setAutoPick(on);
            }}
            onSend={send}
            onStop={() => runId && void api.abortRun(runId)}
          />
        </div>
      </aside>

      <main className="panel">
        <div className="panel-tabs">
          <button type="button" className="mobile-back icon-btn" onClick={() => setMobileView("chat")} aria-label="返回对话">
            <MessageSquare size={16} />
          </button>
          <div className="tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === "preview"} className={tab === "preview" ? "on" : ""} onClick={() => setTab("preview")}>
              <Eye size={15} /> 预览
            </button>
            <button type="button" role="tab" aria-selected={tab === "code"} className={tab === "code" ? "on" : ""} onClick={() => setTab("code")}>
              <Code2 size={15} /> 代码
            </button>
            <button type="button" role="tab" aria-selected={tab === "assets"} className={tab === "assets" ? "on" : ""} onClick={() => setTab("assets")}>
              <ImageIcon size={15} /> 素材
            </button>
          </div>
          {running && (
            <span className="run-pill">
              <span className="dot" /> 生成中
            </span>
          )}
          <span className="spacer" />
          <PublishButton projectId={projectId} disabled={running || files.length === 0} refreshKey={previewKey} />
        </div>
        <div className="panel-body">
          {tab === "preview" ? (
            <PreviewPanel
              projectId={projectId}
              target={view ?? undefined}
              refreshKey={previewKey}
              busy={running}
              onExitVersion={() => setView(null)}
              onFix={(report) => void send(report)}
            />
          ) : tab === "code" ? (
            <CodePanel projectId={projectId} files={files} refreshKey={codeKey} />
          ) : (
            <AssetsPanel projectId={projectId} refreshKey={assetsKey} />
          )}
        </div>
      </main>
    </div>
  );
}
