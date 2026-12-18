import type { KvOp } from "../../shared/kv";
import type { AssetSummary, ChatMessage, Mode, ProjectDetail, ProjectSummary, RunEvent } from "../../shared/protocol";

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

export type PublishStatus =
  | { published: false }
  | { published: true; slug: string; path: string; publishedAt: number; versionSeq: number | null; upToDate: boolean };

export const api = {
  getAppData: (projectId: string) => request<{ data: Record<string, string> }>(`/api/apps/${projectId}/kv`),
  saveAppData: (projectId: string, ops: KvOp[]) =>
    request<{ ok: true }>(`/api/apps/${projectId}/kv`, { method: "POST", body: JSON.stringify({ ops }), keepalive: true }),
  getAssets: (id: string) => request<AssetSummary[]>(`/api/projects/${id}/assets`),
  getPublish: (id: string) => request<PublishStatus>(`/api/projects/${id}/publish`),
  publish: (id: string) => request<PublishStatus>(`/api/projects/${id}/publish`, { method: "POST" }),
  unpublish: (id: string) => request<PublishStatus>(`/api/projects/${id}/publish`, { method: "DELETE" }),
  listProjects: () => request<ProjectSummary[]>("/api/projects"),
  createProject: (text: string, mode: Mode = "build") =>
    request<{ project: ProjectSummary; runId: string }>("/api/projects", { method: "POST", body: JSON.stringify({ text, mode }) }),
  approvePlan: (id: string, planId: string) =>
    request<{ runId: string; userMessage: ChatMessage }>(`/api/projects/${id}/plans/${planId}/approve`, { method: "POST" }),
  getProject: (id: string) => request<ProjectDetail>(`/api/projects/${id}`),
  getFile: (id: string, path: string) =>
    request<{ content: string }>(`/api/projects/${id}/file?path=${encodeURIComponent(path)}`),
  getPreview: (id: string, versionId?: string) =>
    request<PreviewResult>(`/api/projects/${id}/preview${versionId ? `?version=${versionId}` : ""}`),
  sendMessage: (id: string, text: string, mode: Mode = "build") =>
    // queued: an agent was already working, and the message was passed to it.
    request<{ runId: string; userMessage: ChatMessage; queued?: boolean }>(`/api/projects/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text, mode }),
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
