import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { buildPreview } from "../preview";
import * as vfs from "../vfs";

/** A project's files during a run, written through to the database on every change. */
export interface Workspace {
  files: Map<string, string>;
  limits: vfs.VfsLimits;
  onChange(path: string, content: string | null): void;
}

function ok(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

/** UI label and detail for a tool call, shown on the tool card. */
export function describeToolCall(name: string, args: Record<string, unknown> | undefined): { label: string; detail: string } {
  const path = typeof args?.path === "string" ? args.path : "";
  switch (name) {
    case "list_files":
      return { label: "查看文件列表", detail: "" };
    case "read_file":
      return { label: "读取文件", detail: path };
    case "write_file":
      return { label: "写入文件", detail: path };
    case "edit_file":
      return { label: "修改文件", detail: path };
    case "delete_file":
      return { label: "删除文件", detail: path };
    case "check_build":
      return { label: "检查构建", detail: "" };
    default:
      return { label: name, detail: path };
  }
}

export const FILE_MUTATING_TOOLS = new Set(["write_file", "edit_file", "delete_file"]);

export function createTools(ws: Workspace): AgentTool<any>[] {
  const listFiles: AgentTool<any> = {
    name: "list_files",
    label: "List files",
    description: "List every file in the project with its size.",
    parameters: obj({}),
    execute: async () => ok(vfs.listFiles(ws.files)),
  };

  const readFile: AgentTool<any> = {
    name: "read_file",
    label: "Read file",
    description: "Read the full contents of a project file. Read a file before editing it.",
    parameters: obj({ path: str({ description: 'Relative path, e.g. "src/App.tsx"' }) }),
    execute: async (_id, p: { path: string }) => ok(vfs.readFile(ws.files, p.path)),
  };

  const writeFile: AgentTool<any> = {
    name: "write_file",
    label: "Write file",
    description:
      "Create a file or overwrite it with the complete new content. Use it for new files or rewrites; use edit_file for small changes to existing files.",
    parameters: obj({
      path: str({ description: 'Relative path, e.g. "src/components/TodoList.tsx"' }),
      content: str({ description: "The complete file content" }),
    }),
    executionMode: "sequential",
    execute: async (_id, p: { path: string; content: string }) => {
      const msg = vfs.writeFile(ws.files, p.path, p.content, ws.limits);
      const path = vfs.normalizePath(p.path);
      ws.onChange(path, ws.files.get(path)!);
      return ok(msg);
    },
  };

  const editFile: AgentTool<any> = {
    name: "edit_file",
    label: "Edit file",
    description:
      "Replace an exact snippet in an existing file. old_text must match the current content exactly (including whitespace) and be unique in the file unless replace_all is true. Prefer this over write_file for small changes.",
    parameters: obj({
      path: str({ description: "Relative path of the file to edit" }),
      old_text: str({ description: "Exact existing text to replace" }),
      new_text: str({ description: "Replacement text" }),
      replace_all: opt(bool({ description: "Replace every occurrence (default false)" })),
    }),
    executionMode: "sequential",
    execute: async (_id, p: { path: string; old_text: string; new_text: string; replace_all?: boolean }) => {
      const msg = vfs.editFile(ws.files, p.path, p.old_text, p.new_text, p.replace_all ?? false, ws.limits);
      const path = vfs.normalizePath(p.path);
      ws.onChange(path, ws.files.get(path)!);
      return ok(msg);
    },
  };

  const deleteFile: AgentTool<any> = {
    name: "delete_file",
    label: "Delete file",
    description: "Delete a project file that is no longer needed.",
    parameters: obj({ path: str({ description: "Relative path of the file to delete" }) }),
    executionMode: "sequential",
    execute: async (_id, p: { path: string }) => {
      const msg = vfs.deleteFile(ws.files, p.path);
      ws.onChange(vfs.normalizePath(p.path), null);
      return ok(msg);
    },
  };

  const checkBuild: AgentTool<any> = {
    name: "check_build",
    label: "Check build",
    description:
      "Bundle the project the same way the preview does and report compile errors (syntax, type-stripping, missing local imports). Run it after making changes and fix every error it reports.",
    parameters: obj({}),
    execute: async () => {
      const r = await buildPreview(ws.files);
      if (r.ok) return ok("Build succeeded.");
      return { content: [{ type: "text", text: `Build failed:\n${r.errors.join("\n\n")}` }], details: undefined, isError: true };
    },
  };

  return [listFiles, readFile, writeFile, editFile, deleteFile, checkBuild];
}
