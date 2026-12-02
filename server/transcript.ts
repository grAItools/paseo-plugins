import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface TranscriptFacts {
  /** Start of the request behind the last response, in ms since the epoch. */
  requestStartedAt: number;
  /** True when every cache breakpoint of that request asks for the 1 h TTL. */
  oneHourCache: boolean;
  model: string;
  /** The last compaction in the part that was read. */
  lastCompactionAt: number | null;
  compactedSinceResponse: boolean;
  /** Claude subagents, workflows and background commands that have not reported back. */
  unfinishedTasks: number;
  /** A cron was created, or a wake-up scheduled in the last hour before `now`. */
  scheduledWork: boolean;
}

export type TranscriptResult = { ok: true; facts: TranscriptFacts } | { ok: false; reason: string };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Entry = any;

const HOUR = 3_600_000;
const REPORT_TYPES = new Set(["user", "attachment", "queue-operation"]);

/** Reads facts from transcript lines, oldest first; tasks launched before the first line are not seen. Lines that are not JSON are ignored. */
export function parseTranscript(lines: string[], now: number): TranscriptResult {
  const requests = new Map<string, Entry>();
  const running = new Set<string>();
  let last: Entry = null;
  let lastCompactionAt: number | null = null;
  let compactedSinceResponse = false;
  let scheduledWork = false;

  for (const line of lines) {
    let entry: Entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry === null || typeof entry !== "object" || entry.isSidechain) continue;
    // A report has a status; events of a running monitor have none. Other entry types only quote reports.
    if (REPORT_TYPES.has(entry.type) && line.includes("<status>"))
      for (const match of line.matchAll(/<task-id>([^<]+)<\/task-id>/g)) running.delete(match[1]!);

    if (entry.type === "api-request" && typeof entry.id === "string") requests.set(entry.id, entry);
    if (entry.subtype === "compact_boundary") {
      lastCompactionAt = Date.parse(entry.timestamp);
      compactedSinceResponse = true;
    }
    const result = entry.toolUseResult;
    if (result !== null && typeof result === "object") {
      if (result.status === "async_launched" && result.agentId) running.add(result.agentId);
      if (result.backgroundTaskId) running.add(result.backgroundTaskId);
      if (result.resumedAgentId) running.add(result.resumedAgentId);
    }
    if (entry.type !== "assistant") continue;
    last = entry;
    compactedSinceResponse = false;
    for (const block of Array.isArray(entry.message?.content) ? entry.message.content : []) {
      if (block?.type !== "tool_use") continue;
      if (block.name === "CronCreate") scheduledWork = true;
      if (block.name === "ScheduleWakeup" && now - Date.parse(entry.timestamp) < HOUR) scheduledWork = true;
    }
  }

  if (last === null) return { ok: false, reason: "no response in transcript" };
  if (last.message?.model === "<synthetic>") return { ok: false, reason: "last response is an error" };
  const request = requests.get(last.requestRef);
  const requestStartedAt = Date.parse(request?.timestamp);
  if (!Number.isFinite(requestStartedAt)) return { ok: false, reason: "request of last response not found" };
  const ttls = (Array.isArray(request.cacheControl) ? request.cacheControl : []).map((c: Entry) => c?.value?.ttl);
  return {
    ok: true,
    facts: {
      requestStartedAt,
      oneHourCache: ttls.length > 0 && ttls.every((ttl: unknown) => ttl === "1h"),
      model: String(last.message?.model),
      lastCompactionAt,
      compactedSinceResponse,
      unfinishedTasks: running.size,
      scheduledWork,
    },
  };
}

const TAIL_BYTES = 2 * 1024 * 1024;

async function findTranscript(sessionId: string): Promise<string | null> {
  const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  let newest: { path: string; mtime: number } | null = null;
  for (const project of await readdir(root)) {
    const path = join(root, project, `${sessionId}.jsonl`);
    const info = await stat(path).catch(() => null);
    if (info && (newest === null || info.mtimeMs > newest.mtime)) newest = { path, mtime: info.mtimeMs };
  }
  return newest?.path ?? null;
}

/** Reads the end of the transcript, or all of it when `whole` is set. */
export async function readTranscript(sessionId: string, now: number, whole: boolean): Promise<TranscriptResult> {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return { ok: false, reason: "unexpected session ID" };
  try {
    const path = await findTranscript(sessionId);
    if (path === null) return { ok: false, reason: "transcript not found" };
    const file = await open(path, "r");
    try {
      const { size } = await file.stat();
      const start = whole ? 0 : Math.max(0, size - TAIL_BYTES);
      const buffer = Buffer.alloc(size - start);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
      // A first line cut in half is not JSON and is ignored.
      const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
      return parseTranscript(lines, now);
    } finally {
      await file.close();
    }
  } catch (error) {
    return { ok: false, reason: `transcript unreadable: ${(error as NodeJS.ErrnoException).code ?? "error"}` };
  }
}
