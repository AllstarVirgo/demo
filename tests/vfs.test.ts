import { describe, expect, it } from "vitest";
import * as vfs from "../server/vfs";

const limits = { maxFiles: 3, maxFileBytes: 100 };

describe("vfs", () => {
  it("normalizes paths and rejects traversal or unsupported types", () => {
    expect(vfs.normalizePath("./src/App.tsx")).toBe("src/App.tsx");
    expect(vfs.normalizePath("/src/a.ts")).toBe("src/a.ts");
    expect(() => vfs.normalizePath("../etc/passwd.ts")).toThrow(vfs.VfsError);
    expect(() => vfs.normalizePath("src//a.ts")).toThrow(vfs.VfsError);
    expect(() => vfs.normalizePath("run.sh")).toThrow(/Unsupported/);
  });

  it("writes, reads and enforces limits", () => {
    const files = new Map<string, string>();
    expect(vfs.writeFile(files, "a.ts", "x", limits)).toBe("Created a.ts");
    expect(vfs.writeFile(files, "a.ts", "y", limits)).toBe("Updated a.ts");
    expect(vfs.readFile(files, "a.ts")).toBe("y");
    expect(() => vfs.writeFile(files, "big.ts", "z".repeat(101), limits)).toThrow(/too large/);
    vfs.writeFile(files, "b.ts", "", limits);
    vfs.writeFile(files, "c.ts", "", limits);
    expect(() => vfs.writeFile(files, "d.ts", "", limits)).toThrow(/already has 3 files/);
  });

  it("edits only unique matches unless replace_all", () => {
    const files = new Map([["a.ts", "foo bar foo"]]);
    expect(() => vfs.editFile(files, "a.ts", "foo", "baz", false, limits)).toThrow(/matches 2 places/);
    expect(() => vfs.editFile(files, "a.ts", "nope", "x", false, limits)).toThrow(/not found/);
    vfs.editFile(files, "a.ts", "bar", "$&-qux", false, limits); // "$&" must be inserted literally
    expect(files.get("a.ts")).toBe("foo $&-qux foo");
    vfs.editFile(files, "a.ts", "foo", "z", true, limits);
    expect(files.get("a.ts")).toBe("z $&-qux z");
  });

  it("reports missing files with the list of existing ones", () => {
    const files = new Map([["src/App.tsx", "x"]]);
    expect(() => vfs.readFile(files, "src/app.tsx")).toThrow(/src\/App.tsx/);
  });
});
