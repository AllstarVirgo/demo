import { Check, Copy, ExternalLink, Globe, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type PublishStatus } from "../api";

interface Props {
  projectId: string;
  /** Disabled while the agent is working or before there is anything to publish. */
  disabled: boolean;
  /** Bump to re-check whether the published copy is up to date. */
  refreshKey: number;
}

function when(ts: number) {
  return new Date(ts).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function PublishButton({ projectId, disabled, refreshKey }: Props) {
  const [status, setStatus] = useState<PublishStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.getPublish(projectId).then(setStatus, () => setStatus({ published: false }));
  }, [projectId, refreshKey]);

  // Close when clicking outside or pressing Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const act = async (fn: () => Promise<PublishStatus>) => {
    setBusy(true);
    setError("");
    try {
      setStatus(await fn());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const url = status?.published ? `${location.origin}${status.path}` : "";
  const stale = status?.published && !status.upToDate;

  return (
    <div className="publish" ref={root}>
      <button type="button" className={`publish-btn${status?.published ? " live" : ""}`} onClick={() => setOpen(!open)} aria-expanded={open}>
        {status?.published ? <span className={`live-dot${stale ? " stale" : ""}`} /> : <Globe size={15} />}
        {status?.published ? "已发布" : "发布"}
      </button>
      {open && (
        <div className="publish-pop" role="dialog" aria-label="发布">
          {!status?.published ? (
            <>
              <strong>发布应用</strong>
              <p>发布后会得到一个公开链接，任何人打开都能直接使用。每个访问者的数据单独保存，互不可见。</p>
              <button type="button" className="primary-btn" disabled={disabled || busy} onClick={() => void act(() => api.publish(projectId))}>
                {busy ? <Loader2 size={14} className="spin" /> : <Globe size={14} />} 发布
              </button>
              {disabled && <p className="hint">Alex 完成工作后才能发布</p>}
            </>
          ) : (
            <>
              <strong>应用已上线</strong>
              <div className="url-row">
                <input readOnly value={url} aria-label="公开链接" onFocus={(e) => e.currentTarget.select()} />
                <button
                  type="button"
                  className="icon-btn"
                  title="复制链接"
                  aria-label="复制链接"
                  onClick={() => {
                    void navigator.clipboard.writeText(url);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1200);
                  }}
                >
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                </button>
                <a className="icon-btn" href={status.path} target="_blank" rel="noopener" title="在新标签打开" aria-label="在新标签打开">
                  <ExternalLink size={14} />
                </a>
              </div>
              <p className="hint">
                发布于 {when(status.publishedAt)}
                {status.versionSeq ? ` · 版本 ${status.versionSeq}` : ""}
              </p>
              {stale && <p className="stale-note">之后有新的改动还没发布。</p>}
              <div className="publish-actions">
                <button type="button" className="primary-btn" disabled={disabled || busy || !stale} onClick={() => void act(() => api.publish(projectId))}>
                  {busy ? <Loader2 size={14} className="spin" /> : null}
                  {stale ? "更新发布" : "已是最新"}
                </button>
                <button
                  type="button"
                  className="text-btn"
                  disabled={busy}
                  onClick={() => confirm("取消发布后，公开链接将无法访问。确定吗？") && void act(() => api.unpublish(projectId))}
                >
                  取消发布
                </button>
              </div>
            </>
          )}
          {error && <p className="form-error">{error}</p>}
        </div>
      )}
    </div>
  );
}
