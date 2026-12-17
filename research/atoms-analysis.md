# Atoms 产品调研（2026-12-17，实际登录体验）

截图见 `screenshots/`。体验用例：Plan 模式，提交"个人记账网页"需求，全流程约 12 分钟。

## 1. 首页 `/dashboard`
- 左侧栏：工作区切换、Home / Resources / Projects / Automations、文件夹、最近项目
- 中央大输入框（"Ask Alex to …"），右下角：模式下拉 + 语音 + 发送
  - **Build**：通用构建，Alex（工程师）单人执行
  - **Plan**（New）：Mike（Team Leader）先规划再派活，选中后提示 "Team Mode enabled for Plan"
- "+" 菜单：模板、Automations、附件、Connectors（Stripe/Supabase/GA/GSC/Google Ads）、Video、Deep Research 开关、Race Mode（付费）、Theme
- 下方：Slides / Games / Video 快捷入口；Discover / Projects / Templates 作品墙

## 2. 生成流程（Plan 模式实测）
1. 发送后进入 `/chat/{id}`，初始为**单栏居中对话**，自动生成项目名（Personal Expense Tracker）
2. Mike 的消息：角色头像 + 名字 + 职位 + 时间；"Working Process / Processed N steps" 可折叠的步骤时间线
3. **结构化澄清问题卡片**：单选题、带默认选项、"Auto-continue in Ns" 倒计时、Skip all / Next。超时后按默认值继续
4. **计划文档**：左侧摘要卡片 + Approve（下拉含 Decline）；右侧面板展开完整 Markdown 计划：
   Project Overview / Scenario / Key Decisions 表（日期-决策-理由，并注明"默认值未获用户确认"）/ Constraints / Requirements / User Stories / Task Breakdown（T1–T6，带状态与依赖）
   —— 到这一步约消耗 1 credit
5. 用户 Approve → Mike "Create task" 派给 Alex（附带指令，引用 `.atoms/ATOMS.md`、`.atoms/PROGRESS.md`）
6. Alex 执行，每个动作是一张**工具调用卡片**：Run command in Terminal / Generate Images（先 AI 生成 5 张首页设计稿供选方向）/ Read file / Update file / Visual Review / Finish task
7. Alex 自测：lint + `vite build` + **Chromium 端到端测试**（5 项 PASS，失败时自己修复后重跑）
8. Alex 汇报 → Mike 总结完成内容、局限、下一步建议
9. 结束时出现 **Version 1 卡片**（可 Remix/分支）+ 下一步建议按钮（Add recurring entries 等）+ 声音通知提示

## 3. 工作台布局
- 顶栏左：Logo、项目名下拉、版本历史、折叠对话
- 右侧面板页签：Preview / Overview / Code / Assets / More（Marketing、Atoms Cloud、Terminal、Planner、Browser、Notebook、Video）
- **Following agents**：右侧面板自动跟随智能体当前操作切换（看图 → 看代码 → 看终端）
- 顶栏右：在线成员头像（Mike、Alex）、Share、Publish
- Preview 工具栏：设备切换、主页、路由选择（Home）、新标签打开、刷新；浮动工具条（选择元素 / 编辑文字 / 主题）= 可视化编辑
- Code：文件树 + 搜索 + Monaco 编辑器 + Download / Export Project
- 生成工程：`app/frontend` Vite + React + TS（components/hooks/lib/pages），`.atoms/` 存智能体记忆

## 4. 发布
- Publish 弹层：状态（Not published）、Website URL（`xxxx.atoms.world`，可编辑）、Add domain、Settings、发布前安全扫描、Publish 按钮
- 发布后的公开作品页（Discover）：浏览数、Remix 数、Remix 按钮；版本化地址 `{uid}-{pid}--v{n}.app.atoms.dev`

## 5. 对 Demo 的启示
- 核心体验 = **可见的智能体协作过程**：角色身份、步骤时间线、工具卡片、澄清问题、计划审批、版本卡片
- 双模式：Build（单智能体，快）/ Plan（Mike 规划 → 审批 → Alex 执行）
- 右侧多页签面板 + "跟随智能体"
- 不必复刻：真实容器沙箱、npm 构建、AI 生图、浏览器 E2E 自测、Connectors、营销工具
