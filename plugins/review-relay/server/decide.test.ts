import assert from "node:assert/strict";
import { test } from "node:test";
import {
  commentsHash,
  decide,
  hashText,
  overallHashOf,
  unansweredMinutes,
  waitingThreads,
} from "./decide.ts";
import type { CommentsDoc, ReviewComment, StoredState, WaitingThread } from "./types.ts";

let seq = 0;

/** Comment factory; only `id` is required. List order, not createdAt, drives the logic. */
function make(overrides: Partial<ReviewComment> & Pick<ReviewComment, "id">): ReviewComment {
  seq += 1;
  return {
    parentId: undefined,
    path: "src/a.ts",
    line: 4,
    endLine: 4,
    body: `body of ${overrides.id}`,
    author: "reviewer",
    source: "human",
    createdAt: new Date(Date.UTC(2026, 11, 16, 9, 0, seq)).toISOString(),
    resolved: undefined,
    ...overrides,
  };
}

function doc(overall: string, comments: ReviewComment[]): CommentsDoc {
  return { overall, comments };
}

function stored(
  notified: Record<string, number>,
  overallHash: string,
): Pick<StoredState, "notified" | "overallHash"> {
  return { notified, overallHash };
}

function keyOf(comment: ReviewComment): string {
  return `${comment.id}:${hashText(comment.body)}`;
}

function waitingThread(key: string, createdAtMs: number): WaitingThread {
  return {
    key,
    threadId: "c1",
    last: make({ id: "c9", body: "q", createdAt: new Date(createdAtMs).toISOString() }),
    path: "src/a.ts",
    line: 1,
    endLine: 1,
  };
}

test("hashText is the first 16 hex chars of sha256", () => {
  assert.equal(hashText("hello"), "2cf24dba5fb0a30e");
});

test("a new human root is one waiting thread and fresh", () => {
  const root = make({ id: "c1", body: "please fix the loop" });
  const result = decide(doc("", [root]), stored({}, overallHashOf("")));
  assert.deepEqual(result.waiting.map((t) => t.key), [keyOf(root)]);
  const [thread] = result.waiting;
  assert.equal(thread.threadId, "c1");
  assert.equal(thread.last, root);
  assert.equal(thread.path, "src/a.ts");
  assert.equal(thread.line, 4);
  assert.equal(thread.endLine, 4);
  assert.deepEqual(result.fresh, result.waiting);
  assert.deepEqual(result.pruned, {});
  assert.equal(result.overallChanged, false);
  assert.equal(result.nextOverallHash, overallHashOf(""));
});

test("a human reply to an answered thread makes it waiting again, under the reply's key", () => {
  const root = make({ id: "c1", body: "question" });
  const agentReply = make({ id: "r1", parentId: "c1", source: "agent", body: "done" });
  const humanReply = make({ id: "r2", parentId: "c1", source: "human", body: "still wrong" });
  assert.deepEqual(waitingThreads(doc("", [root, agentReply])), []);
  const result = decide(doc("", [root, agentReply, humanReply]), stored({}, overallHashOf("")));
  assert.deepEqual(result.waiting.map((t) => t.key), [keyOf(humanReply)]);
  assert.equal(result.waiting[0].threadId, "c1");
  assert.notEqual(keyOf(humanReply), keyOf(root));
});

test("an agent reply clears the thread and prunes its key from notified", () => {
  const root = make({ id: "c1", body: "question" });
  const before = decide(doc("", [root]), stored({}, overallHashOf("")));
  const sentAt = 1_000_000;
  const after = decide(
    doc("", [root, make({ id: "r1", parentId: "c1", source: "agent", body: "fixed" })]),
    stored({ [before.waiting[0].key]: sentAt }, overallHashOf("")),
  );
  assert.deepEqual(after.waiting, []);
  assert.deepEqual(after.fresh, []);
  assert.deepEqual(after.pruned, {});
});

test("interleaved threads: the last comment in list order decides, order follows first comments", () => {
  const a1 = make({ id: "a1", path: "src/a.ts", body: "a question" });
  const b1 = make({ id: "b1", path: "src/b.ts", line: 10, endLine: 20, body: "b question" });
  const ra1 = make({ id: "ra1", parentId: "a1", source: "agent", body: "a answer" });
  const rb1 = make({ id: "rb1", parentId: "b1", source: "human", body: "b follow-up" });
  const ra2 = make({ id: "ra2", parentId: "a1", source: "human", body: "a again" });
  const threads = waitingThreads(doc("", [a1, b1, ra1, rb1, ra2]));
  // Thread a's last comment (ra2) sits after thread b's reply in the list.
  assert.deepEqual(threads.map((t) => t.threadId), ["a1", "b1"]);
  assert.deepEqual(threads.map((t) => t.key), [keyOf(ra2), keyOf(rb1)]);
  assert.equal(threads[0].path, "src/a.ts");
  assert.equal(threads[1].path, "src/b.ts");
  assert.equal(threads[1].line, 10);
  assert.equal(threads[1].endLine, 20);
});

