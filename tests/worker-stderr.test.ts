import { describe, expect, it } from "bun:test";
import { drainWorkerStderr } from "../src/worker-stderr";

const stream = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

const bytes = (text: string) => new TextEncoder().encode(text);

describe("worker stderr", () => {
  it("keeps only the five most recent lines", async () => {
    const result = await drainWorkerStderr(stream(bytes("one\ntwo\nthree\nfour\nfive\nsix\nseven")));
    expect(result.tail).toBe("three\nfour\nfive\nsix\nseven");
  });

  it("bounds a single huge unterminated line to the recent 8 KiB", async () => {
    const result = await drainWorkerStderr(stream(bytes("x".repeat(20_000))));
    expect(result.tail).toBe("x".repeat(8 * 1024));
    expect(new TextEncoder().encode(result.tail).length).toBeLessThanOrEqual(8 * 1024);
  });

  it("finds early markers split across chunks after they leave the retained tail", async () => {
    const first = bytes("required MCP servers failed to initialize: ho");
    const rest = bytes(`st\n${"x".repeat(12_000)}\n${"later\n".repeat(8)}`);
    const result = await drainWorkerStderr(stream(first, rest), /required MCP servers failed to initialize: (\w+)/);
    expect(result.match).toBe("host");
    expect(result.tail).toBe(["later", "later", "later", "later", "later"].join("\n"));
  });

  it("detects a signed-out marker split across chunks", async () => {
    const result = await drainWorkerStderr(
      stream(bytes("Please sign "), bytes("in to view available models\n"), bytes("x".repeat(9_000))),
      /authentication required|please sign in/i,
    );
    expect(result.match?.toLowerCase()).toBe("please sign in");
  });
});
