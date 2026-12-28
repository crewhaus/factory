/**
 * Weighing an artifact costs about its size (bounds review).
 *
 * 0.7.1's first cut read each measured file through tool-safety's contained
 * reader, which copied the bytes out of its buffer and decoded them all as
 * UTF-8, though measure() uses only the bytes: a 100 MiB wasm grew RSS by
 * 472 MiB and took 823 ms, where 0.7.0 took 101 MiB and 20 ms. LIMITS allows
 * 512 MiB a file, so a container harness could be pushed out of memory. The
 * reader now decodes on first use and hands back its buffer uncopied.
 *
 * The test counts that work, the bytes decoded as text and the bytes copied
 * out of a typed array, rather than the process's RSS: RSS moves with the
 * allocator and with every other test in the process. It counts the two
 * decoders a caller reaches for, TextDecoder and Buffer#toString; that the
 * reader decodes nothing before `text` is asked for, by any API, is
 * tool-safety's own test (streams/file.test.ts, fs/read.test.ts).
 */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleSizeCheck } from "./index";

const MIB = 1024 * 1024;
let workspace: string;
const originalCwd = process.cwd();

beforeAll(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "tool-buildperf-mem-")));
  // Pseudo-random bytes, mostly invalid UTF-8, like a wasm or an image: as
  // text, nearly every byte becomes a two-byte U+FFFD. One MiB of them, repeated.
  const block = Buffer.alloc(MIB);
  let x = 12345;
  for (let i = 0; i < block.length; i += 4) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    block.writeUInt32LE(x, i);
  }
  writeFileSync(join(workspace, "app.wasm"), Buffer.alloc(64 * MIB, block));
  process.chdir(workspace);
}, 30_000); // writes 64 MiB

afterAll(() => {
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true });
});

test("a 64 MiB binary is weighed without decoding or copying it", async () => {
  // The first cut decoded all 64 MiB and copied all 64 MiB (RSS grew about
  // 290 MiB); the reader now does neither for a caller that needs only the
  // bytes. A Uint8Array's slice (the copy) is %TypedArray%.prototype.slice.
  const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as {
    slice(start?: number, end?: number): Uint8Array;
  };
  const decode = spyOn(TextDecoder.prototype, "decode");
  // Buffer#toString is native in Bun and does not go through TextDecoder:
  // an eager `Buffer.from(bytes.buffer, ...).toString("utf8")` decoded all
  // 64 MiB unseen by the spy above.
  const bufferText = spyOn(Buffer.prototype, "toString");
  const slice = spyOn(typedArray, "slice");
  let decoded = 0;
  let copied = 0;
  let out: { entries: Array<{ bytes: number }> };
  try {
    out = JSON.parse(
      String(
        await bundleSizeCheck.execute({ files: ["app.wasm"], algorithm: "none" }, {} as never),
      ),
    );
    for (const [input] of decode.mock.calls) {
      decoded += (input as { byteLength?: number } | undefined)?.byteLength ?? 0;
    }
    for (const buffer of bufferText.mock.contexts) {
      decoded += (buffer as { byteLength?: number } | undefined)?.byteLength ?? 0;
    }
    for (const result of slice.mock.results) {
      copied += (result.value as Uint8Array | undefined)?.byteLength ?? 0;
    }
  } finally {
    decode.mockRestore();
    bufferText.mockRestore();
    slice.mockRestore();
  }
  expect(out.entries[0]?.bytes).toBe(64 * MIB);
  expect(decoded).toBeLessThan(MIB);
  expect(copied).toBeLessThan(MIB);
}, 30_000);
