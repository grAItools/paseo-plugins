import assert from "node:assert/strict";
import test from "node:test";
import type { ReviewStatus } from "../shared/contracts.ts";
import { pillLabel, sendLabel } from "./pill-labels.ts";

function status(overrides: Partial<ReviewStatus> = {}): ReviewStatus {
  return {
    connected: true,
    waiting: 0,
    unsent: 0,
    overallUnsent: false,
    online: true,
    tmpdir: "/tmp/review-relay-test",
    mode: "immediate",
    ...overrides,
  };
}

test("pillLabel precedence and mode labels", () => {
  const cases: Array<{ name: string; status: ReviewStatus; expected: string }> = [
    {
      name: "offline beats held, failed, and mode",
      status: status({ online: false, held: true, failed: true, mode: "review", unsent: 3, waiting: 5 }),
      expected: "Review · offline",
    },
    {
      name: "held beats failed and mode",
      status: status({ held: true, failed: true, mode: "review", unsent: 3, waiting: 5 }),
      expected: "Review · on hold",
    },
    {
      name: "failed beats mode",
      status: status({ failed: true, mode: "review", unsent: 3, waiting: 5 }),
      expected: "Review · failed",
    },
    {
      name: "review mode counts unsent",
      status: status({ mode: "review", unsent: 4, waiting: 9 }),
      expected: "Review · 4 pending",
    },
    {
      name: "immediate mode counts waiting",
      status: status({ mode: "immediate", unsent: 4, waiting: 9 }),
      expected: "Review · 9 waiting",
    },
  ];
  for (const { name, status: value, expected } of cases) {
    assert.equal(pillLabel(value), expected, name);
  }
});

test("sendLabel in review mode always offers Submit review with unsent", () => {
  const cases: Array<{ name: string; status: ReviewStatus; expected: string }> = [
    {
      name: "online review",
      status: status({ mode: "review", unsent: 2 }),
      expected: "Submit review (2)",
    },
    {
      name: "offline review",
      status: status({ mode: "review", unsent: 2, online: false }),
      expected: "Submit review (2)",
    },
    {
      name: "failed review",
      status: status({ mode: "review", unsent: 2, failed: true }),
      expected: "Submit review (2)",
    },
    {
      name: "held review",
      status: status({ mode: "review", unsent: 2, held: true }),
      expected: "Submit review (2)",
    },
  ];
  for (const { name, status: value, expected } of cases) {
    assert.equal(sendLabel(value), expected, name);
  }
});

test("sendLabel in immediate mode", () => {
  const cases: Array<{ name: string; status: ReviewStatus; expected: string | null }> = [
    {
      name: "failed retries even when held",
      status: status({ failed: true, held: true, unsent: 2, overallUnsent: true }),
      expected: "Retry",
    },
    {
      name: "offline retries",
      status: status({ online: false, unsent: 2, overallUnsent: true }),
      expected: "Retry",
    },
    {
      name: "held sends",
      status: status({ held: true }),
      expected: "Send",
    },
    {
      name: "unsent threads send",
      status: status({ unsent: 1 }),
      expected: "Send",
    },
    {
      name: "overallUnsent alone sends",
      status: status({ overallUnsent: true }),
      expected: "Send",
    },
    {
      name: "nothing to send gives null",
      status: status({ online: true, failed: false, held: false, unsent: 0, overallUnsent: false }),
      expected: null,
    },
  ];
  for (const { name, status: value, expected } of cases) {
    assert.equal(sendLabel(value), expected, name);
  }
});

test("every label fits the pill's 18 characters for counts below 10", () => {
  const states = [
    status({ online: false }),
    status({ held: true }),
    status({ failed: true }),
    status({ mode: "review", unsent: 9 }),
    status({ waiting: 9 }),
  ];
  for (const value of states) assert.ok(pillLabel(value).length <= 18, pillLabel(value));
});
