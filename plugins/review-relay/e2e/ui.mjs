#!/usr/bin/env node
// UI smoke test of the review-relay plugin: the real Paseo web app, served by a throwaway daemon,
// in headless Firefox. Run by hand, never in CI:
//   node plugins/review-relay/e2e/ui.mjs
// Needs what run.mjs needs (the Paseo desktop app for its CLI, ~/.local/bin/review-relay, a Claude
// login) plus Firefox. Leaves screenshots in the test folder's `ui/` on failure.
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Browser } from "./browser.mjs";
import { PLUGIN_DIR, REVIEW_RELAY_BINARY, TestEnv, sleep, until } from "./lib.mjs";

const MODEL = { provider: "claude", model: "claude-haiku-5-5", modeId: "bypassPermissions" };
const NEW_COMMENTS = "Review Relay: new comments";

const results = [];
function check(step, condition, evidence) {
  const ok = Boolean(condition);
  results.push({ step, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${step}${evidence ? `: ${evidence}` : ""}`);
  return ok;
}

// One run at a time, shared with run.mjs: both start agents and reviews.
const lock = path.join(tmpdir(), "rr-e2e.lock");
let lockFd;
try {
  lockFd = openSync(lock, "wx");
} catch {
  console.error(`another run holds ${lock}; remove it if no run is active`);
  process.exit(3);
}

let env;
let c;
let browser;
let shots;
const rpc = (method, input) => c.invokePluginRpc("review-relay", method, input);

async function notifications(id) {
  const payload = await c.fetchAgentTimeline(id);
  return (payload?.entries ?? []).filter((entry) => entry?.item?.type === "user_message" && String(entry.item.text).includes(NEW_COMMENTS));
}

async function comment(root, body, line) {
  const found = env.reviewEndpoint().find((d) => d.root === root);
  if (!found) throw new Error(`no review server descriptor for ${root}`);
  const res = await fetch(`${found.endpoint.replace(/\/$/, "")}/v1/comments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "example.ts", line, body, source: "human" }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status !== 201) throw new Error(`POST /v1/comments: ${res.status}`);
}

/** Waits for the pill to show a label matching `pattern`; the pill polls the status every 5 s. */
const pill = (pattern) => until(`pill /${pattern}/`, () => browser.find(pattern), 20_000, 500).catch(() => null);

