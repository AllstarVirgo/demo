import type { KvOp } from "../../shared/kv";
import type { AssetSummary, ChatMessage, Mode, ProjectDetail, ProjectSummary, RaceInfo, RunEvent, VersionSummary } from "../../shared/protocol";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error ?? `请求失败（${res.status}）`);
  return body as T;
}

export interface PreviewResult {
  ok: boolean;
  html: string;
  errors: string[];
  empty?: boolean;
}

/** Race mode for one request: several models build it; optionally the recommended lane is applied. */
export interface RaceOptions {
  autoPick: boolean;
}

/** Whether races apply their recommended lane by themselves (remembered in this browser). */
export const autoPickSetting = {
  get: () => localStorage.getItem("atoms.race.autoPick") === "1",
  set: (on: boolean) => localStorage.setItem("atoms.race.autoPick", on ? "1" : "0"),
};

export function laneScreenshotUrl(projectId: string, raceId: string, laneId: string) {
  return `/api/projects/${projectId}/races/${raceId}/lanes/${laneId}/screenshot`;
}

/** Something other than the working copy shown in the preview. */
export interface PreviewTarget {
  kind: "version" | "lane";
  id: string;
  label: string;
}

export type PublishStatus =
  | { published: false }
  | { published: true; slug: string; path: string; publishedAt: number; versionSeq: number | null; upToDate: boolean };

export const api = {
  getAppData: (projectId: string) => request<{ data: Record<string, string> }>(`/api/apps/${projectId}/kv`),
  getAssets: (id: string) => request<AssetSummary[]>(`/api/projects/${id}/assets`),
  getPublish: (id: string) => request<PublishStatus>(`/api/projects/${id}/publish`),
  publish: (id: string) => request<PublishStatus>(`/api/projects/${id}/publish`, { method: "POST" }),
  unpublish: (id: string) => request<PublishStatus>(`/api/projects/${id}/publish`, { method: "DELETE" }),
  listProjects: () => request<ProjectSummary[]>("/api/projects"),
  createProject: (text: string, mode: Mode = "build", race?: RaceOptions) =>
    request<{ project: ProjectSummary; runId: string }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({ text, mode, race: !!race, autoPick: !!race?.autoPick }),
    }),
  approvePlan: (id: string, planId: string, race?: RaceOptions) =>
    request<{ runId: string; userMessage: ChatMessage }>(`/api/projects/${id}/plans/${planId}/approve`, {
      method: "POST",
      body: JSON.stringify({ race: !!race, autoPick: !!race?.autoPick }),
    }),
  getProject: (id: string) => request<ProjectDetail>(`/api/projects/${id}`),
  getFile: (id: string, path: string) =>
    request<{ content: string }>(`/api/projects/${id}/file?path=${encodeURIComponent(path)}`),
  /** The working copy, a saved version, or a race lane's copy. */
  getPreview: (id: string, target?: PreviewTarget) =>
    request<PreviewResult>(`/api/projects/${id}/preview${target ? `?${target.kind}=${target.id}` : ""}`),
  sendMessage: (id: string, text: string, mode: Mode = "build", race?: RaceOptions) =>
    // queued: an agent was already working, and the message was passed to it.
    request<{ runId: string; userMessage: ChatMessage; queued?: boolean }>(`/api/projects/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text, mode, race: !!race, autoPick: !!race?.autoPick }),
    }),
  getRaceConfig: () => request<{ models: { id: string; name: string }[] }>("/api/race/config"),
  getLaneMessages: (id: string, raceId: string, laneId: string) =>
    request<ChatMessage[]>(`/api/projects/${id}/races/${raceId}/lanes/${laneId}/messages`),
  pickLane: (id: string, raceId: string, laneId: string) =>
    request<{ version: VersionSummary; race: RaceInfo }>(`/api/projects/${id}/races/${raceId}/pick`, {
      method: "POST",
      body: JSON.stringify({ laneId }),
    }),
  restoreVersion: (id: string, versionId: string) =>
    request<{ ok: true }>(`/api/projects/${id}/versions/${versionId}/restore`, { method: "POST" }),
  abortRun: (runId: string) => request<{ ok: boolean }>(`/api/runs/${runId}/abort`, { method: "POST" }),
};

/**
 * Subscribes to a run's event stream. EventSource reconnects on its own and resends
 * Last-Event-ID, so the server replays whatever was missed.
 */
export function subscribeRun(
  runId: string,
  handlers: { onEvent: (ev: RunEvent) => void; onGone: () => void },
): () => void {
  const es = new EventSource(`/api/runs/${runId}/events`);
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data) as RunEvent;
    handlers.onEvent(ev);
    if (ev.type === "run_finished") es.close();
  };
  es.addEventListener("gone", () => {
    es.close();
    handlers.onGone();
  });
  return () => es.close();
}
