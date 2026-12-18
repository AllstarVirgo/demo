# Atoms Demo

一个可用的 [Atoms](https://atoms.dev) 风格 AI 应用构建平台：用一句话描述想要的应用，AI 工程师 Alex 写出多文件的 React 应用并在旁边实时运行；继续对话即可修改，每次修改都会保存为可预览、可回滚的版本，满意后一键发布成公开链接。

> 实现思路、取舍、完成度和扩展计划见 [docs/说明文档.md](docs/说明文档.md)；真实模型评测见 [eval/report.md](eval/report.md)。

## 功能

- **对话式构建**：Alex 用文件工具（读、写、改、删、检查构建）编写应用，每一步实时流式显示；写大文件时卡片会显示"已生成 x KB"。
- **Plan 模式**：切换到"规划"，由 Mike（Team Leader）先产出结构化计划（目标、功能、关键决策及默认假设、视觉风格、任务拆分），批准后 Alex 按计划构建；不满意可直接回复修改意见。
- **实时预览**：多文件 React + TypeScript 应用在服务端用 esbuild 打包，npm 包从 CDN 加载，运行在沙箱 iframe 中；支持桌面 / 手机尺寸。
- **出错自救**：构建错误、运行时错误、依赖加载失败、空白页面都会被捕获，一键"让 Alex 修复"。
- **数据持久化**：生成的应用照常使用 `localStorage`，数据自动保存到服务端，按项目和访问者隔离；刷新、换时间再来数据都在。保存失败会自动重试，没存上的改动先暂存在本机，关页面时立即发出，下次打开会补发。
- **版本**：每次修改生成一个版本，可单独预览或一键恢复。
- **发布**：一键发布为公开链接 `/p/xxxx`，访问者无需登录即可使用，各自的数据互相隔离；发布的是快照，继续修改不影响线上版本，直到"更新发布"。
- **AI 生图与素材库**：需要图片时 Alex 会调用生图模型（主视觉、插图、商品图），素材页签展示所有图片。
- **赛马模式**：打开"赛马"，同一需求由多个模型并行构建，各自在项目副本中工作。结束后两层打分：先做可用性检查（运行、构建、依赖加载，并在服务端无头 Chromium 中实际渲染、截图），再由评审模型对构建成功的方案打质量分（需求覆盖、交互、视觉、代码；有截图时用视觉模型看图）。评审看不到模型名，每轮打乱顺序、多轮取平均。推荐方案可手动选用或"自动选用"，选中的成为新版本，后续修改从它继续；随时可换成另一个。首次构建、追问修改、批准计划后都可以赛马。
- **运行中插话**：Alex 工作时可以继续补充要求，他会在当前这一步之后看到。
- **下一步建议**：每次完成后给出 2～3 个可点击的后续建议。
- **代码浏览**：文件树 + 代码查看与复制。

## 本地运行

需要 Node.js ≥ 22.19。

```bash
npm install
cp .env.example .env.local   # 填入 SILICONFLOW_API_KEY；不填则使用脚本化的离线模型（可完整体验流程）
npm run dev                  # 前端 http://localhost:5173 ，接口 :8787
```

生产模式：`npm run build && npm start`（单个 Node 进程同时提供接口和前端，端口 `PORT`，数据目录 `DATA_DIR`）。

部署：提供了 `Dockerfile`，`/data` 需要挂持久磁盘。Railway、Render 和自建服务器的步骤见 [docs/部署.md](docs/部署.md)。

| 命令 | 作用 |
|---|---|
| `npm test` | 单元测试 + 端到端测试（真实的 agent 循环 + 离线模型，以及真实 Chromium 的渲染检查），84 项 |
| `npx tsx scripts/eval.ts` | 用真实模型批量构建 8 个典型应用，并在浏览器中检查是否正常渲染，输出 `eval/report.md` |
| `npx tsx scripts/try-model.ts "<需求>"` | 用指定模型跑一次构建，比较不同模型 |

主要配置（`.env.local`）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `SILICONFLOW_API_KEY` | — | 硅基流动密钥；为空时使用离线模型 |
| `SILICONFLOW_MODEL` | `deepseek-ai/DeepSeek-V4-Flash` | 主模型 |
| `SILICONFLOW_FALLBACK_MODELS` | `deepseek-ai/DeepSeek-V3` | 主模型故障时依次切换 |
| `IMAGE_MODEL` | `Tongyi-MAI/Z-Image-Turbo` | 生图模型 |
| `RUNS_PER_USER_PER_DAY` | `40` | 每个浏览器每天的生成次数上限 |
| `RUNS_PER_DAY_TOTAL` | `300` | 全站每天的生成总数上限（保护密钥额度） |
| `RACE_MODELS` | `deepseek-ai/DeepSeek-V4-Flash,Qwen/Qwen3-Coder-30B-A3B-Instruct,deepseek-ai/DeepSeek-V3` | 赛马模式的参赛模型（最多 4 个）；一次赛马按模型数计生成次数 |
| `CHROMIUM_PATH` | `/usr/bin/chromium` | 赛马打分时做渲染检查的 Chromium；找不到时跳过这一项 |
| `JUDGE_MODEL` | 同 `SILICONFLOW_MODEL` | 赛马评审模型（读代码） |
| `JUDGE_VISION_MODEL` | `Qwen/Qwen3-VL-32B-Instruct` | 有截图时改用的视觉评审模型；`off` 关闭 |
| `JUDGE_PASSES` | `2` | 评审轮数（每轮换一个顺序，取平均） |
| `RACE_JUDGE` | — | 设为 `off` 关闭评审，只按可用性推荐 |
| `RENDER_CHECK` | — | 设为 `off` 关闭渲染检查 |

## 架构

```
浏览器（React SPA）
  ├─ 对话区 ── SSE ───────────────┐
  └─ 预览 iframe（sandbox，无同源权限）
       └─ postMessage：错误上报、localStorage 同步
                                   │
Node 进程（Hono）                  ▼
  ├─ /api/*      项目、消息、版本、发布、应用数据、素材
  ├─ /p/:slug    已发布应用的宿主页
  ├─ /a/:id      生成的图片
  ├─ RunHub      运行事件的内存分发（带序号，断线可续）
  ├─ Agent       pi-agent-core：Alex（工程师）/ Mike（规划）
  │    └─ 工具：虚拟文件系统、check_build（esbuild）、generate_image、submit_plan
  ├─ Race        赛马：每个模型一个 lane（普通 run，写到项目副本）→ 可用性检查（esbuild + 无头 Chromium 截图）
  │              → 评审模型匿名打质量分（视觉模型看截图）→ 推荐 → 用户选用或自动选用
  └─ SQLite      node:sqlite，无原生依赖
```

| 部分 | 选择 | 原因 |
|---|---|---|
| Agent 运行时 | [pi-agent-core](https://github.com/badlogic/pi-mono) | 自带工具循环、流式事件、中断、插话（steer）和回合钩子（压缩），模型无关 |
| 模型 | 硅基流动上的 DeepSeek-V4-Flash，V3 兜底 | 实测对比 4 个型号后的选择：首字最快、应用最完整（见说明文档） |
| 工具 | 只操作数据库里的虚拟文件系统，没有 shell | 公开、免登录的站点上不能让模型执行命令 |
| 预览 | 服务端 esbuild 打包 + esm.sh import map，React 固定单一版本 | 无需安装依赖即可运行多文件应用；构建错误直接反馈给模型 |
| 隔离 | 预览和发布页都在无 `allow-same-origin` 的沙箱 iframe 中运行 | 生成的代码拿不到用户 cookie，也无法冒充用户调用接口 |
| 流式 | SSE + 事件序号 | 运行中刷新页面可从断点续上 |
| 身份 | 匿名 cookie | 免注册；每个浏览器只看得到自己的项目 |

```
server/
  app.ts            HTTP 接口与 SSE
  agent/            runner（运行编排）、tools、prompt、models（含备用模型）、compaction（上下文压缩）、离线脚本
  preview.ts        esbuild 打包、运行时错误桥、localStorage 替身
  published.ts      发布页宿主
  images.ts         生图
  vfs.ts            文件操作（纯函数）
  db.ts             SQLite 表结构与查询
shared/             服务端与前端共用的事件协议、渲染 reducer、数据同步工具
web/src/            前端（首页、工作台：对话 / 预览 / 代码 / 素材）
tests/              vitest
scripts/            模型对比与批量评测
```
