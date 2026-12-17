// Pure operations over a project's files (path -> content). No I/O, so they are easy to test.
// Every error message is written for the model: it explains what went wrong and how to fix it.

export class VfsError extends Error {}

export interface VfsLimits {
  maxFiles: number;
  maxFileBytes: number;
}

const ALLOWED_EXT = /\.(tsx?|jsx?|css|html|json|md|svg|txt)$/;

export function normalizePath(input: string): string {
  const p = input.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!p) throw new VfsError("Path is empty.");
  const parts = p.split("/");
  if (parts.some((s) => s === ".." || s === "." || s === "")) {
    throw new VfsError(`Invalid path "${input}". Use a relative path like "src/App.tsx" without "..".`);
  }
  if (!ALLOWED_EXT.test(p)) {
    throw new VfsError(`Unsupported file type for "${p}". Allowed: .tsx .ts .jsx .js .css .html .json .md .svg .txt`);
  }
  return p;
}

/**
 * Some models occasionally send file content JSON-escaped twice: the whole file arrives as one
 * line with literal "\n" and "\"" sequences. Source files never look like that on purpose, so
 * decode it. Returns the text unchanged when it does not look double-escaped.
 */
export function repairEscapedContent(text: string): { text: string; repaired: boolean } {
  const literalNewlines = text.split("\\n").length - 1;
  if (text.includes("\n") || literalNewlines < 3) return { text, repaired: false };
  try {
    const decoded = JSON.parse(`"${text}"`) as string;
    return decoded.includes("\n") ? { text: decoded, repaired: true } : { text, repaired: false };
  } catch {
    return { text, repaired: false };
  }
}

const REPAIRED_NOTE = " (note: the content arrived JSON-escaped twice and was decoded automatically; send plain text with real line breaks)";

export function listFiles(files: Map<string, string>): string {
  if (files.size === 0) return "(project is empty)";
  return [...files.keys()]
    .sort()
    .map((p) => `${p} (${files.get(p)!.length} chars)`)
    .join("\n");
}

export function readFile(files: Map<string, string>, rawPath: string): string {
  const p = normalizePath(rawPath);
  const content = files.get(p);
  if (content === undefined) {
    throw new VfsError(`File "${p}" does not exist. Existing files:\n${listFiles(files)}`);
  }
  return content;
}

export function writeFile(files: Map<string, string>, rawPath: string, rawContent: string, limits: VfsLimits): string {
  const p = normalizePath(rawPath);
  const { text: content, repaired } = repairEscapedContent(rawContent);
  if (Buffer.byteLength(content) > limits.maxFileBytes) {
    throw new VfsError(`"${p}" is too large (limit ${limits.maxFileBytes} bytes). Split it into smaller modules.`);
  }
  if (!files.has(p) && files.size >= limits.maxFiles) {
    throw new VfsError(`Project already has ${limits.maxFiles} files; cannot create "${p}".`);
  }
  const existed = files.has(p);
  files.set(p, content);
  return (existed ? `Updated ${p}` : `Created ${p}`) + (repaired ? REPAIRED_NOTE : "");
}

/** Replaces `oldText` with `newText`. `oldText` must match exactly once unless replaceAll is set. */
export function editFile(
  files: Map<string, string>,
  rawPath: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
  limits: VfsLimits,
): string {
  const p = normalizePath(rawPath);
  const content = readFile(files, p);
  const oldFix = repairEscapedContent(oldText);
  const newFix = repairEscapedContent(newText);
  // Only trust the decoded old_text if that is what actually matches the file.
  if (oldFix.repaired && content.includes(oldFix.text) && !content.includes(oldText)) oldText = oldFix.text;
  if (newFix.repaired) newText = newFix.text;
  if (!oldText) throw new VfsError("old_text is empty. Use write_file to create or overwrite a whole file.");
  if (oldText === newText) throw new VfsError("old_text and new_text are identical; nothing to change.");
  const count = content.split(oldText).length - 1;
  if (count === 0) {
    throw new VfsError(
      `old_text was not found in ${p}. It must match the current file exactly, including whitespace. Read the file again and copy the exact text.`,
    );
  }
  if (count > 1 && !replaceAll) {
    throw new VfsError(
      `old_text matches ${count} places in ${p}. Include more surrounding lines so it matches exactly once, or set replace_all.`,
    );
  }
  const next = replaceAll ? content.split(oldText).join(newText) : content.replace(oldText, () => newText);
  writeFile(files, p, next, limits);
  return `Edited ${p} (${replaceAll ? count : 1} replacement${(replaceAll ? count : 1) > 1 ? "s" : ""})`;
}

export function deleteFile(files: Map<string, string>, rawPath: string): string {
  const p = normalizePath(rawPath);
  if (!files.delete(p)) throw new VfsError(`File "${p}" does not exist.`);
  return `Deleted ${p}`;
}
