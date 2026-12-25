import { describe, expect, it } from "bun:test";
import { queryClient } from "../../lib/api";
import { draftStore } from "./files";

describe("draftStore.saved", () => {
  it("clears the draft when it still holds what was sent", () => {
    draftStore.set("targets.md", "sent text");
    draftStore.saved("targets.md", "sent text");
    expect(draftStore.get("targets.md")).toBeUndefined();
    expect(queryClient.getQueryData(["profile", "targets.md"])).toBe("sent text");
  });

  it("keeps what was typed while the save was in flight, and still counts it as unsaved", () => {
    draftStore.set("answers.md", "sent text");
    draftStore.set("answers.md", "sent text plus more typed during the save");
    draftStore.saved("answers.md", "sent text");
    expect(draftStore.get("answers.md")).toBe("sent text plus more typed during the save");
    expect(queryClient.getQueryData(["profile", "answers.md"])).toBe("sent text");
    expect(draftStore.unsaved("answers.md")).toBe(true);
    draftStore.clear("answers.md");
  });
});

describe("the copy an edit started from", () => {
  it("stays the one first shown when the file is read again, and moves on with a save", () => {
    queryClient.setQueryData(["profile", "answers.md"], "first");
    draftStore.set("answers.md", "first, edited");
    queryClient.setQueryData(["profile", "answers.md"], "first, and an answer the app kept");
    draftStore.set("answers.md", "first, edited more");
    expect(draftStore.base("answers.md")).toBe("first");
    draftStore.saved("answers.md", "first, edited");
    expect(draftStore.base("answers.md")).toBe("first, edited");
    draftStore.clear("answers.md");
  });
});
