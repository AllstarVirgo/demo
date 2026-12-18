import { FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import type { Mode, ProjectSummary } from "../../../shared/protocol";
import { api, autoPickSetting } from "../api";
import { Composer } from "../components/Composer";
import { Logo } from "../components/Logo";
import { navigate } from "../router";

const SUGGESTIONS = [
  { label: "记账本", text: "做一个个人记账网页：可以添加收入和支出（金额、分类、日期、备注），按月查看收支汇总和支出分类饼图，支持编辑和删除记录。" },
  { label: "番茄钟", text: "做一个番茄钟：25 分钟专注 / 5 分钟休息，可以自定义时长，有开始、暂停、重置，记录今天完成了几个番茄。" },
  { label: "待办清单", text: "做一个待办清单：可以添加、完成、删除任务，支持按全部 / 未完成 / 已完成筛选，以及设置截止日期并高亮过期任务。" },
  { label: "2048 小游戏", text: "做一个 2048 小游戏：支持键盘方向键和手机滑动操作，显示当前分数和最高分，可以重新开始。" },
];

function ago(ts: number) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return new Date(ts).toLocaleDateString("zh-CN");
}

export function Home() {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [mode, setMode] = useState<Mode>("build");
  const [race, setRace] = useState(false);
  const [raceModels, setRaceModels] = useState<string[]>([]);
  const [autoPick, setAutoPick] = useState(autoPickSetting.get);

  useEffect(() => {
    api.listProjects().then(setProjects, () => setProjects([]));
    api.getRaceConfig().then((r) => setRaceModels(r.models.map((m) => m.name)), () => {});
  }, []);

  const create = async (text: string) => {
    setError("");
    setCreating(true);
    try {
      const { project } = await api.createProject(text, mode, race && mode === "build" ? { autoPick } : undefined);
      navigate(`/project/${project.id}`);
    } catch (e) {
      setDraft(text);
      setError((e as Error).message);
      setCreating(false);
    }
  };

  return (
    <div className="home">
      <header className="home-header">
        <Logo />
      </header>
      <section className="hero">
        <h1>想法进来，产品出去。</h1>
        <p className="hero-sub">用一句话描述你想要的应用，Alex 会写好代码并实时预览。</p>
        <Composer
          large
          autoFocus
          placeholder="描述你想做的应用，例如：一个可以记录每日喝水量的小工具"
          disabled={creating}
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
          value={draft}
          onValueChange={setDraft}
          onSend={create}
        />
        {error && <p className="form-error">{error}</p>}
        <div className="chips">
          {SUGGESTIONS.map((s) => (
            <button key={s.label} type="button" className="chip" onClick={() => setDraft(s.text)}>
              {s.label}
            </button>
          ))}
        </div>
      </section>

      <section className="projects">
        <h2>我的项目</h2>
        {projects === null ? (
          <p className="muted">加载中…</p>
        ) : projects.length === 0 ? (
          <div className="empty-projects">
            <FolderOpen size={20} />
            <span>还没有项目。上面输入一句话就能开始。</span>
          </div>
        ) : (
          <div className="project-grid">
            {projects.map((p) => (
              <a
                key={p.id}
                className="project-card"
                href={`/project/${p.id}`}
                onClick={(e) => {
                  e.preventDefault();
                  navigate(`/project/${p.id}`);
                }}
              >
                <span className="project-thumb" aria-hidden>
                  {p.name.slice(0, 1)}
                </span>
                <span className="project-name">{p.name}</span>
                <span className="project-time">{ago(p.updatedAt)}更新</span>
              </a>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
