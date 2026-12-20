/** HtmlFrame rejects the JSON for one message above 4 MiB when encoded as UTF-8. */
export const MAX_FRAME_MESSAGE_BYTES = 4 * 1024 * 1024;

/**
 * Pieces of at most 1 Mi chars. JSON has no literal control characters, and even a surrogate half
 * costs at most three UTF-8 bytes, so a piece's escaped wrapper stays below 3 MiB—well under 4 MiB.
 */
export const SHARD_PIECE_CHARS = 1024 * 1024;

export interface ShardMessage {
  v: 1;
  shard: { id: string; count: number };
  index: number;
  piece: string;
}

/** Split JSON text without changing it; concatenating `piece` values recreates the exact text. */
export function shard<Message>(message: Message): (Message | ShardMessage)[] {
  const whole = JSON.stringify(message);
  if (whole === undefined) throw new Error("cannot shard an unserializable message");
  if (whole.length <= SHARD_PIECE_CHARS) return [message];
  const id = Math.random().toString(36).slice(2);
  const pieces: string[] = [];
  for (let at = 0; at < whole.length; at += SHARD_PIECE_CHARS) {
    pieces.push(whole.slice(at, at + SHARD_PIECE_CHARS));
  }
  return pieces.map((piece, index) => ({ v: 1, shard: { id, count: pieces.length }, index, piece }));
}
