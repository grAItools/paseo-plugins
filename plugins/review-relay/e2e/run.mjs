#!/usr/bin/env node
// End-to-end tests of the review-relay plugin in a temporary Paseo daemon. Run by hand, never in CI:
//   node plugins/review-relay/e2e/run.mjs
// Needs the Paseo desktop app running (for its bundled CLI), ~/.local/bin/review-relay and a Claude
// login. Plan, isolation rules and pass criteria: dev/docs/review-relay/e2e.md.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PLUGIN_DIR, REVIEW_RELAY_BINARY, TestEnv, sleep, until } from "./lib.mjs";

const MODEL = { provider: "claude", model: "claude-haiku-5-5", modeId: "bypassPermissions" };
const SETTLE = 8; // seconds to wait for a message that must not come
const NEW_COMMENTS = "Review Relay: new comments";
const ONE_LINE = "Keep every reply to one line.";

const results = [];
function record(step, ok, evidence) {
  results.push({ step, ok, evidence });
  console.log(`${ok === true ? "PASS" : ok === false ? "FAIL" : "INCONCLUSIVE"}  ${step}${evidence ? `: ${evidence}` : ""}`);
}
function check(step, condition, evidence) {
  record(step, Boolean(condition), evidence);
  return Boolean(condition);
}

// Exit codes: 0 all passed, 1 a failure or a leftover process, 2 inconclusive only, 3 another run active.
const lock = path.join(tmpdir(), "rr-e2e.lock");
let lockFd;
try {
  lockFd = openSync(lock, "wx");
} catch {
  console.error(`another run holds ${lock}; remove it if no run is active`);
  process.exit(3);
}


// The binary download: a local server stands in for GitHub's release downloads. It serves the real
// pinned archive, fetched from GitHub once per run, or a copy with one byte changed.
const PIN_SOURCE = readFileSync(path.join(PLUGIN_DIR, "server", "pin.ts"), "utf8");
const PIN_VERSION = PIN_SOURCE.match(/version: "([^"]+)"/)[1];
const GO_PLATFORM = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`;
const ASSET = `/v${PIN_VERSION}/review-relay-${GO_PLATFORM}.tar.gz`;
const releases = { server: null, body: null, requests: 0 };

async function startReleaseServer() {
  releases.server = createServer((req, res) => {
    releases.requests += 1;
    if (req.url !== ASSET || releases.body === null) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/gzip", "content-length": releases.body.length }).end(releases.body);
  });
  await new Promise((resolve, reject) => {
    releases.server.once("error", reject);
    releases.server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${releases.server.address().port}`;
}
async function stopReleaseServer() {
  if (!releases.server) return;
  releases.server.closeAllConnections?.();
  await new Promise((resolve) => releases.server.close(() => resolve()));
  releases.server = null;
}

let env;
let c;
const rpc = (method, input) => c.invokePluginRpc("review-relay", method, input);

async function settings(patch) {
  const read = await rpc("settings.review-relay.read", {});
  const written = await rpc("settings.review-relay.write", { revision: read.revision, values: { ...read.values, ...patch } });
  if (written.status !== "saved") throw new Error(`settings write: ${JSON.stringify(written)}`);
}

async function status(id) {
  const fetched = await c.fetchAgent(id);
  return fetched?.agent?.status ?? fetched?.status ?? null;
}
/** Waits for a turn to end; an agent in error, or closed, is a failure here. */
const idle = (id, ms = 240_000) =>
  until(`agent ${id.slice(0, 8)} idle`, async () => {
    const s = await status(id);
    if (s === "error" || s === "closed") throw new Error(`agent ${id.slice(0, 8)} is ${s}`);
    return s === "idle";
  }, ms, 2000);

async function createAgent(repo, title, prompt) {
  const created = await c.createAgent({ ...MODEL, cwd: repo, env: env.agentEnv, title, initialPrompt: prompt });
  await idle(created.id);
  env.snapshot();
  return created.id;
}

/** The user messages of an agent, in order, from its timeline: the plugin's notifications are among them. */
async function userMessages(id) {
  const payload = await c.fetchAgentTimeline(id);
  return (payload?.entries ?? [])
    .filter((entry) => entry?.item?.type === "user_message" && typeof entry.item.text === "string")
    .map((entry) => ({ text: entry.item.text, messageId: entry.item.messageId, time: Date.parse(entry.timestamp) || null }));
}
const notifications = async (id) => (await userMessages(id)).filter((m) => m.text.includes(NEW_COMMENTS));
const fetchTimeout = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
const timeline = async (id) => JSON.stringify(await c.fetchAgentTimeline(id));
async function prompts(id) {
  const index = await c.listAgentTimelinePrompts(id);
  return JSON.stringify(index);
}
const count = (text, needle) => text.split(needle).length - 1;