async function main() {
  env = new TestEnv();
  // REVIEW_RELAY_UI_SHOTS names a folder that keeps the screenshots after the run; by default they
  // live in the test folder, which is deleted unless a check fails.
  shots = process.env.REVIEW_RELAY_UI_SHOTS || path.join(env.T, "ui");
  mkdirSync(shots, { recursive: true });
  const repo = env.repo("repo");
  // The daemon serves the web app itself, from its own address.
  writeFileSync(path.join(env.home, "config.json"), JSON.stringify({ version: 1, features: { webUi: { enabled: true } } }));
  await env.startDaemon();
  c = await env.client();
  env.run(["plugin", "install", PLUGIN_DIR, "--json"], 180_000);
  const read = await until("plugin settings", async () => {
    try {
      return await rpc("settings.review-relay.read", {});
    } catch {
      return null;
    }
  }, 60_000, 1000);
  const written = await rpc("settings.review-relay.write", { revision: read.revision, values: { ...read.values, binaryPath: REVIEW_RELAY_BINARY } });
  if (written.status !== "saved") throw new Error(`settings write: ${JSON.stringify(written)}`);

  const created = await c.createAgent({ ...MODEL, cwd: repo, env: env.agentEnv, title: "e2e UI", initialPrompt: "Reply \"ready\". Keep every reply to one line." });
  const a = created.id;
  const idle = () => until("agent idle", async () => (await c.fetchAgent(a))?.agent?.status === "idle", 240_000, 2000);
  await idle();
  const connected = await rpc("review.connect", { agentId: a });
  if (!check("0 connect", connected.ok, JSON.stringify(connected))) return;
  await until("start message", async () => JSON.stringify(await c.fetchAgentTimeline(a)).includes("I'm reviewing this workspace"), 30_000);
  await idle();
  const { serverId } = JSON.parse(env.run(["daemon", "status", "--json"], 15_000));

  browser = await Browser.start(env.T);
  // Opened first, the agent's link lands on "New workspace": the app has no host yet. It connects
  // to its own origin from the root page, which then moves to /new?serverId=<id>.
  await browser.navigate(`http://${env.listen}/`);
  await until("the app connected", async () => String(await browser.evaluate("location.href")).includes(serverId), 60_000, 500);
  await browser.navigate(`http://${env.listen}/h/${serverId}/agent/${a}`);
  // Each app asks once before it loads a plugin's client code.
  const consent = await until("plugin consent", () => browser.find("^Allow$"), 30_000, 500).catch(() => null);
  if (!check("1 the app asks to allow the plugin", consent)) return;
  await browser.click("^Allow$");

  const first = await pill("^Review · \\d+ waiting$");
  check("1 the pill shows for the connected agent", first?.text === "Review · 0 waiting", first?.text ?? "no pill");
  check("1 the pill's label is not cut", first && !first.cut);

  // The pill can re-render under the first click as the agent's turn ends: press again if no popover.
  let popover = null;
  for (let attempt = 0; attempt < 2 && !popover; attempt += 1) {
    await browser.click("^Review · \\d+ waiting$");
    popover = await until("popover", () => browser.find("^Disconnect$"), 5_000, 300).catch(() => null);
  }
  const popoverText = await browser.text();
  check("2 the popover opens with the mode switch",
    popover && popoverText.includes("grAItools Review Relay") && (await browser.find("^Immediate$")) && (await browser.find("^Review$")));
  check("2 with nothing unsent there is no send button", !(await browser.find("^(Send|Retry|Submit review.*)$")));

  await browser.click("^Review$");
  const reviewing = await pill("^Review · \\d+ pending$");
  check("3 pressing Review switches the mode", reviewing?.text === "Review · 0 pending" && (await rpc("review.status", { agentId: a })).mode === "review",
    reviewing?.text ?? "no pending label");
  check("3 the pill's label is not cut", reviewing && !reviewing.cut);
  // The plugin's renderer draws its rows. This row follows the agent's last reply, so it stays in
  // view; the connect row follows the start message, inside the agent's turn, and an answered turn
  // folds everything before its reply behind a summary row (facts.md, "Folded turns").
  const shown = async () => (await browser.text()).includes("Review started: comments are held until you submit.");
  const row = await until("the plugin's chat row", shown, 15_000, 500).catch(() => false);
  const fallback = (await browser.text()).includes("Plugin timeline item unavailable");
  let rowEvidence = "";
  if (!row || fallback) {
    // Keep what tells a slow render from a row the chat never drew: the screen, and whether the
    // daemon's timeline holds the row.
    await browser.screenshot(path.join(shots, "chat-row-failed.png")).catch(() => undefined);
    const items = JSON.stringify((await c.fetchAgentTimeline(a)) ?? null);
    rowEvidence = `row ${row ? "shown" : "not shown"}; fallback ${fallback ? "shown" : "not shown"}; `
      + `the daemon's timeline ${items.includes("Review started: comments are held") ? "holds" : "lacks"} the row`;
  }
  check("3 the plugin's chat rows render", row && !fallback, rowEvidence);

  const before = (await notifications(a)).length;
  await comment(repo, "ui held comment", 0);
  const held = await pill("^Review · 1 pending$");
  const submitButton = await until("submit button", () => browser.find("^Submit review \\(1\\)$"), 15_000, 500).catch(() => null);
  check("4 a comment in Review mode is held and counted", held && submitButton && (await notifications(a)).length === before,
    `${held?.text ?? "no label"}; ${(await notifications(a)).length - before} sent`);
  await browser.screenshot(path.join(shots, "review-pending.png"));

  await browser.click("^Submit review \\(1\\)$");
  const sent = await until("submitted message", async () => (await notifications(a)).length > before, 30_000).catch(() => null);
  const back = await pill("^Review · \\d+ waiting$");
  check("5 Submit review sends the comment and returns to Immediate",
    sent && (await notifications(a)).slice(before).some((entry) => String(entry.item.text).includes("ui held comment")) && back &&
      (await rpc("review.status", { agentId: a })).mode === "immediate",
    back?.text ?? "no waiting label");
  await idle().catch(() => undefined);

  // Leaving Review mode with the switch is a submit too (ADR 0021).
  if (!(await browser.find("^Disconnect$"))) await browser.click("^Review · \\d+ waiting$");
  await until("popover", () => browser.find("^Disconnect$"), 10_000, 300);
  await browser.click("^Review$");
  await pill("^Review · \\d+ pending$");
  const beforeSwitch = (await notifications(a)).length;
  await comment(repo, "ui switch comment", 1);
  await pill("^Review · 1 pending$");
  await browser.click("^Immediate$");
  const switched = await until("message after the switch", async () => (await notifications(a)).length > beforeSwitch, 30_000).catch(() => null);
  const afterSwitch = await pill("^Review · \\d+ waiting$");
  check("6 pressing Immediate submits the held comment",
    switched && (await notifications(a)).slice(beforeSwitch).some((entry) => String(entry.item.text).includes("ui switch comment")) &&
      afterSwitch && (await rpc("review.status", { agentId: a })).mode === "immediate",
    afterSwitch?.text ?? "no waiting label");
  await idle().catch(() => undefined);

  // Submit leaves the popover open; pressing the pill again would close it.
  if (!(await browser.find("^Disconnect$"))) await browser.click("^Review · \\d+ waiting$");
  await until("popover", () => browser.find("^Disconnect$"), 10_000, 300);
  await browser.click("^Disconnect$");
  const gone = await until("pill gone", async () => !(await browser.find("^Review · ")), 20_000, 500).catch(() => false);
  check("7 Disconnect removes the pill", gone && !(await rpc("review.status", { agentId: a })).connected);

  // The plugin's settings screen: the binary lookup answers with the configured binary, and "Show"
  // lists the four places, that one marked in use.
  await browser.navigate(`http://${env.listen}/settings/hosts/${serverId}/plugins/review-relay`);
  const lookupText = async () => {
    const text = await browser.text();
    const start = text.indexOf("Binary lookup");
    const end = text.indexOf("Download Review Relay", start);
    return start >= 0 && end > start ? text.slice(start, end) : "";
  };
  const folded = await until("binary lookup", async () => {
    const text = await lookupText();
    return /Uses review-relay \d+\.\d+\.\d+/.test(text) ? text : null;
  }, 30_000, 500).catch(() => "");
  await browser.screenshot(path.join(shots, "settings.png"));
  const pageText = await browser.text();
  const guide = pageText.slice(pageText.indexOf("How to review"), pageText.indexOf("Binary lookup"));
  check("8 the settings show How to review: the agent chat, the Review pane and VS Code, with a link to the guide",
    pageText.indexOf("How to review") >= 0 && pageText.indexOf("How to review") < pageText.indexOf("Binary lookup") &&
      ["Agent chat", "Review pane", "VS Code", "paseo-vscode", "Install from VSIX", "Open guide"].every((part) => guide.includes(part)),
    guide.replace(/\s+/g, " ").slice(0, 200) || "no How to review section");
  let listed = "";
  if (folded && (await browser.find("^Show$"))) {
    await browser.click("^Show$");
    listed = await until("the places", async () => {
      const text = await lookupText();
      return text.includes("4. The daemon's PATH:") ? text : null;
    }, 10_000, 300).catch(() => "");
    await browser.screenshot(path.join(shots, "settings-places.png"));
  }
  check("8 the settings answer with the configured binary, and Show lists the four places",
    folded.includes(`${REVIEW_RELAY_BINARY}, from the binary path setting. No download is needed.`) &&
      !folded.includes("1. The binary path setting:") &&
      listed.includes(`1. The binary path setting: `) && listed.includes(`at ${REVIEW_RELAY_BINARY} (in use)`) &&
      listed.includes("4. The daemon's PATH:"),
    (listed || folded).replace(/\s+/g, " ") || "no Binary lookup section");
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
let left = [];
try {
  await Promise.race([main(), interrupted]);
} catch (error) {
  check("the run itself", false, error?.stack ?? String(error));
} finally {
  const failed = results.some((r) => !r.ok);
  try {
    if (failed && browser) await browser.screenshot(path.join(shots, "failure.png")).catch(() => undefined);
    await browser?.close();
    if (env) left = await env.cleanup({ keep: failed });
    if (left.length > 0) console.log(`FAIL  cleanup: still running ${left.join(", ")}`);
    if (failed && env) console.log(`screenshots and logs kept in ${env.T}`);
  } finally {
    closeSync(lockFd);
    try {
      unlinkSync(lock);
    } catch {}
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed} passed, ${results.length - passed} failed`);
  process.exitCode = failed || left.length > 0 ? 1 : 0;
  if (signal) process.exit(130);
}
