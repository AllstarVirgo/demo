import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { AssetSummary } from "../../shared/protocol";
import { generateImage, type Aspect, type GeneratedImage } from "../images";
import { buildPreview, verifyPackages } from "../preview";
import * as vfs from "../vfs";

/** A project's files during a run, written through to the database on every change. */
export interface Workspace {
  files: Map<string, string>;
  limits: vfs.VfsLimits;
  onChange(path: string, content: string | null): void;
  /** Generated images: how many the project has, and storing a new one. */
  images: {
    perRun: number;
    perProject: number;
    count(): number;
    save(name: string, prompt: string, image: GeneratedImage): AssetSummary;
  };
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
    case "generate_image":
      return { label: "生成图片", detail: typeof args?.name === "string" ? args.name : "" };
    case "submit_plan":
      return { label: "提交计划", detail: typeof args?.title === "string" ? args.title : "" };
    default:
      return { label: name, detail: path };
  }
}

export const FILE_MUTATING_TOOLS = new Set(["write_file", "edit_file", "delete_file"]);

/**
 * Some models occasionally nest the real arguments under an extra "arguments" key (as an object
 * or a JSON string) when a call is long. Lift those fields back to the top level before schema
 * validation; anything that still doesn't validate is reported back to the model as usual.
 */
export function unwrapArgs(args: unknown): any {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  if (!("arguments" in out)) return out;
  let inner = out.arguments;
  if (typeof inner === "string") {
    try {
      inner = JSON.parse(inner);
    } catch {
      inner = undefined;
    }
  }
  if (inner && typeof inner === "object" && !Array.isArray(inner)) {
    for (const [k, v] of Object.entries(inner)) if (out[k] === undefined) out[k] = v;
  }
  delete out.arguments;
  return out;
}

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
    prepareArguments: unwrapArgs,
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
    prepareArguments: unwrapArgs,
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
      const errors = r.ok ? await verifyPackages(r.packages ?? {}) : r.errors;
      if (errors.length === 0) return ok("Build succeeded.");
      return { content: [{ type: "text", text: `Build failed:\n${errors.join("\n\n")}` }], details: undefined, isError: true };
    },
  };

  let imagesThisRun = 0;
  const generateImageTool: AgentTool<any> = {
    name: "generate_image",
    label: "Generate image",
    description:
      "Generate an image (hero banner, illustration, background, product or food photo) and store it in the project. Returns a path such as /a/abc.png to use in the app: <img src=\"/a/abc.png\"> or CSS url(/a/abc.png). Use it where a picture clearly improves the app; never for icons (use lucide-react). Write the prompt in English, describe style and subject, and ask for no text in the image.",
    parameters: obj({
      name: str({ description: 'Short name for the asset, e.g. "hero" or "empty-state"' }),
      prompt: str({ description: "Detailed English description of the image" }),
      aspect: opt(str({ description: '"landscape" (16:9, default), "square" or "portrait" (3:4)' })),
    }),
    executionMode: "sequential",
    execute: async (_id, p: { name: string; prompt: string; aspect?: string }, signal) => {
      if (imagesThisRun >= ws.images.perRun) throw new Error(`Image limit reached for this request (${ws.images.perRun}). Reuse the images you already made.`);
      if (ws.images.count() >= ws.images.perProject) throw new Error(`This project already has ${ws.images.perProject} images. Reuse existing ones.`);
      const aspect: Aspect = p.aspect === "square" || p.aspect === "portrait" ? p.aspect : "landscape";
      const image = await generateImage(p.prompt, aspect, signal);
      imagesThisRun += 1;
      const asset = ws.images.save(p.name.slice(0, 40), p.prompt, image);
      return ok(`Saved image "${asset.name}" (${asset.width}x${asset.height}) at ${asset.path}. Reference it by exactly this path.`);
    },
  };

  return [listFiles, readFile, writeFile, editFile, deleteFile, checkBuild, generateImageTool];
}

export interface SubmittedPlan {
  title: string;
  summary: string;
  markdown: string;
}

/** Mike's tools in Plan mode: read the project, submit a plan. He cannot change files. */
export function createPlannerTools(ws: Workspace, onSubmit: (plan: SubmittedPlan) => void): AgentTool<any>[] {
  const readOnly = createTools(ws).filter((t) => t.name === "list_files" || t.name === "read_file");
  let submitted = false;
  const submitPlan: AgentTool<any> = {
    name: "submit_plan",
    label: "Submit plan",
    description: "Submit the build plan for the user to review and approve. Call it exactly once.",
    parameters: obj({
      title: str({ description: "Short plan title, e.g. 个人记账网页" }),
      summary: str({ description: "One-sentence summary of what will be built" }),
      markdown: str({ description: "The full plan in Markdown, with the required sections" }),
    }),
    prepareArguments: unwrapArgs,
    execute: async (_id, p: SubmittedPlan) => {
      if (submitted) throw new Error("The plan was already submitted. Reply to the user now.");
      if (p.markdown.trim().length < 80) throw new Error("The plan is too short. Include every required section.");
      submitted = true;
      onSubmit({ title: p.title.slice(0, 60), summary: p.summary.slice(0, 200), markdown: p.markdown });
      return ok("Plan submitted. Now reply with one short sentence asking the user to approve it or reply with changes.");
    },
  };
  return [...readOnly, submitPlan];
}