function endpoint(root) {
  const found = env.reviewEndpoint().find((d) => d.root === root);
  if (!found) throw new Error(`no review server descriptor for ${root}`);
  return found.endpoint.replace(/\/$/, "");
}
async function comment(root, body, line = 0) {
  const res = await fetchTimeout(`${endpoint(root)}/v1/comments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "example.ts", line, body, source: "human" }),
  });
  if (res.status !== 201) throw new Error(`POST /v1/comments: ${res.status}`);
  return Date.now();
}

/** Posts a human comment and returns the comment the review server wrote. */
async function commentJson(root, body, line = 0) {
  const res = await fetchTimeout(`${endpoint(root)}/v1/comments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "example.ts", line, body, source: "human" }),
  });
  if (res.status !== 201) throw new Error(`POST /v1/comments: ${res.status}`);
  return (await res.json()).comment;
}
async function reviewComments(root) {
  const res = await fetchTimeout(`${endpoint(root)}/v1/comments`);
  return (await res.json()).comments ?? [];
}
/** Sends a prompt, waits for the turn, and returns the names of the tools it called and its timeline entries as JSON. */
async function turn(id, text) {
  const from = ((await c.fetchAgentTimeline(id))?.entries ?? []).length;
  await c.sendAgentMessage(id, text);
  await until(`turn of ${id.slice(0, 8)}`, async () => (await status(id)) === "idle" && ((await c.fetchAgentTimeline(id))?.entries ?? []).length > from + 1, 240_000, 1500);
  const entries = ((await c.fetchAgentTimeline(id))?.entries ?? []).slice(from);
  return { calls: entries.filter((e) => e?.item?.type === "tool_call").map((e) => String(e.item.name ?? "")), text: JSON.stringify(entries) };
}

/** Daemon log lines (all rotated files of the test home), parsed. */
function logLines() {
  const lines = [];
  for (const file of env.daemonLogFiles()) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {} // rotated away between the listing and the read
    for (const line of text.split("\n")) {
      try {
        lines.push(JSON.parse(line));
      } catch {}
    }
  }
  return lines;
}

function agentRecord(id) {
  const dir = path.join(env.home, "agents");
  for (const project of existsSync(dir) ? readdirSync(dir) : []) {
    const file = path.join(dir, project, `${id}.json`);
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  }
  return null;
}

/** C's queue rows now, read-only from the test daemon's database. */
function queueRows(recipient) {
  let db = null;
  try {
    db = new DatabaseSync(path.join(env.home, "paseo.db"), { readOnly: true });
    return db.prepare("select id_json from agent_message_queue_items where recipient_id = ?").all(recipient);
  } catch {
    return null; // the database was busy: unknown, not empty
  } finally {
    db?.close();
  }
}

/** Polls the test daemon's queue table read-only and keeps the first sighting of each item. */
function queueWatcher(recipient) {
  const seen = new Map();
  let db = null;
  const timer = setInterval(() => {
    try {
      db ??= new DatabaseSync(path.join(env.home, "paseo.db"), { readOnly: true });
      for (const row of db.prepare("select id_json, enqueued_at, text_json from agent_message_queue_items where recipient_id = ?").all(recipient)) {
        if (!seen.has(row.id_json)) seen.set(row.id_json, { enqueuedAt: Date.parse(row.enqueued_at), text: row.text_json, seenAt: Date.now() });
      }
    } catch {}
  }, 50);
  return {
    seen,
    stop() {
      clearInterval(timer);
      try {
        db?.close();
      } catch {}
    },
  };
}

