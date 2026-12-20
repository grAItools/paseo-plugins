import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { MAX_FRAME_MESSAGE_BYTES, SHARD_PIECE_CHARS, shard } from "./viewer-shard.ts";

const response = (body: unknown) => ({ v: 1 as const, type: "response" as const, id: 7, status: 200, body });

function assertWithinLimit(pieces: unknown[]): void {
  for (const piece of pieces) {
    assert.ok(Buffer.byteLength(JSON.stringify(piece), "utf8") <= MAX_FRAME_MESSAGE_BYTES);
  }
}

test("shard passes small messages through unchanged", () => {
  const message = response({ files: [] });
  assert.deepEqual(shard(message), [message]);
});

test("escape-dense pieces each stay below the UTF-8 frame limit", () => {
  const message = response('"\\'.repeat(SHARD_PIECE_CHARS + 100));
  const pieces = shard(message);
  assert.ok(pieces.length > 1);
  assertWithinLimit(pieces);
});

test("CJK and emoji pieces each stay below the UTF-8 frame limit", () => {
  const cjk = shard(response("评审😀".repeat(SHARD_PIECE_CHARS / 2)));
  assert.ok(cjk.length > 1);
  assertWithinLimit(cjk);
  const emoji = shard(response("😀".repeat(SHARD_PIECE_CHARS)));
  assert.ok(emoji.length > 1);
  assertWithinLimit(emoji);
});
