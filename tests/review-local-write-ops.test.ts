import { describe, expect, it } from "vitest";
import { TFile } from "obsidian";
import {
  ensureParentDirs,
  renameLocalFile,
  type LocalRenameDeps,
} from "../src/sync/local-write-ops";

describe("local-write-ops own-write claims", () => {
  it("registers only parent directories this write actually creates", async () => {
    const existing = new Set(["Notes"]);
    const noted: string[] = [];
    const adapter = {
      exists: async (path: string) => existing.has(path),
      mkdir: async (path: string) => {
        if (existing.has(path)) {
          throw new Error(`already exists: ${path}`);
        }
        existing.add(path);
      },
    };
    const deps = {
      vault: { adapter },
      platform: {},
      inspectLocalFolder: async () => ({ status: "present" }),
      ensureParentDirs: async () => undefined,
      noteSelfLocalOperation: (path: string) => noted.push(path),
    } as unknown as LocalRenameDeps;

    await ensureParentDirs(deps, "Notes/Sub/note.md");

    expect(noted).toEqual(["Notes/Sub"]);
    expect(existing.has("Notes/Sub")).toBe(true);
  });

  it("registers both spellings of one file rename as a single group", async () => {
    const noted: Array<string | readonly string[]> = [];
    const file = Object.create(TFile.prototype) as TFile;
    const vault = {
      configDir: ".obsidian",
      adapter: {
        rename: async () => undefined,
      },
      getAbstractFileByPath: (path: string) =>
        path === "Notes/old.md" ? file : null,
      rename: async () => undefined,
    };
    const deps = {
      vault,
      platform: {},
      inspectLocalFolder: async () => ({ status: "present" }),
      ensureParentDirs: async () => undefined,
      noteSelfLocalOperation: (path: string | readonly string[]) =>
        noted.push(path),
    } as unknown as LocalRenameDeps;

    await renameLocalFile(deps, "Notes/old.md", "Notes/new.md");

    expect(noted).toHaveLength(1);
    expect(new Set(noted[0])).toEqual(new Set(["Notes/old.md", "Notes/new.md"]));
  });
});