async function downloadChecks() {
  const binDir = path.join(env.home, "plugin-data", "review-relay", "bin");
  const entries = () => (existsSync(binDir) ? readdirSync(binDir) : []);
  let real;
  try {
    const res = await fetch(`https://github.com/statiolake/review-relay/releases/download${ASSET}`, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    real = Buffer.from(await res.arrayBuffer());
  } catch (error) {
    record("0 download: a wrong checksum installs nothing", null, `could not fetch the release from GitHub: ${error?.message ?? error}`);
    record("0 download: the pinned release installs and runs", null, "no release to serve");
    return;
  }

  const corrupted = Buffer.from(real);
  corrupted[corrupted.length >> 1] ^= 0xff;
  releases.body = corrupted;
  const before = releases.requests;
  const bad = await rpc("review.install", {});
  check("0 download: a wrong checksum installs nothing",
    bad.ok === false && /checksum does not match/.test(bad.error ?? "") && (bad.error ?? "").includes("127.0.0.1") &&
      releases.requests > before && entries().length === 0,
    `${bad.error ?? JSON.stringify(bad)}; bin folder: [${entries().join(", ")}]`);

  const downloadPlace = async () => (await rpc("review.binary.locations", {})).locations.find((l) => l.source === "download");
  const empty = await downloadPlace();
  check("0 binary lookup: the downloads place is empty before the download",
    empty?.state === "missing" && empty?.where === binDir, JSON.stringify(empty));

  releases.body = real;
  const good = await rpc("review.install", {});
  const expectedPath = path.join(binDir, PIN_VERSION, "review-relay");
  let reported = "";
  try {
    reported = execFileSync(expectedPath, ["version"], { env: env.env, encoding: "utf8", timeout: 15_000 }).trim();
  } catch (error) {
    reported = `version failed: ${error?.message ?? error}`;
  }
  check("0 download: the pinned release installs and runs",
    good.ok === true && good.version === PIN_VERSION && good.path === expectedPath && reported.includes(PIN_VERSION) &&
      entries().join(",") === PIN_VERSION,
    `${JSON.stringify(good)}; ${reported}; bin folder: [${entries().join(", ")}]`);
  const filled = await downloadPlace();
  check("0 binary lookup: the downloads place shows the installed release",
    filled?.state === "found" && filled?.path === expectedPath && filled?.version === PIN_VERSION, JSON.stringify(filled));
  releases.body = null;
}

async function main() {
  env = new TestEnv();
  const repo = env.repo("repo");
  env.env.REVIEW_RELAY_DOWNLOAD_BASE_URL = await startReleaseServer();
  await env.startDaemon();
  c = await env.client();
  const existing = (await c.fetchAgents({}))?.entries ?? [];
  if (!check("0 the test daemon starts empty", existing.length === 0, `${existing.length} agents`)) {
    throw new Error("stopping: not a fresh daemon");
  }
  // The settings document 0.2 left on the live daemon: 0.3 dropped the mode and timing fields.
  const settingsDir = path.join(env.home, "plugin-settings", "review-relay");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(path.join(settingsDir, "review-relay.json"),
    JSON.stringify({ version: 1, values: { binaryPath: "/e2e-seeded/review-relay", mode: "auto", quietSeconds: 0, maxWaitSeconds: 120 } }));
  env.run(["plugin", "install", PLUGIN_DIR, "--json"], 180_000);
  const firstRead = await until("plugin settings", async () => {
    try {
      return await rpc("settings.review-relay.read", {});
    } catch {
      return null;
    }
  }, 60_000, 1000);
  check("0 the 0.2 settings document still reads", firstRead.status === "ready" && firstRead.values.binaryPath === "/e2e-seeded/review-relay",
    JSON.stringify(firstRead));
  const wanted = { binaryPath: REVIEW_RELAY_BINARY };
  await settings(wanted);
  const readBack = (await rpc("settings.review-relay.read", {})).values;
  if (!check("0 settings read back as written", Object.entries(wanted).every(([k, v]) => readBack[k] === v), JSON.stringify(readBack))) {
    throw new Error("stopping: settings not applied");
  }

  // Step 0: the consented download, from the local release server.
  await downloadChecks();

  // Step 0: the agent's shell must have the test folders before any plugin message reaches it.
  const expected = `${env.tmp}|${env.config}|${env.home}`;
  const a = await createAgent(repo, "e2e A",
    `Run exactly this shell command and reply with only its output: printf '%s|%s|%s\\n' "$TMPDIR" "$XDG_CONFIG_HOME" "$PASEO_HOME". ${ONE_LINE}`);
  if (!check("0 agent shell uses the test folders", (await timeline(a)).includes(expected), expected)) {
    throw new Error("stopping: an agent could reach real review state");
  }

  // Step 1: commands.
  const rowAfter = async (id, method, input, text) => {
    await rpc(method, input);
    return until(`row "${text}"`, async () => (await timeline(id)).includes(text), 15_000).catch(() => false);
  };
  check("1 unknown argument", await rowAfter(a, "review.usage", { agentId: a, arg: "bogus" }, 'Unknown argument \\"bogus\\"'));
  check("1 submit before connecting", await rowAfter(a, "review.submit", { agentId: a }, "Not connected to Review Relay"));
  const notConnectedRows = count(await timeline(a), "Not connected to Review Relay");
  await rpc("review.disconnect", { agentId: a });
  await until("second not-connected row", async () => count(await timeline(a), "Not connected to Review Relay") > notConnectedRows, 15_000)
    .then(() => check("1 off before connecting", true))
    .catch(() => check("1 off before connecting", false));
  const connected = await rpc("review.connect", { agentId: a });
  check("1 connect", connected.ok && connected.root === repo, JSON.stringify(connected));
  await until("start message", async () => (await prompts(a)).includes("I'm reviewing this workspace"), 30_000);
  await idle(a);
  check("1 submit with nothing waiting", await rowAfter(a, "review.submit", { agentId: a }, "Nothing waiting to send"));
  const viewer = await rpc("review.viewer", { agentId: a, kind: "branch" });
  const viewerOk = viewer.ok && /^http:\/\/127\.0\.0\.1:\d+/.test(viewer.url) && (await fetchTimeout(viewer.url)).status === 200;
  check("1 viewer answers on 127.0.0.1", viewerOk, viewer.url ?? viewer.error);
  env.snapshot();
  check("1 off disconnects", await rowAfter(a, "review.disconnect", { agentId: a }, "Disconnected from Review Relay"));
  const metadataCleared = await until("metadata cleared on disk", () => {
    const rec = agentRecord(a);
    return rec && !rec.metadata?.reviewRelay;
  }, 15_000).catch(() => false);
  check("1 off clears the agent's metadata", metadataCleared);
  // Disconnect doesn't reload, so A still has the tools until its next reopen: a call is refused.
  await idle(a);
  const refused = await turn(a, `Call the review_relay_list_comments tool once and report its result. Don't run any shell command. ${ONE_LINE}`);
  check("1 a tool call after off is refused", refused.calls.some((name) => name.endsWith("review_relay_list_comments")) &&
    refused.text.includes("ask the user to run /review-relay"), refused.calls.join(", "));
  env.snapshot();

  // Step 2: comments.
  await rpc("review.connect", { agentId: a });
  await until("start message 2", async () => count(await prompts(a), "I'm reviewing this workspace") >= 2, 30_000);
  const starts = (await userMessages(a)).filter((m) => m.text.includes("I'm reviewing this workspace"));
  check("2 the start message names the tools", Boolean(starts.at(-1)?.text.includes("review_relay_list_comments")),
    `${starts.length} start message(s) in the timeline`);
  await idle(a);
  let before = (await notifications(a)).length;
  const posted = await comment(repo, "immediate one");
  const sent = await until("immediate message", async () => (await notifications(a))[before], 30_000).catch(() => null);
  if (sent?.time) {
    check("2 a comment is sent at once", sent.text.includes("immediate one") && sent.time - posted < 5000,
      `${((sent.time - posted) / 1000).toFixed(1)} s after the comment`);
  } else {
    record("2 a comment is sent at once", sent ? null : false, sent ? "no timestamp for the message" : "no message");
  }
  check("2 the message names the tools and the command line", Boolean(sent?.text.includes("review_relay_reply") && sent.text.includes("comments reply")));
  await idle(a);

  // The overall comment box saves at each pause in typing, so a change to it alone sends nothing.
  before = (await notifications(a)).length;
  const putOverall = await fetchTimeout(`${endpoint(repo)}/v1/overall`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ overall: "e2e overall comment" }),
  });
  await sleep(SETTLE * 1000);
  const overallStatus = await rpc("review.status", { agentId: a });
  check("2 an overall change alone sends nothing", putOverall.ok && (await notifications(a)).length === before && overallStatus.overallUnsent === true,
    `PUT ${putOverall.status}; ${(await notifications(a)).length - before} sent; overallUnsent ${overallStatus.overallUnsent}`);
  await comment(repo, "with the overall", 10);
  const withOverall = await until("message with the overall", async () => (await notifications(a))[before], 30_000).catch(() => null);
  check("2 the next comment's message mentions it", Boolean(withOverall?.text.includes("The overall comment changed")));
  await idle(a);

  // Review mode: comments are held until the submit, which sends them in one message.
  check("2 start review", await rowAfter(a, "review.start-review", { agentId: a }, "Review started"));
  before = (await notifications(a)).length;
  await comment(repo, "review one", 12);
  await comment(repo, "review two", 13);
  await sleep(SETTLE * 1000);
  const reviewing = await rpc("review.status", { agentId: a });
  check("2 Review mode holds the comments", (await notifications(a)).length === before && reviewing.mode === "review" && reviewing.unsent === 2,
    `${(await notifications(a)).length - before} sent; status ${JSON.stringify({ mode: reviewing.mode, unsent: reviewing.unsent })}`);
  await rpc("review.submit", { agentId: a });
  await until("submitted message", async () => (await notifications(a)).length > before, 30_000).catch(() => null);
  await sleep(3000);
  const submitted = (await notifications(a)).slice(before);
  check("2 submit sends one message with both", submitted.length === 1 && submitted[0].text.includes("review one") && submitted[0].text.includes("review two"),
    `${submitted.length} message(s)`);
  check("2 submit returns to Immediate", (await rpc("review.status", { agentId: a })).mode === "immediate");
  await idle(a);

    // Agent tools: A was reloaded on connect, so it has the review_relay_* tools. In Review mode no
  // notification goes out, so only the explicit prompt makes A answer the thread.
  await rpc("review.start-review", { agentId: a });
  const toolThread = await commentJson(repo, "tool question", 9);
  const resolveThread = await commentJson(repo, "tool resolve", 11);
  const toolTurn = await turn(a, `Use the review_relay_reply tool to reply to the thread ${toolThread.id} with the body "tool answer e2e", ` +
    `then use the review_relay_resolve tool to resolve the thread ${resolveThread.id}. Don't run any shell command. ${ONE_LINE}`);
  const replies = (await reviewComments(repo)).filter((one) => one.parentId === toolThread.id);
  const toolReply = replies.find((one) => one.body.includes("tool answer e2e"));
  check("2 a tool reply lands in the review as the agent's", Boolean(toolReply && toolReply.source === "agent" && toolReply.author === "Agent"),
    toolReply ? `${toolReply.author} (${toolReply.source})` : `${replies.length} replies; calls: ${toolTurn.calls.join(", ")}`);
  check("2 the agent used the tools, not the shell",
    toolTurn.calls.some((name) => name.endsWith("review_relay_reply")) && toolTurn.calls.some((name) => name.endsWith("review_relay_resolve")) &&
      !toolTurn.calls.includes("Bash"),
    toolTurn.calls.join(", "));
  const resolved = (await reviewComments(repo)).find((one) => one.id === resolveThread.id);
  check("2 a tool resolve marks the thread resolved", resolved?.resolved === true, JSON.stringify(resolved?.resolved));
  before = (await notifications(a)).length;
  const emptySubmit = await rowAfter(a, "review.submit", { agentId: a }, "Nothing waiting to send. New comments are sent at once again.");
  await sleep(3000);
  check("2 answered and resolved threads send nothing", emptySubmit && (await notifications(a)).length === before,
    `${(await notifications(a)).length - before} message(s)`);
  await idle(a);

  // Merging: A waits on a permission prompt, so its turn stays open and the plugin's message waits
  // in the queue. (A long `sleep` did not: the agent's turn ended early.)
  await c.setAgentMode(a, "default");
  await c.sendAgentMessage(a, `Run the shell command \`touch e2e-marker\`, then reply "done". ${ONE_LINE}`);
  const permission = await until("A at a permission prompt", async () => {
    const fetched = await c.fetchAgent(a);
    const agent = fetched?.agent ?? fetched;
    return agent?.pendingPermissions?.[0] ?? null;
  }, 60_000, 1000);
  before = (await notifications(a)).length;
  await comment(repo, "merge one", 2);
  const firstQueued = await until("first queued notification", async () => {
    const items = (await c.listAgentQueue(a))?.items ?? [];
    return items.length === 1 ? items[0] : null;
  }, 60_000);
  await comment(repo, "merge two", 3);
  const merged = await until("replacement message", async () => {
    const items = (await c.listAgentQueue(a))?.items ?? [];
    return items.length === 1 && items[0].id !== firstQueued.id ? items[0] : null;
  }, 60_000);
  const mergedText = JSON.stringify(merged);
  check("2 a change while queued replaces the message", mergedText.includes("merge one") && mergedText.includes("merge two"), "one queue item listing both");
  // Deny, so the turn ends normally. A cancelled turn would hold the queue: Paseo then keeps queued
  // messages until the user sends something (measured).
  await c.respondToPermission(a, permission.id, { behavior: "deny", message: "e2e test: denied on purpose" });
  await c.setAgentMode(a, MODEL.modeId);
  await until("merged message delivered", async () => (await notifications(a)).length > before, 60_000).catch(() => null);
  await idle(a, 240_000);
  const delivered = (await notifications(a)).slice(before);
  check("2 one merged message delivered", delivered.length === 1 && delivered[0].text.includes("merge one") && delivered[0].text.includes("merge two"),
    `${delivered.length} delivered`);

  // Stop during a turn: Paseo holds the queue until the next message. The plugin must leave the held
  // message alone; a new comment or a submit delivers it, once.
  const holdA = async (body, line) => {
    await c.setAgentMode(a, "default");
    await c.sendAgentMessage(a, `Run the shell command \`touch e2e-held-${line}\`, then reply "done". ${ONE_LINE}`);
    await until("A at a permission prompt", async () => ((await c.fetchAgent(a))?.agent?.pendingPermissions?.length ?? 0) > 0, 60_000, 1000);
    await comment(repo, body, line);
    await until("held body queued", async () => ((await c.listAgentQueue(a))?.items ?? []).length === 1, 60_000);
    await c.cancelAgent(a);
    await until("queue held", async () => (await c.listAgentQueue(a))?.held === true, 30_000, 500);
    await c.setAgentMode(a, MODEL.modeId);
  };
  const deliveredWith = async (since, text) => (await notifications(a)).slice(since).filter((m) => m.text.includes(text));
  before = (await notifications(a)).length;
  await holdA("held one", 6);
  await sleep(SETTLE * 1000);
  const heldStatus = await rpc("review.status", { agentId: a });
  check("2 after Stop the message stays held, and the status says so",
    (await notifications(a)).length === before && heldStatus.held === true && (await c.listAgentQueue(a))?.held === true,
    `held ${heldStatus.held}, ${(await notifications(a)).length - before} delivered`);
  await comment(repo, "held two", 7);
  await until("held message released", async () => (await deliveredWith(before, "held two")).length > 0, 60_000).catch(() => null);
  await idle(a);
  await sleep(3000);
  const afterComment = await deliveredWith(before, "held one");
  check("2 a new comment after Stop delivers the held thread once, with the new one",
    afterComment.length === 1 && afterComment[0].text.includes("held two"), `${afterComment.length} message(s) with the held thread`);
  before = (await notifications(a)).length;
  await holdA("held three", 8);
  await rpc("review.submit", { agentId: a });
  await until("held message sent", async () => (await deliveredWith(before, "held three")).length > 0, 60_000).catch(() => null);
  await idle(a);
  await sleep(3000);
  const afterSendNow = await deliveredWith(before, "held three");
  check("2 submit after Stop delivers the held thread once", afterSendNow.length === 1, `${afterSendNow.length} message(s) with it`);
  check("2 nothing is held after it", (await rpc("review.status", { agentId: a })).held !== true);

  await idle(a);
  env.snapshot();

  // Step 3: archived agent. The comment goes in first, in Review mode so it stays unsent: once A is
  // archived the plugin stops its `review-relay attach`, which ends the review when no front-end (VS
  // Code, in real use) holds it, so a comment posted after the archive most likely races the review's
  // shutdown.
  await rpc("review.start-review", { agentId: a });
  await until("review started", async () => (await rpc("review.status", { agentId: a })).mode === "review", 15_000);
  const archivedRowsBefore = count(await timeline(a), "Review Relay");
  before = (await notifications(a)).length;
  await comment(repo, "just before the archive", 6);
  await c.archiveAgent(a);
  const archivedAt = await until("archivedAt on disk", () => agentRecord(a)?.archivedAt, 15_000);
  // The held comment would go out now if the plugin still counted A as connected.
  await rpc("review.submit", { agentId: a });
  await sleep((SETTLE + 2) * 1000);
  check("3 archived agent gets no message", (await notifications(a)).length === before);
  check("3 archived agent stays archived", agentRecord(a)?.archivedAt === archivedAt, `archivedAt ${agentRecord(a)?.archivedAt}`);
  check("3 archived agent gets no row", count(await timeline(a), "Review Relay") === archivedRowsBefore);
  const b = await createAgent(repo, "e2e B", `Reply "ready". ${ONE_LINE}`);
  await rpc("review.connect", { agentId: b });
  const startB = await until("B start message", async () => {
    const text = await timeline(b);
    return text.includes("I'm reviewing this workspace") ? text : null;
  }, 30_000);
  const waitingLine = /\d+ threads? (is|are) waiting now/.exec(startB)?.[0];
  check("3 the waiting thread goes to the next agent", Boolean(waitingLine), waitingLine ?? "no waiting count in B's start message");
  await idle(b);
  env.snapshot();

  // Step 4: restart and the closed agent, in a review of its own.
  const repo2 = env.repo("repo2");
  const cId = await createAgent(repo2, "e2e C", `Reply "ready". ${ONE_LINE}`);
  // D is a control: closed like C after the restart, never connected and never sent a message.
  const dId = await createAgent(repo2, "e2e D (control)", `Reply "ready". ${ONE_LINE}`);
  await rpc("review.connect", { agentId: cId });
  await until("C start message", async () => (await prompts(cId)).includes("I'm reviewing this workspace"), 30_000);
  await idle(cId);
  const baseline = await rpc("review.status", { agentId: cId });
  if (!check("4 baseline: C connected, nothing waiting", baseline.connected && baseline.waiting === 0, JSON.stringify(baseline))) return;

  await env.stopDaemon();
  const restartAt = Date.now();
  await env.startDaemon();
  c = await env.client();
  await rpc("review.hello", {});
  const restored = await until("C restored", async () => {
    const s = await rpc("review.status", { agentId: cId });
    return s.connected && s.online && s.waiting === 0 ? s : null;
  }, 60_000, 1000);
  check("4 after a restart the plugin finds C again", Boolean(restored));
  const recordC = agentRecord(cId);
  const closedBefore = recordC?.lastStatus === "closed" && recordC?.metadata?.reviewRelay?.connected && !recordC.metadata.reviewRelay.pending;
  if (!check("4 C is closed, still connected, nothing pending", closedBefore, `lastStatus ${recordC?.lastStatus}`)) return;
  const rowsC = queueRows(cId);
  if (rowsC === null) {
    record("4 closed agent reopened by the message", null, "could not read C's queue from paseo.db");
    return;
  }
  if (!check("4 C's queue is empty", rowsC.length === 0)) return;
  const resumedEarly = logLines().some((l) => l.agentId === cId && l.msg === "Agent resumed from persistence" && l.time >= restartAt);
  if (resumedEarly) {
    record("4 closed agent reopened by the message", null, "C was resumed before the comment, by the plugin's status reads");
    return;
  }

  // Control: do the plugin's reads and its metadata write on D. If none of them resumes D, a resume
  // of C after its own metadata write can only come from the send.
  if (!check("4 control D is closed too", agentRecord(dId)?.lastStatus === "closed", `lastStatus ${agentRecord(dId)?.lastStatus}`)) return;
  // Repeated, so a resume that only sometimes follows a write is less likely to be missed.
  const controlAt = Date.now();
  const dResumed = () => logLines().some((l) => l.agentId === dId && l.msg === "Agent resumed from persistence" && l.time >= controlAt);
  let controlResumed = false;
  for (let round = 1; round <= 4 && !controlResumed; round++) {
    await c.fetchAgent(dId);
    await c.listAgentQueue(dId);
    await c.setAgentMetadata(dId, { e2eControl: { round, at: Date.now() } });
    await sleep(2000);
    controlResumed = dResumed() || agentRecord(dId)?.lastStatus !== "closed";
  }
  record("4 control: reads and a metadata write leave a closed agent closed", controlResumed ? null : true,
    controlResumed ? "D was resumed: the plugin's writes alone reopen a closed agent" : "D stayed closed through 4 rounds");

  // From here, no per-agent call on C until the verdict.
  const queue = queueWatcher(cId);
  const unique = `closed-agent ${Date.now()}`;
  let resume = null;
  let postedAt;
  try {
    postedAt = await comment(repo2, unique);
    resume = await until("C resumed", () =>
      logLines().find((l) => l.agentId === cId && l.msg === "Agent resumed from persistence" && l.time >= postedAt), 60_000, 250)
      .catch(() => null);
    await sleep(2000);
  } finally {
    queue.stop();
  }
  const pendingWrite = logLines().find((l) => l.agentId === cId && l.clientId === "plugin:review-relay" && /metadata\.update/.test(l.msg) && l.time >= postedAt);
  const queuedEntry = [...queue.seen.entries()].find(([, item]) => item.text.includes(unique));
  const queuedId = queuedEntry ? JSON.parse(queuedEntry[0]) : null;
  const queued = queuedEntry?.[1];
  if (!resume) {
    record("4 closed agent reopened by the message", false, "no resume of C after the comment");
    return;
  }
  // An error after the delivery doesn't undo it, but it makes the run unclear.
  const idleError = await idle(cId).then(() => null, (error) => String(error?.message ?? error));
  const message = (await userMessages(cId)).find((m) => m.text.includes(unique));
  const times = `metadata write ${pendingWrite?.time ?? "?"}, queued ${queued?.enqueuedAt ?? "not seen"} as ${queuedId ?? "?"}, resumed ${resume.time}, delivered as ${message?.messageId ?? "?"}`;
  // The resume and the enqueue are logged within a millisecond of each other in either order, since
  // the daemon loads the agent while it handles the send. What tells the send from the metadata write
  // is the control D: if a metadata write alone resumed nothing, the resume came from the send.
  if (!queued || !pendingWrite || !message) {
    record("4 closed agent reopened by the message", null, `missing a link (${times})`);
  } else if (resume.time < pendingWrite.time) {
    record("4 closed agent reopened by the message", null, `an earlier plugin read reopened C (${times})`);
  } else if (controlResumed) {
    record("4 closed agent reopened by the message", null, `a metadata write alone reopens a closed agent, so the cause can't be told (${times})`);
  } else if (Math.abs(resume.time - queued.enqueuedAt) > 1000) {
    record("4 closed agent reopened by the message", null, `the resume is not at the send (${times})`);
  } else if (!message.messageId || message.messageId !== queuedId) {
    record("4 closed agent reopened by the message", null, `the delivered message is not the queued one (${times})`);
  } else if (idleError) {
    record("4 closed agent reopened by the message", null, `C's turn after the delivery failed: ${idleError} (${times})`);
  } else {
    check("4 closed agent reopened by the message", true, times);
  }
}

