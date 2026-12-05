import { Buffer } from "node:buffer";

const TAIL_BYTES = 8 * 1024;
const MARKER_OVERLAP = 256;
const CAPTURE_LIMIT = 128;

// Keep only recent bytes for diagnostics. An optional ASCII marker is searched independently in
// bounded windows across the whole stream; capture group 1, if present, is the marker's detail.
export async function drainWorkerStderr(stream: ReadableStream<Uint8Array>, marker?: RegExp) {
  const bytes = new Uint8Array(TAIL_BYTES);
  let end = 0;
  let full = false;
  const overlap = marker && Buffer.alloc(MARKER_OVERLAP);
  let overlapLength = 0;
  let match: string | undefined;

  for await (const chunk of stream) {
    if (marker && overlap && match === undefined) {
      for (let offset = 0; offset < chunk.length; offset += TAIL_BYTES) {
        const length = Math.min(TAIL_BYTES, chunk.length - offset);
        // Latin-1 keeps a byte per character without needing to decode the full chunk. The markers
        // are ASCII; UTF-8 is decoded only for the diagnostic tail.
        const text = overlap.toString("latin1", 0, overlapLength) + Buffer.from(chunk.buffer, chunk.byteOffset + offset, length).toString("latin1");
        const hit = marker.exec(text);
        // A capture ending at the boundary may be partial. Defer until we see a delimiter, EOF,
        // or enough of an oversized match to truncate it without losing its start.
        if (hit && (hit.index + hit[0].length < text.length || hit[0].length >= MARKER_OVERLAP)) {
          match = (hit[1] ?? hit[0]).slice(0, CAPTURE_LIMIT);
          break;
        }
        overlapLength = overlap.write(text.slice(-MARKER_OVERLAP), "latin1");
      }
    }

    const recent = chunk.subarray(Math.max(0, chunk.length - TAIL_BYTES));
    const first = Math.min(recent.length, TAIL_BYTES - end);
    bytes.set(recent.subarray(0, first), end);
    if (first < recent.length) bytes.set(recent.subarray(first));
    end += recent.length;
    if (end >= TAIL_BYTES) {
      end -= TAIL_BYTES;
      full = true;
    }
  }
  if (marker && overlap && match === undefined) {
    const hit = marker.exec(overlap.toString("latin1", 0, overlapLength));
    if (hit) match = (hit[1] ?? hit[0]).slice(0, CAPTURE_LIMIT);
  }

  const decoder = new TextDecoder();
  const older = full ? decoder.decode(bytes.subarray(end), { stream: true }) : "";
  const text = (older + decoder.decode(bytes.subarray(0, end))).trim();
  return { tail: text.split("\n").slice(-5).join("\n"), match };
}
