import { Check, Copy, ImageIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { AssetSummary } from "../../../shared/protocol";
import { api } from "../api";

function kb(bytes: number) {
  return bytes < 1_000_000 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** Images Alex generated for this app; each can be referenced by its path. */
export function AssetsPanel({ projectId, refreshKey }: { projectId: string; refreshKey: number }) {
  const [assets, setAssets] = useState<AssetSummary[] | null>(null);
  const [copied, setCopied] = useState("");

  useEffect(() => {
    let cancelled = false;
    api.getAssets(projectId).then(
      (a) => !cancelled && setAssets(a),
      () => !cancelled && setAssets([]),
    );
    return () => {
      cancelled = true;
    };
  }, [projectId, refreshKey]);

  if (assets === null) return <div className="preview-empty">加载中…</div>;
  if (assets.length === 0) {
    return (
      <div className="preview-empty">
        <ImageIcon size={22} />
        <span>还没有素材。需要图片时 Alex 会生成，也可以直接说“给首页加一张插图”。</span>
      </div>
    );
  }

  return (
    <div className="assets">
      {assets.map((a) => (
        <figure key={a.id} className="asset-card">
          <a href={a.path} target="_blank" rel="noopener" className="asset-img">
            <img src={a.path} alt={a.name} loading="lazy" />
          </a>
          <figcaption>
            <div className="asset-row">
              <strong>{a.name}</strong>
              <button
                type="button"
                className="icon-btn"
                title="复制引用路径"
                aria-label={`复制 ${a.name} 的路径`}
                onClick={() => {
                  void navigator.clipboard.writeText(a.path);
                  setCopied(a.id);
                  setTimeout(() => setCopied(""), 1200);
                }}
              >
                {copied === a.id ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>
            <span className="asset-meta">
              {a.width}×{a.height} · {kb(a.size)} · <code>{a.path}</code>
            </span>
            <p className="asset-prompt" title={a.prompt}>
              {a.prompt}
            </p>
          </figcaption>
        </figure>
      ))}
    </div>
  );
}
