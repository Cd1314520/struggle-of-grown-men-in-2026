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