test("a resolved thread is not waiting; a later human reply reopens it", () => {
  const resolvedRoot = make({ id: "c1", resolved: true, body: "question" });
  assert.deepEqual(waitingThreads(doc("", [resolvedRoot])), []);
  const root = make({ id: "c1", resolved: false, body: "question" });
  const agentReply = make({ id: "r0", parentId: "c1", source: "agent", body: "answer" });
  const humanReply = make({ id: "r1", parentId: "c1", source: "human", body: "again please" });
  const threads = waitingThreads(doc("", [root, agentReply, humanReply]));
  assert.deepEqual(threads.map((t) => t.key), [keyOf(humanReply)]);
  // Absent resolved behaves like false.
  const absentRoot = make({ id: "c1", body: "question" });
  assert.deepEqual(waitingThreads(doc("", [absentRoot, humanReply])).map((t) => t.key), [keyOf(humanReply)]);
});

test("an edited human comment gets a new key, so the thread is fresh again", () => {
  const oldRoot = make({ id: "c1", body: "old body" });
  const before = decide(doc("", [oldRoot]), stored({}, overallHashOf("")));
  const oldKey = before.waiting[0].key;
  const edited = make({ id: "c1", body: "edited body" });
  const after = decide(doc("", [edited]), stored({ [oldKey]: 123 }, overallHashOf("")));
  assert.equal(after.waiting[0].key, keyOf(edited));
  assert.notEqual(keyOf(edited), oldKey);
  assert.deepEqual(after.fresh.map((t) => t.key), [keyOf(edited)]);
  assert.deepEqual(after.pruned, {});
});

test("deleting the last human reply falls back to the previous last comment", () => {
  const root = make({ id: "c1", body: "question" });
  const humanReply = make({ id: "r1", parentId: "c1", source: "human", body: "follow-up" });
  // [root, humanReply] with the reply deleted: the root is last and human again.
  assert.deepEqual(waitingThreads(doc("", [root])).map((t) => t.key), [keyOf(root)]);
  // [root, agentReply, humanReply] with the reply deleted: the agent reply is last, so not waiting.
  const agentReply = make({ id: "r0", parentId: "c1", source: "agent", body: "answer" });
  const result = decide(doc("", [root, agentReply]), stored({ [keyOf(humanReply)]: 5 }, overallHashOf("")));
  assert.deepEqual(result.waiting, []);
  assert.deepEqual(result.pruned, {});
});

test("a reply whose root was deleted groups by parentId, with location and resolved from the group head", () => {
  const r1 = make({ id: "r1", parentId: "cX", path: "src/gone.ts", line: 1, endLine: 2, body: "one" });
  const r2 = make({ id: "r2", parentId: "cX", source: "agent", path: "src/other.ts", body: "two" });
  const r3 = make({ id: "r3", parentId: "cX", source: "human", body: "three" });
  const z = make({ id: "z", body: "z question" });
  const threads = waitingThreads(doc("", [r1, z, r2, r3]));
  assert.deepEqual(threads.map((t) => t.threadId), ["cX", "z"]);
  const [cx] = threads;
  assert.equal(cx.path, "src/gone.ts");
  assert.equal(cx.line, 1);
  assert.equal(cx.endLine, 2);
  assert.equal(cx.key, keyOf(r3));
  // Resolved is read from the group's first comment when the root is gone.
  const s1 = make({ id: "s1", parentId: "cY", resolved: true, body: "resolved" });
  const s2 = make({ id: "s2", parentId: "cY", source: "human", body: "still here" });
  assert.deepEqual(waitingThreads(doc("", [s1, s2])), []);
});

test("the overall comment set, cleared, then set again counts as changed the second time", () => {
  const comments = [make({ id: "c1" })];
  const blank = overallHashOf("");
  const setOnce = decide(doc("looks good overall", comments), stored({}, blank));
  assert.equal(setOnce.overallChanged, true);
  assert.equal(setOnce.nextOverallHash, overallHashOf("looks good overall"));
  const cleared = decide(doc("", comments), stored({}, setOnce.nextOverallHash));
  assert.equal(cleared.overallChanged, false); // blank is never a change
  assert.equal(cleared.nextOverallHash, blank); // but the hash moves to the blank value
  const setAgain = decide(doc("looks good overall", comments), stored({}, cleared.nextOverallHash));
  assert.equal(setAgain.overallChanged, true);
  const unchanged = decide(doc("looks good overall", comments), stored({}, setOnce.nextOverallHash));
  assert.equal(unchanged.overallChanged, false);
  const whitespace = decide(doc("   ", comments), stored({}, setOnce.nextOverallHash));
  assert.equal(whitespace.overallChanged, false);
});

