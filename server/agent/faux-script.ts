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

const PLAN = `## 目标
做一个带本地保存的计数器，打开页面就能用。

## 核心功能
- 点击 +1 / -1 改变计数
- 刷新页面后数字保留

## 关键决策
- 数据存在浏览器本地 —— 无需登录（默认）
- 单页面，不做多计数器（默认）

## 视觉风格
简洁居中卡片，靛蓝色强调色，不使用生成图片。

## 任务拆分
1. T1 搭建入口与页面布局
2. T2 实现计数与本地保存
3. T3 检查构建

## 不在本次范围
- 多人共享计数`;

export function scriptFauxRun(faux: Faux, input: { userText: string; existingFiles: string[]; agent?: "alex" | "mike" }) {
  if (input.agent === "mike") {
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxText("（离线演示模式）我先把需求整理成计划。"),
          fauxToolCall("submit_plan", { title: "本地保存的计数器", summary: "一个刷新后不丢数据的计数器页面。", markdown: PLAN }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("计划已经整理好，请看一下，没问题就点“批准并开始构建”，也可以直接回复修改意见。")]),
    ]);
    return;
  }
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
