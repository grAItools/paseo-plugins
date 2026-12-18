import assert from "node:assert/strict";
import { test } from "node:test";
import { excerpt, notificationMessage, quote, startMessage } from "./messages.ts";
import type { ReviewComment, WaitingThread } from "./types.ts";

function thread(o: {
  threadId: string;
  path?: string;
  line?: number;
  endLine?: number;
  body?: string;
}): WaitingThread {
  const path = o.path ?? "src/a.ts";
  const line = o.line ?? 3;
  const endLine = o.endLine ?? 3;
  const body = o.body ?? "please fix";
  const last: ReviewComment = {
    id: `c-${o.threadId}`,
    parentId: undefined,
    path,
    line,
    endLine,
    body,
    author: "reviewer",
    source: "human",
    createdAt: "2026-12-16T09:00:00.000Z",
    resolved: undefined,
  };
  return { key: `key-${o.threadId}`, threadId: o.threadId, last, path, line, endLine };
}

test("quote wraps in double quotes and escapes backslashes and double quotes", () => {
  assert.equal(quote("/usr/local/bin/review-relay"), '"/usr/local/bin/review-relay"');
  assert.equal(quote("/opt/my tools/review-relay"), '"/opt/my tools/review-relay"');
  // Input characters: C:\tools "relay" — output escapes both `\` and `"`.
  assert.equal(quote("C:\\tools \"relay\""), "\"C:\\\\tools \\\"relay\\\"\"");
});

test("excerpt collapses whitespace, trims, and cuts to 120 characters with an ellipsis", () => {
  assert.equal(excerpt("  one\n\n  two\t three  "), "one two three");
  const exactly120 = "x".repeat(120);
  assert.equal(excerpt(exactly120), exactly120);
  assert.equal(excerpt("y".repeat(130)), `y`.repeat(119) + "…");
  assert.equal(excerpt("y".repeat(130)).length, 120);
  assert.equal(excerpt("a".repeat(60) + "\n\n" + "b".repeat(80)).length, 120);
});

test("startMessage quotes the commands and states the rules and current state", () => {
  const text = startMessage({
    binaryPath: "/opt/tools/review-relay",
    root: "/home/me/proj ect",
    waitingCount: 2,
    hasOverall: true,
  });
  assert.ok(text.startsWith("Review Relay:"));
  assert.ok(text.includes('"/opt/tools/review-relay" --workspace "/home/me/proj ect" comments list --unresolved'));
  assert.ok(
    text.includes(
      '"/opt/tools/review-relay" --workspace "/home/me/proj ect" comments reply ID --path P --line N [--end-line M] --body …',
    ),
  );
  assert.ok(text.includes("Read the overall comment"));
  assert.ok(text.includes("zero-based"));
  assert.ok(text.includes("A reply moves the whole thread"));
  assert.ok(text.includes("Don't reply to resolved threads"));
  assert.ok(text.includes("don't resolve or delete threads unless I ask"));
  assert.ok(text.includes("You'll be told here when there are new comments"));
  assert.ok(text.includes("2 threads are waiting now."));
  assert.ok(text.includes("The overall comment is set."));
  // The tools are named as the other way to answer, next to the command line.
  assert.ok(text.includes("`review_relay_*` tools"));
  assert.ok(text.includes("`review_relay_list_comments`"));
  assert.ok(text.includes("`review_relay_reply`"));
});

test("startMessage leaves out the counts at zero and the overall sentence when unset", () => {
  const text = startMessage({ binaryPath: "review-relay", root: "/repo", waitingCount: 0, hasOverall: false });
  assert.ok(!text.includes("waiting now"));
  assert.ok(!text.includes("The overall comment is set."));
  assert.ok(text.includes("overall comment")); // still told to read it
  const single = startMessage({ binaryPath: "review-relay", root: "/repo", waitingCount: 1, hasOverall: false });
  assert.ok(single.includes("1 thread is waiting now."));
});

test("notificationMessage lists one line per thread with zero-based ranges", () => {
  const text = notificationMessage({
    binaryPath: "/opt/tools/review-relay",
    root: "/repo",
    threads: [
      thread({ threadId: "abc", line: 3, endLine: 3 }),
      thread({ threadId: "def", path: "src/b.ts", line: 10, endLine: 42 }),
      thread({ threadId: "ghi", line: 7, endLine: 2 }),
    ],
    overallChanged: false,
  });
  assert.ok(text.startsWith("Review Relay: new comments"));
  assert.ok(text.includes('- abc src/a.ts:3 (zero-based) "please fix"'));
  assert.ok(text.includes('- def src/b.ts:10-42 (zero-based) "please fix"'));
  // A range is only shown when endLine is greater than line.
  assert.ok(text.includes("- ghi src/a.ts:7 (zero-based)"));
  assert.ok(!text.includes("The overall comment changed."));
  assert.ok(text.includes('"/opt/tools/review-relay" --workspace "/repo" comments list --unresolved'));
  assert.ok(text.includes("comments reply ID"));
  assert.ok(text.includes("zero-based"));
  assert.ok(text.includes("a reply moves the whole thread"));
  // The tools are named as the other way to answer, next to the command line.
  assert.ok(text.includes("`review_relay_*` tools"));
  assert.ok(text.includes("`review_relay_list_comments`"));
  assert.ok(text.includes("`review_relay_reply`"));
});

test("notificationMessage collapses whitespace in excerpts", () => {
  const text = notificationMessage({
    binaryPath: "review-relay",
    root: "/repo",
    threads: [thread({ threadId: "t1", body: "line one\n  line two\t three" })],
    overallChanged: false,
  });
  assert.ok(text.includes('- t1 src/a.ts:3 (zero-based) "line one line two three"'));
});

test("notificationMessage mentions the overall comment only when it changed", () => {
  const changed = notificationMessage({
    binaryPath: "review-relay",
    root: "/repo",
    threads: [thread({ threadId: "t1" })],
    overallChanged: true,
  });
  assert.ok(changed.includes("The overall comment changed."));
  // With no threads but a changed overall comment, that sentence is the whole news.
  const onlyOverall = notificationMessage({
    binaryPath: "review-relay",
    root: "/repo",
    threads: [],
    overallChanged: true,
  });
  assert.ok(onlyOverall.startsWith("Review Relay: new comments"));
  assert.ok(onlyOverall.includes("The overall comment changed."));
  assert.ok(!onlyOverall.includes("\n- "));
});