test("commentsHash ignores moves, authors and times, but not edits, resolution, replies or the overall", () => {
  const base = doc("summary", [make({ id: "c1", body: "b" })]);
  const moved = doc("summary", [
    make({
      id: "c1",
      body: "b",
      path: "src/moved.ts",
      line: 99,
      endLine: 100,
      author: "someone else",
      createdAt: "2020-01-01T00:00:00.000Z",
    }),
  ]);
  assert.equal(commentsHash(moved), commentsHash(base));
  const explicitFalse = doc("summary", [make({ id: "c1", body: "b", resolved: false })]);
  assert.equal(commentsHash(explicitFalse), commentsHash(base));
  const edited = doc("summary", [make({ id: "c1", body: "changed" })]);
  assert.notEqual(commentsHash(edited), commentsHash(base));
  const resolved = doc("summary", [make({ id: "c1", body: "b", resolved: true })]);
  assert.notEqual(commentsHash(resolved), commentsHash(base));
  const withReply = doc("summary", [
    make({ id: "c1", body: "b" }),
    make({ id: "r1", parentId: "c1", source: "agent", body: "b" }),
  ]);
  assert.notEqual(commentsHash(withReply), commentsHash(base));
  const otherOverall = doc("different", [make({ id: "c1", body: "b" })]);
  assert.notEqual(commentsHash(otherOverall), commentsHash(base));
});

test("decide prunes notified to the keys still waiting and never adds fresh keys", () => {
  const t1 = make({ id: "c1", body: "one" });
  const t2 = make({ id: "c2", body: "two", path: "src/b.ts" });
  const answered = make({ id: "c3", body: "gone", path: "src/c.ts" });
  const agentReply = make({ id: "r3", parentId: "c3", source: "agent", body: "done" });
  const sentAt = 42;
  const result = decide(
    doc("", [t1, t2, answered, agentReply]),
    stored({ [keyOf(t1)]: sentAt, [keyOf(answered)]: sentAt, "stale:key": sentAt }, overallHashOf("")),
  );
  // c1 is notified and still waiting (not fresh), c2 is fresh, c3 and the stale key are pruned.
  assert.deepEqual(result.waiting.map((t) => t.threadId), ["c1", "c2"]);
  assert.deepEqual(result.fresh.map((t) => t.threadId), ["c2"]);
  assert.deepEqual(result.pruned, { [keyOf(t1)]: sentAt });
});

test("unansweredMinutes is undefined at exactly 10 minutes, set a minute later", () => {
  const sentAt = Date.UTC(2026, 11, 16, 9, 0, 0);
  const thread = waitingThread("k1", sentAt - 60_000);
  assert.equal(unansweredMinutes([thread], { k1: sentAt }, sentAt + 10 * 60_000), undefined);
  assert.equal(unansweredMinutes([thread], { k1: sentAt }, sentAt + 10 * 60_000 + 1), 10);
  assert.equal(unansweredMinutes([thread], { k1: sentAt }, sentAt + 32 * 60_000), 32);
});

test("unansweredMinutes counts from the later of createdAt and the send time", () => {
  const t0 = Date.UTC(2026, 11, 16, 9, 0, 0);
  // The comment came 5 minutes after the send: the age counts from the comment.
  const lateComment = waitingThread("k1", t0 + 5 * 60_000);
  assert.equal(unansweredMinutes([lateComment], { k1: t0 }, t0 + 20 * 60_000), 15);
  // The send came 5 minutes after the comment: the age counts from the send.
  const lateSend = waitingThread("k1", t0);
  assert.equal(unansweredMinutes([lateSend], { k1: t0 + 5 * 60_000 }, t0 + 20 * 60_000), 15);
});

test("unansweredMinutes reports the longest-waiting thread and ignores unnotified ones", () => {
  const t0 = Date.UTC(2026, 11, 16, 9, 0, 0);
  const oldest = waitingThread("k1", t0);
  const newest = waitingThread("k2", t0 + 30 * 60_000);
  const unnotified = waitingThread("k3", t0 - 60 * 60_000);
  const notified = { k1: t0, k2: t0 + 30 * 60_000 };
  assert.equal(unansweredMinutes([unnotified, oldest, newest], notified, t0 + 45 * 60_000), 45);
  assert.equal(unansweredMinutes([unnotified], {}, t0 + 45 * 60_000), undefined);
  assert.equal(unansweredMinutes([], notified, t0 + 45 * 60_000), undefined);
});
