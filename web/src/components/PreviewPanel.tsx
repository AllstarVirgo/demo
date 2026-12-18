import { AlertTriangle, Eraser, Loader2, Monitor, RefreshCw, Smartphone, Wand2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { applyKvOps, injectKvSnapshot, type KvOp } from "../../../shared/kv";
import { api, type PreviewResult, type PreviewTarget } from "../api";
import { createKvSync } from "../kvSync";

interface Props {
  projectId: string;
  /** A version or a race lane to show instead of the working copy. */
  target?: PreviewTarget;
  /** Bump to rebuild the preview (e.g. after a run finishes). */
  refreshKey: number;
  busy: boolean;
  onExitVersion: () => void;
  onFix: (report: string) => void;
}

export function PreviewPanel({ projectId, target, refreshKey, busy, onExitVersion, onFix }: Props) {
  const targetKey = target ? `${target.kind}:${target.id}` : "";
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [runtimeErrors, setRuntimeErrors] = useState<string[]>([]);
  const [device, setDevice] = useState<"desktop" | "mobile">("desktop");
  const [nonce, setNonce] = useState(0);
  // The iframe document arrives instantly, but npm dependencies load from the CDN afterwards;
  // keep a loading state until the app's runtime reports it has loaded.
  const [appReady, setAppReady] = useState(false);
  const [slow, setSlow] = useState(false);
  const [storageError, setStorageError] = useState("");
  const iframe = useRef<HTMLIFrameElement>(null);
  const kv = useMemo(() => createKvSync(projectId, setStorageError), [projectId]);

  // Send what is still queued when the page is hidden or closed, and retry at once when the
  // network comes back. Anything that still does not get through is kept and sent next time.
  useEffect(() => {
    const onHide = () => document.visibilityState === "hidden" && kv.flushNow();
    const onPageHide = () => kv.flushNow();
    const onOnline = () => kv.retryNow();
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("online", onOnline);
    };
  }, [kv]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError("");
    setRuntimeErrors([]);
    setAppReady(false);
    setSlow(false);
    // The app's saved data is injected into the page so localStorage reads stay synchronous.
    // Changes the server has not confirmed yet (a failed save, a tab closed mid-save) go on top.
    Promise.all([api.getPreview(projectId, target), api.getAppData(projectId)]).then(
      ([r, { data }]) => {
        if (cancelled) return;
        setResult(r.ok ? { ...r, html: injectKvSnapshot(r.html, applyKvOps(data, kv.pending())) } : r);
        setLoading(false);
      },
      (e: Error) => !cancelled && (setLoadError(e.message), setLoading(false)),
    );
    return () => {
      cancelled = true;
    };
  }, [projectId, targetKey, refreshKey, nonce]);

  // Errors reported by the runtime shim injected into the preview.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== iframe.current?.contentWindow) return;
      const d = e.data as { source?: string; type?: string; message?: string; stack?: string; op?: KvOp };
      if (d?.source !== "atoms-preview") return;
      if (d.type === "ready") {
        setAppReady(true);
        return;
      }
      if (d.type === "kv" && d.op) {
        kv.push(d.op);
        return;
      }
      if (d.type !== "error" && d.type !== "console-error") return;
      const text = [d.message, d.stack].filter(Boolean).join("\n").slice(0, 1500);
      setRuntimeErrors((prev) => (prev.includes(text) || prev.length >= 5 ? prev : [...prev, text]));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [kv]);

  useEffect(() => {
    if (!storageError) return;
    const t = setTimeout(() => setStorageError(""), 5000);
    return () => clearTimeout(t);
  }, [storageError]);

  const clearData = () => {
    if (!confirm("清空这个应用保存的数据？（只影响你自己的数据，代码不受影响）")) return;
    // Through the outbox, so it lands after any change still waiting to be sent.
    kv.push({ op: "clear" });
    setNonce((n) => n + 1);
  };

  const showsApp = !loading && !loadError && !!result && !result.empty;
  useEffect(() => {
    if (!showsApp || appReady) return;
    const t = setTimeout(() => setSlow(true), 12_000);
    return () => clearTimeout(t);
  }, [showsApp, appReady, refreshKey, nonce, targetKey]);

  const buildErrors = result && !result.ok && !result.empty ? result.errors : [];
  const problems = buildErrors.length ? buildErrors : runtimeErrors;
  const problemKind = buildErrors.length ? "构建失败" : "运行时出错";

  const fix = () => {
    const kind = buildErrors.length ? "构建错误" : "运行时错误";
    onFix(`预览出现了${kind}，请定位原因并修复：\n\n${problems.map((p) => "```\n" + p + "\n```").join("\n")}`);
    setRuntimeErrors([]);
  };

  return (
    <div className="preview">
      <div className="panel-toolbar">
        <div className="segmented" role="group" aria-label="预览尺寸">
          <button type="button" className={device === "desktop" ? "on" : ""} onClick={() => setDevice("desktop")} title="桌面" aria-label="桌面尺寸">
            <Monitor size={15} />
          </button>
          <button type="button" className={device === "mobile" ? "on" : ""} onClick={() => setDevice("mobile")} title="手机" aria-label="手机尺寸">
            <Smartphone size={15} />
          </button>
        </div>
        {target && (
          <span className="version-pill">
            正在查看 {target.label}
            <button type="button" onClick={onExitVersion} aria-label="返回最新版本">
              <X size={13} />
            </button>
          </span>
        )}
        <span className="spacer" />
        {storageError && <span className="storage-error">{storageError}</span>}
        <button type="button" className="icon-btn" onClick={() => void clearData()} title="清空应用数据" aria-label="清空应用数据">
          <Eraser size={15} />
        </button>
        <button type="button" className="icon-btn" onClick={() => setNonce((n) => n + 1)} title="刷新预览" aria-label="刷新预览">
          <RefreshCw size={15} />
        </button>
      </div>

      {problems.length > 0 && !busy && (
        <div className="problem-bar">
          <AlertTriangle size={15} />
          <span>
            {problemKind}：{problems[0]!.split("\n")[0]}
          </span>
          {!target && (
            <button type="button" className="fix-btn" onClick={fix}>
              <Wand2 size={14} /> 让 Alex 修复
            </button>
          )}
        </div>
      )}

      <div className={`preview-stage ${device}`}>
        {loading ? (
          <div className="preview-empty">
            <Loader2 className="spin" size={20} />
          </div>
        ) : loadError ? (
          <div className="preview-empty">{loadError}</div>
        ) : !result || result.empty ? (
          <div className="preview-empty">
            {busy ? (
              <>
                <Loader2 className="spin" size={20} />
                <span>Alex 正在写代码，完成后会显示在这里</span>
              </>
            ) : (
              <span>应用生成后会显示在这里</span>
            )}
          </div>
        ) : (
          <>
          {!appReady && (
            <div className="preview-loading" role="status">
              <Loader2 className="spin" size={20} />
              <span>{slow ? "依赖加载较慢，请稍候…（首次加载图表等大型库可能需要十几秒）" : "正在加载应用…"}</span>
            </div>
          )}
          <iframe
            ref={iframe}
            key={`${refreshKey}-${nonce}-${targetKey}`}
            title="应用预览"
            srcDoc={result.html}
            // No allow-same-origin: generated code runs in an opaque origin and cannot reach our cookies or API.
            sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"
          />
          </>
        )}
      </div>
    </div>
  );
}
