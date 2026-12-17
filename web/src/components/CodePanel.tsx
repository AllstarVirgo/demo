import { Check, Copy, FileCode2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";

interface Props {
  projectId: string;
  files: string[];
  /** Bump to reload the open file (its content may have changed). */
  refreshKey: number;
}

export function CodePanel({ projectId, files, refreshKey }: Props) {
  const [selected, setSelected] = useState<string | null>(null);
  const [content, setContent] = useState<string>("");
  const [copied, setCopied] = useState(false);

  const current = selected && files.includes(selected) ? selected : (files.find((f) => f.endsWith("App.tsx")) ?? files[0] ?? null);

  useEffect(() => {
    if (!current) return;
    let cancelled = false;
    api.getFile(projectId, current).then(
      (r) => !cancelled && setContent(r.content),
      () => !cancelled && setContent(""),
    );
    return () => {
      cancelled = true;
    };
  }, [projectId, current, refreshKey]);

  if (files.length === 0) {
    return <div className="preview-empty">还没有文件</div>;
  }

  const lines = content.split("\n");
  return (
    <div className="code">
      <nav className="file-tree" aria-label="文件">
        {files.map((f) => (
          <button key={f} type="button" className={f === current ? "on" : ""} onClick={() => setSelected(f)} title={f}>
            <FileCode2 size={14} />
            <span>{f}</span>
          </button>
        ))}
      </nav>
      <div className="code-view">
        <div className="code-head">
          <span>{current}</span>
          <button
            type="button"
            className="icon-btn"
            title="复制"
            aria-label="复制代码"
            onClick={() => {
              void navigator.clipboard.writeText(content);
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </button>
        </div>
        <pre>
          <code>
            {lines.map((l, i) => (
              <div key={i} className="code-line">
                <span className="ln">{i + 1}</span>
                <span>{l || " "}</span>
              </div>
            ))}
          </code>
        </pre>
      </div>
    </div>
  );
}
