import assert from "node:assert/strict";
import test from "node:test";
import type { BinaryLocation, BinaryLocations } from "../shared/contracts.ts";
import { describeLocation, hasProblem, locationLines, lookupSummary } from "./lookup-labels.ts";

const BIN = "/home/user/.local/bin/review-relay";

/** All four places empty, as on a machine with nothing installed. */
function empty(): BinaryLocation[] {
  return [
    { source: "setting", where: "", state: "unset", detail: "not set" },
    { source: "extension", where: "/p/extensions.json", state: "missing", detail: "not installed" },
    { source: "download", where: "/p/bin", state: "missing", detail: "nothing downloaded" },
    { source: "path", where: "PATH", state: "missing", detail: "not in any of the 3 PATH folders" },
  ];
}

function report(changes: Partial<Record<BinaryLocation["source"], Partial<BinaryLocation>>>, rest: Partial<BinaryLocations> = {}): BinaryLocations {
  return {
    locations: empty().map((location) => ({ ...location, ...changes[location.source] })),
    used: null,
    ...rest,
  };
}

test("each state of a place reads as a few words", () => {
  assert.equal(describeLocation({ source: "path", where: "PATH", state: "found", path: BIN, version: "0.12.0" }), `0.12.0 at ${BIN}`);
  assert.equal(describeLocation({ source: "extension", where: "/x", state: "too-old", path: "/x", version: "0.9.0" }), "0.9.0 at /x, too old");
  assert.equal(
    describeLocation({ source: "setting", where: "/s", state: "failed", path: "/s", detail: "exec format error" }),
    "/s does not run (exec format error)",
  );
  assert.equal(describeLocation({ source: "setting", where: "", state: "unset" }), "not set");
  assert.equal(describeLocation({ source: "setting", where: "/s", state: "missing" }), "nothing at /s");
  assert.equal(describeLocation(empty()[1]!), "not installed (/p/extensions.json)");
  assert.equal(describeLocation({ source: "extension", where: "/e/review-relay", state: "missing" }), "nothing at /e/review-relay");
  assert.equal(describeLocation(empty()[2]!), "nothing downloaded (/p/bin)");
  assert.equal(describeLocation(empty()[3]!), "not in any of the 3 PATH folders");
});

test("the list has one line per place, in order, the place in use marked", () => {
  const lines = locationLines(report({ path: { state: "found", path: BIN, version: "0.12.0" } }, { used: "path" })).split("\n");
  assert.deepEqual(lines, [
    "1. The binary path setting: not set",
    "2. The Review Relay extension in paseo-vscode: not installed (/p/extensions.json)",
    "3. The plugin's downloads: nothing downloaded (/p/bin)",
    `4. The daemon's PATH: 0.12.0 at ${BIN} (in use)`,
  ]);
});

test("a binary in use before the downloads needs no download", () => {
  for (const source of ["setting", "extension", "download"] as const) {
    const answer = lookupSummary(report({ [source]: { state: "found", path: BIN, version: "0.12.0" } }, { used: source }));
    assert.equal(answer.label, "Uses review-relay 0.12.0");
    assert.match(answer.hint ?? "", /No download is needed\.$/);
    assert.equal(answer.error, undefined);
  }
});

test("a binary in use from PATH says a download would replace it", () => {
  const answer = lookupSummary(report({ path: { state: "found", path: BIN, version: "0.12.0" } }, { used: "path" }));
  assert.equal(answer.hint, `${BIN}, from the daemon's PATH. A download would be used instead, since the plugin's downloads come before PATH.`);
});

test("a too-old binary is an error, and only one on PATH is fixed by downloading", () => {
  const onPath = lookupSummary(
    report({ path: { state: "too-old", path: BIN, version: "0.9.0" } }, { error: "review-relay 0.9.0 is too old." }),
  );
  assert.equal(onPath.label, "The first binary found is too old");
  assert.equal(onPath.error, "review-relay 0.9.0 is too old. Downloading fixes this, since the plugin's downloads come before PATH.");
  const inExtension = lookupSummary(
    report({ extension: { state: "too-old", path: "/x", version: "0.9.0" } }, { error: "review-relay 0.9.0 is too old." }),
  );
  assert.equal(inExtension.error, "review-relay 0.9.0 is too old.");
});

test("nothing found offers the download and the setting", () => {
  const answer = lookupSummary(report({}));
  assert.equal(answer.label, "No review-relay found");
  assert.match(answer.hint ?? "", /Download it below, or set the binary path\./);
});

test("the list opens by itself only for a binary that is too old or does not run", () => {
  assert.equal(hasProblem(report({})), false);
  assert.equal(hasProblem(report({ path: { state: "found", path: BIN, version: "0.12.0" } }, { used: "path" })), false);
  assert.equal(hasProblem(report({ setting: { state: "failed", path: "/s", detail: "x" } })), true);
  assert.equal(hasProblem(report({ extension: { state: "too-old", path: "/x", version: "0.9.0" } })), true);
});