// Ctrl+C or a kill would skip `finally`: turn either into a failure, so the cleanup still runs.
let signal = null;
const interrupted = new Promise((_resolve, reject) => {
  for (const name of ["SIGINT", "SIGTERM"]) {
    process.once(name, () => {
      signal = name;
      reject(new Error(`interrupted by ${name}`));
    });
  }
});
let failure = null;
let left = [];
try {
  await Promise.race([main(), interrupted]);
} catch (error) {
  failure = error;
  record("run", false, String(error?.message ?? error));
} finally {
  const failed = Boolean(failure) || results.some((r) => r.ok === false);
  const inconclusive = results.some((r) => r.ok === null);
  try {
    if ((failed || inconclusive) && env) {
      try {
        const keep = path.join(tmpdir(), `rr-e2e-logs-${Date.now()}`);
        mkdirSync(keep);
        for (const file of env.logFiles()) {
          try {
            writeFileSync(path.join(keep, path.basename(file)), readFileSync(file));
          } catch (error) {
            console.log(`could not keep ${file}: ${error?.message ?? error}`);
          }
        }
        console.log(`logs kept in ${keep}`);
      } catch (error) {
        console.log(`could not keep the logs: ${error?.message ?? error}`);
      }
    }
    await stopReleaseServer();
    if (env) left = await env.cleanup();
    if (left.length > 0) console.log(`FAIL  cleanup: still running ${left.join(", ")}; kept ${env.T}`);
  } finally {
    closeSync(lockFd);
    try {
      unlinkSync(lock);
    } catch {}
  }
  const count0 = (ok) => results.filter((r) => r.ok === ok).length;
  console.log(`\n${count0(true)} passed, ${count0(false)} failed, ${count0(null)} inconclusive`);
  process.exitCode = failed || left.length > 0 ? 1 : inconclusive ? 2 : 0;
  // main() may still be waiting on something; nothing it does matters after the cleanup.
  if (signal) process.exit(130);
}
