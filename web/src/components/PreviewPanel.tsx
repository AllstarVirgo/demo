import { AlertTriangle, Loader2, Monitor, RefreshCw, Smartphone, Wand2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type PreviewResult } from "../api";

interface Props {
  projectId: string;
  versionId?: string;
  versionLabel?: string;
  /** Bump to rebuild the preview (e.g. after a run finishes). */
  refreshKey: number;
  busy: boolean;
  onExitVersion: () => void;
  onFix: (report: string) => void;
}

export function PreviewPanel({ projectId, versionId, versionLabel, refreshKey, busy, onExitVersion, onFix }: Props) {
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
  const iframe = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError("");
    setRuntimeErrors([]);
    setAppReady(false);
    setSlow(false);
    api.getPreview(projectId, versionId).then(
      (r) => !cancelled && (setResult(r), setLoading(false)),
      (e: Error) => !cancelled && (setLoadError(e.message), setLoading(false)),
    );
    return () => {
      cancelled = true;
    };
  }, [projectId, versionId, refreshKey, nonce]);

  // Errors reported by the runtime shim injected into the preview.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== iframe.current?.contentWindow) return;
      const d = e.data as { source?: string; type?: string; message?: string; stack?: string };
      if (d?.source !== "atoms-preview") return;
      if (d.type === "ready") {
        setAppReady(true);
        return;
      }
      if (d.type !== "error" && d.type !== "console-error") return;
      const text = [d.message, d.stack].filter(Boolean).join("\n").slice(0, 1500);
      setRuntimeErrors((prev) => (prev.includes(text) || prev.length >= 5 ? prev : [...prev, text]));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const showsApp = !loading && !loadError && !!result && !result.empty;
  useEffect(() => {
    if (!showsApp || appReady) return;
    const t = setTimeout(() => setSlow(true), 12_000);
    return () => clearTimeout(t);
  }, [showsApp, appReady, refreshKey, nonce, versionId]);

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
        {versionId && (
          <span className="version-pill">
            正在查看 {versionLabel}
            <button type="button" onClick={onExitVersion} aria-label="返回最新版本">
              <X size={13} />
            </button>
          </span>
        )}
        <span className="spacer" />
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
          {!versionId && (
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
            key={`${refreshKey}-${nonce}-${versionId ?? ""}`}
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
