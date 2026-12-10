import { describe, expect, it } from "vitest";
import { SelfLocalOperations } from "../src/sync/self-local-operations";

describe("SelfLocalOperations", () => {
  it("claims exactly one host event per recorded operation", () => {
    const operations = new SelfLocalOperations(30_000);
    operations.note("notes/a.md", 1_000);
    expect(operations.consume("notes/a.md", 1_001)).toBe(true);
    // One-shot: a later edit of the same path is the user's, not ours.
    expect(operations.consume("notes/a.md", 1_002)).toBe(false);
  });

  it("claims a move under whichever spelling the host reports", () => {
    const operations = new SelfLocalOperations(30_000);
    operations.note(["notes/old.md", "notes/new.md"], 1_000);
    // The host reports the event once, under one of the two spellings; that
    // single claim retires the whole operation so the other spelling cannot
    // silence a later genuine edit.
    expect(operations.consume("notes/new.md", 1_001)).toBe(true);
    expect(operations.consume("notes/old.md", 1_002)).toBe(false);
  });

  it("does not claim an unrecorded path", () => {
    const operations = new SelfLocalOperations(30_000);
    operations.note("notes/a.md", 1_000);
    expect(operations.consume("notes/b.md", 1_001)).toBe(false);
  });

  it("withdraws a recording so a real change still counts", () => {
    const operations = new SelfLocalOperations(30_000);
    operations.note("notes/a.md", 1_000);
    operations.forget("notes/a.md");
    expect(operations.consume("notes/a.md", 1_001)).toBe(false);
  });

  it("expires on its own when the host drops the event", () => {
    const operations = new SelfLocalOperations(30_000);
    operations.note("notes/a.md", 1_000);
    expect(operations.consume("notes/a.md", 1_000 + 30_001)).toBe(false);
    // An expired entry is pruned, never replayed.
    expect(operations.consume("notes/a.md", 1_500)).toBe(false);
  });

  it("ignores an empty recording", () => {
    const operations = new SelfLocalOperations(30_000);
    operations.note([], 1_000);
    expect(operations.consume("notes/a.md", 1_001)).toBe(false);
  });
});
