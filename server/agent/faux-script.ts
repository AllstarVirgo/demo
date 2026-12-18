import { fauxAssistantMessage, fauxText, fauxToolCall, type fauxProvider } from "@earendil-works/pi-ai";

// Scripted model responses used when no LLM key is configured (local dev, tests, demos).
// They drive the real agent loop and tools, so only the model itself is fake.

type Faux = ReturnType<typeof fauxProvider>;

const APP = `import { useEffect, useState } from "react";

const KEY = "counter-demo";

export default function App() {
  const [count, setCount] = useState(() => Number(localStorage.getItem(KEY) ?? 0));
  useEffect(() => localStorage.setItem(KEY, String(count)), [count]);
  return (
    <main className="min-h-screen grid place-items-center bg-slate-50">
      <div className="rounded-2xl bg-white p-10 shadow-sm text-center space-y-6">
        <h1 className="text-2xl font-semibold text-slate-800">计数器</h1>
        <p className="text-6xl font-bold tabular-nums text-indigo-600">{count}</p>
        <div className="flex gap-3 justify-center">
          <button className="px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200" onClick={() => setCount((c) => c - 1)}>-1</button>
          <button className="px-4 py-2 rounded-lg bg-indigo-600 text-white hover:bg-indigo-500" onClick={() => setCount((c) => c + 1)}>+1</button>
        </div>
      </div>
    </main>
  );
}
`;

const MAIN = `import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

createRoot(document.getElementById("root")!).render(<App />);
`;

const CSS = `body { margin: 0; font-family: system-ui, -apple-system, "PingFang SC", sans-serif; }\n`;

export function scriptFauxRun(faux: Faux, input: { userText: string; existingFiles: string[] }) {
  const isNew = !input.existingFiles.includes("src/App.tsx");
  if (isNew) {
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxText("（离线演示模式：未配置模型密钥，以下为脚本化回复。）我先搭建一个最小可运行的 React 应用。"),
          fauxToolCall("write_file", { path: "src/main.tsx", content: MAIN }),
          fauxToolCall("write_file", { path: "src/index.css", content: CSS }),
          fauxToolCall("write_file", { path: "src/App.tsx", content: APP }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("文件已写好，检查一下构建。"), fauxToolCall("check_build", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([
        fauxText(
          "构建通过。我做了一个带本地保存的计数器，你可以在右侧预览里点击按钮试试。配置模型密钥后，我会根据你的真实需求生成应用。\n\n<next>把标题改一下</next>\n<next>加一个重置按钮</next>",
        ),
      ]),
    ]);
  } else {
    faux.setResponses([
      fauxAssistantMessage([fauxText("我先看一下当前的 App 组件。"), fauxToolCall("read_file", { path: "src/App.tsx" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxText("把标题改一下。"),
          fauxToolCall("edit_file", { path: "src/App.tsx", old_text: "计数器</h1>", new_text: "计数器 · 已更新</h1>" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("check_build", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("已更新标题，构建通过。（离线演示模式）")]),
    ]);
  }
}
