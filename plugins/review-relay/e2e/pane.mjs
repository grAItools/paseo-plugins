#!/usr/bin/env node
// End-to-end checks for the review-relay viewer pane (ADR 0019): the real Paseo web app, driven
// in headless Firefox the way ui.mjs drives it. Separate from ui.mjs because this has its own
// repository fixture, large-file checks and a mid-run process kill. Run by hand, never in CI:
//   nice node plugins/review-relay/e2e/pane.mjs
// Needs what ui.mjs needs (the Paseo desktop app for its CLI, ~/.local/bin/review-relay, a Claude
// login) plus Firefox. Leaves screenshots in the folder REVIEW_RELAY_UI_SHOTS names, else the test
// folder's `pane/`.
//
// Checks (each prints PASS/FAIL with evidence, screenshots along the way):
//   0  the "+" launcher lists and opens the review panel
//   a  the frame renders a highlighted diff and receives Paseo's theme
//   a  the line above the frame names target and source, and follows a commit
//   a  the commit picker shows a part of the branch; older commits take no comments
//   b  the connected-agent chip opens that agent's tab
//   c  killing the viewer process makes the pane reload and recover
//   d  keyboard navigation, finder typing and real scrolling reach the frame
//   e  a comment typed in the pane reaches the review with source: "human"
//   f  a comment added outside the pane shows up through events
//   g  a 20,000-line view crosses the bridge and renders in the frame
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { Browser } from "./browser.mjs";
import { PLUGIN_DIR, REVIEW_RELAY_BINARY, TestEnv, sleep, until } from "./lib.mjs";

const MODEL = { provider: "claude", model: "claude-haiku-5-5", modeId: "bypassPermissions" };

const results = [];
function check(step, condition, evidence) {
  const ok = Boolean(condition);
  results.push({ step, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${step}${evidence ? `: ${evidence}` : ""}`);
  if (!ok) printConsoleProblems();
  return ok;
}

/** The page's and the frame's console errors/warnings, printed when a check fails. */
function printConsoleProblems() {
  const problems = browser?.consoleProblems() ?? [];
  if (problems.length === 0) return;
  console.log("     console:");
  for (const line of problems.slice(-15)) console.log(`       ${line}`);
}

// One run at a time, shared with run.mjs and ui.mjs: all start agents and reviews.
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
let repo;
let workspaceId;
let agent;
const rpc = (method, input) => c.invokePluginRpc("review-relay", method, input);

/** The test daemon's exact viewer descendants, never processes selected by a system-wide name. */
function viewerPids() {
  env.snapshot();
  return env.alive().filter((pid) => {
    try {
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
      return args.includes("--no-window") && args.includes("--branch");
    } catch {
      return false;
    }
  });
}

async function stopViewerProcess() {
  const pids = viewerPids();
  if (pids.length !== 1) throw new Error(`expected one branch viewer, found ${pids.length}: ${pids.join(", ")}`);
  process.kill(pids[0], "SIGTERM");
  await until("the killed viewer to exit", () => !env.alive().includes(pids[0]), 15_000, 100);
  return pids[0];
}

/**
 * Adds a comment the way a front-end outside the pane does: `review-relay attach --workspace`
 * over JSON lines (F2), one request on stdin, its answer on stdout. The attach process starts or
 * joins the review and exits with stdin. `path` must be the file the pane is showing: the viewer
 * renders only the selected file's comments, so an event-delivery check must comment on the file
 * on screen.
 */
async function outsideComment(body, line, path) {
  return new Promise((resolve, reject) => {
    const child = spawn(REVIEW_RELAY_BINARY, ["attach", "--workspace", repo], {
      env: env.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      finish(new Error(`attach gave no answer in 10 s (stdout ${JSON.stringify(out.slice(0, 200))}, stderr ${JSON.stringify(err.slice(-200))})`));
    }, 10_000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
      // The answer to our request ends the exchange; `attached` may still be coming.
      if (out.includes(`"id":1`)) {
        child.stdin.end();
        for (const text of out.split("\n")) {
          try {
            const message = JSON.parse(text);
            if (message.type === "response" && message.id === 1) {
              if (message.status === 201) finish();
              else finish(new Error(`attach POST /v1/comments: ${message.status}`));
              return;
            }
          } catch {}
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => {
      if (settled) return;
      finish(new Error(`attach exited (${code}) after ${JSON.stringify(out.slice(0, 200))}: ${err.slice(-200)}`));
    });
    child.stdin.write(`${JSON.stringify({ id: 1, method: "POST", path: "/v1/comments", body: { path, line, body, source: "human" } })}\n`);
  });
}

/** Reads the review's comments through the plugin's own bridge, the way the pane does. */
async function bridgeComments() {
  const answer = await rpc("review.viewer.request", {
    workspaceId,
    kind: "branch",
    method: "GET",
    path: "/v1/comments",
  });
  return answer.body?.comments ?? [];
}

/**
 * Finds and presses the app's tab launcher, then the Review entry. The launcher is an icon button
 * with aria-label "New tab" (two on the page; the innermost one in the workspace header is taken),
 * so it is found by label, not text.
 */
async function openPanelThroughLauncher() {
  const plus = await browser
    .evaluate(`(() => {
      const buttons = [...document.querySelectorAll('[aria-label="New tab"]')].filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const button = buttons.at(-1);
      if (!button) return null;
      const r = button.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
    })()`)
    .catch(() => null);
  if (!plus) {
    // List the labelled controls so the next run can retarget.
    const labels = await browser.evaluate(`JSON.stringify([...document.querySelectorAll("[aria-label]")].map((e) => e.getAttribute("aria-label")).filter(Boolean).slice(0, 60))`);
    return { listed: false, opened: false, how: `no "New tab" button; aria-labels: ${labels}` };
  }
  const { x, y } = JSON.parse(plus);
  await browser.clickAt(x, y);
  let entry = await until("the Review panel entry", () => browser.find("^Review$"), 5_000, 200).catch(() => null);
  let via = "the + button";
  if (!entry) {
    // The tab menu also opens with Ctrl+T (paseo/workspace.tab.menu.open), whatever the button does.
    await browser.screenshot(path.join(shots, "launcher-after-click.png")).catch(() => undefined);
    await browser.press("Escape");
    await browser.press(["Control", "t"]);
    entry = await until("the Review panel entry", () => browser.find("^Review$"), 5_000, 200).catch(() => null);
    via = "Ctrl+T";
  }
  if (!entry) {
    const visible = await browser
      .evaluate(`JSON.stringify([...document.querySelectorAll("[role=menuitem], [role=option], [role=button]")].filter((e) => e.getBoundingClientRect().width > 0).map((e) => (e.innerText ?? "").trim()).filter(Boolean).slice(0, 60))`)
      .catch(() => null);
    console.log(`note: visible controls after the + click and Ctrl+T: ${visible}`);
    // The popover's own items, as evidence: the docs say a panel is omitted only when its params
    // schema rejects {}, and ours accepts {}, so the run must show what the launcher really lists.
    const items = await browser
      .evaluate(`JSON.stringify([...document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] a, [role="dialog"] button, [role="dialog"] a, [role="dialog"] [role="button"]')].map((e) => (e.innerText ?? e.textContent ?? "").trim()).filter(Boolean).slice(0, 40))`)
      .catch(() => null);
    await browser.screenshot(path.join(shots, "launcher-popover.png")).catch(() => undefined);
    await browser.press("Escape");
    return { listed: false, opened: false, how: `the + popover lists no Review entry; its items: ${items ?? "unknown"}` };
  }
  await browser.click("^Review$");
  return { listed: true, opened: true, how: `opened from the tab menu via ${via}` };
}

/** Fallback: type /review-relay view in the agent tab's composer; its onSubmit opens the panel. */
async function openPanelThroughCommand() {
  // Focus the composer by pressing it: any element with a textarea in the agent tab.
  const box = await browser.evaluate(`(() => {
    const box = document.querySelector("textarea");
    if (!box) return null;
    const r = box.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
  })()`);
  if (!box) throw new Error("no composer textarea in the agent tab");
  const { x, y } = JSON.parse(box);
  await browser.clickAt(x, y);
  await browser.type("/review-relay view");
  await sleep(300);
  await browser.press("Enter");
}

async function main() {
  env = new TestEnv();
  shots = process.env.REVIEW_RELAY_UI_SHOTS || path.join(env.T, "pane");
  mkdirSync(shots, { recursive: true });
  repo = env.repo("repo");
  // A committed change and an uncommitted change on a branch, so --branch shows both.
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  // The fixture has no remote, so Review Relay compares with this branch, main or master by git's config.
  const target = execFileSync("git", ["branch", "--show-current"], { cwd: repo, encoding: "utf8" }).trim();
  git("checkout", "-qb", "feature");
  // A .ts file, so the first rendered diff carries Highlight.js spans: the check covers highlighting.
  writeFileSync(path.join(repo, "committed.ts"), "export const one = 1;\nexport const two = 2;\n");
  git("add", "committed.ts");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "committed change");
  writeFileSync(path.join(repo, "uncommitted.txt"), "uncommitted line\n");
  writeFileSync(path.join(repo, "plain.ts"), "export const one = 1;\nexport const two = 2;\n");
  // Tall enough to overflow #content, for the scroll check.
  writeFileSync(path.join(repo, "tall.txt"), `${Array.from({ length: 600 }, (_, i) => `tall line ${i + 1}`).join("\n")}\n`);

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

  const created = await c.createAgent({ ...MODEL, cwd: repo, env: env.agentEnv, title: "Viewer pane e2e agent", initialPrompt: 'Reply "ready". Keep every reply to one line.' });
  agent = created.id;
  await until("agent idle", async () => (await c.fetchAgent(agent))?.agent?.status === "idle", 240_000, 2000);
  const connected = await rpc("review.connect", { agentId: agent });
  if (!check("0 connect the agent for the chip", connected.ok, JSON.stringify(connected))) return;
  await until("the start turn to finish", async () => (await c.fetchAgent(agent))?.agent?.status === "idle", 240_000, 2000);
  const { serverId } = JSON.parse(env.run(["daemon", "status", "--json"], 15_000));
  const snapshot = await c.fetchAgent(agent);
  workspaceId = snapshot?.agent?.workspaceId ?? snapshot?.agent?.workspace?.id;
  if (!workspaceId) throw new Error(`no workspaceId on the agent: ${JSON.stringify(snapshot).slice(0, 300)}`);

  browser = await Browser.start(env.T);
  await browser.navigate(`http://${env.listen}/`);
  await until("the app connected", async () => String(await browser.evaluate("location.href")).includes(serverId), 60_000, 500);
  await browser.navigate(`http://${env.listen}/h/${serverId}/agent/${agent}`);
  const consent = await until("plugin consent", () => browser.find("^Allow$"), 30_000, 500).catch(() => null);
  if (consent) await browser.click("^Allow$");

  // Open the review panel: prefer the "+" launcher, else the slash command.
  const launcher = await openPanelThroughLauncher();
  let panelVisible = launcher.opened;
  if (!panelVisible) {
    console.log(`note: the + launcher path failed (${launcher.how}); falling back to /review-relay view`);
    await openPanelThroughCommand();
    panelVisible = Boolean(await until("the panel", () => browser.find("^Review$"), 20_000, 500).catch(() => null));
  }
  check("0 the tab menu lists the review panel", launcher.listed, launcher.how);
  if (!check("0 the review panel opens", panelVisible, launcher.opened ? launcher.how : "via /review-relay view")) return;
  await browser.screenshot(path.join(shots, "panel-open.png"));
  await browser.click("^Review$");
  // (a) the frame renders the file list and a highlighted diff. The viewer's DOM lives in the
  // sandboxed iframe, reached through BiDi's child context (Browser.frameEvaluate).
  const frameReady = () => browser.frameEvaluate(`(() => {
    const text = document.querySelector('#tree') ? document.body.innerText : null;
    return text && text.includes("committed.ts") ? text : null;
  })()`);
  const readFrameTheme = async () => {
    const json = await browser.frameEvaluate(`JSON.stringify({
      mode: document.documentElement.dataset.paseoTheme,
      colorScheme: document.documentElement.style.colorScheme,
      background: document.body.style.background,
      accent: document.documentElement.style.getPropertyValue("--paseo-accent"),
    })`).catch(() => null);
    return json ? JSON.parse(json) : {};
  };
  const themeApplied = (value) => ["light", "dark"].includes(value.mode)
    && value.mode === value.colorScheme && Boolean(value.background && value.accent);
  const themeEvidence = (value) => themeApplied(value) ? JSON.stringify(value) : "no theme";
  const rendered = await until("the viewer page in the frame", frameReady, 60_000, 1000).catch(() => null);
  const filesListed = rendered && rendered.includes("committed.ts") && rendered.includes("uncommitted.txt");
  const diffShown = rendered && rendered.includes("export const one = 1");
  const syntax = await browser
    .frameEvaluate("Boolean(document.querySelector('#content .row .text span'))")
    .catch(() => false);
  check("a the frame renders the file list and a highlighted diff", Boolean(filesListed && diffShown && syntax),
    rendered
      ? `files ${filesListed ? "listed" : "missing"}; the diff ${diffShown ? "shown" : "missing"}; syntax spans ${syntax ? "present" : "absent"}`
      : "the frame stayed empty");
  await browser.screenshot(path.join(shots, "frame-rendered.png"));

  const theme = await readFrameTheme();
  check("a the frame receives Paseo's theme", themeApplied(theme), themeApplied(theme) ? JSON.stringify(theme) : "no theme");

  // Target left, source right; the commit made here reaches the line through the page's own polling.
  const branches = await until("the comparison line", () => browser.find(`^${target}\\s*←\\s*feature$`), 20_000, 500).catch(() => null);
  const detail = await browser.find("^1 commit \\+ uncommitted changes since [0-9a-f]{7}$");
  check("a the pane names the target and source branches", Boolean(branches && detail), `${branches?.text ?? "no branches"} | ${detail?.text ?? "no detail"}`);
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-q", "--allow-empty", "-m", "a second commit");
  const moved = await until("the second commit in the line", () => browser.find("^2 commits \\+ uncommitted changes since [0-9a-f]{7}$"), 20_000, 500).catch(() => null);
  check("a the comparison follows a new commit", Boolean(moved), moved?.text ?? "the line did not change");
  await browser.screenshot(path.join(shots, "comparison.png"));

  // The commit picker. Each choice reloads the frame, whose file list must then hold that part only.
  const press = async (pattern) => {
    await until(`something to press at /${pattern}/`, () => browser.find(pattern), 20_000, 200);
    await browser.click(pattern);
  };
  const showing = (line, listed, missing) => until(`the pane at /${line}/`, async () => {
    const [found, files] = [await browser.find(line), await browser.frameEvaluate("document.querySelector('#tree')?.innerText ?? ''").catch(() => "")];
    return found && listed.every((name) => files.includes(name)) && !missing.some((name) => files.includes(name)) ? found.text : null;
  }, 30_000, 300).catch(() => null);
  await press("^Choose commits$");
  await until("the commit list", () => browser.find("^a second commit$"), 20_000, 200);
  await sleep(500); // the dialog's opening animation
  const rowBefore = await browser.find("^a second commit$");
  await press("^a second commit$");
  await until("the picked commit's summary", () => browser.find("^The last commit and the uncommitted changes$"), 5_000, 200).catch(() => null);
  const rowAfter = await browser.find("^a second commit$");
  check("a picking a commit does not move the list under the pointer", rowBefore?.y === rowAfter?.y, `y ${rowBefore?.y} -> ${rowAfter?.y}`);
  await browser.screenshot(path.join(shots, "picker.png"));
  await press("^Show these changes$");
  const lastCommit = await showing("^only 1 commit \\+ uncommitted changes since [0-9a-f]{7}$", ["uncommitted.txt"], ["committed.ts"]);
  check("a the picker shows the last commit and the uncommitted changes only", Boolean(lastCommit), lastCommit ?? "the line or the files are wrong");
  await browser.screenshot(path.join(shots, "last-commit.png"));

  // Two presses on one commit pick it alone, without the files on disk.
  await press("^Choose commits$");
  await press("^committed change$");
  await until("the start of the range", () => browser.find("^The last 2 commits and the uncommitted changes$"), 5_000, 200).catch(() => null);
  await press("^committed change$");
  await press("^Show these changes$");
  const oldCommit = await showing("^only 1 commit since [0-9a-f]{7} up to [0-9a-f]{7} · read-only, comments hidden$", ["committed.ts"], ["uncommitted.txt"]);
  check("a the picker shows one older commit, read-only", Boolean(oldCommit), oldCommit ?? "the line or the files are wrong");
  // A comment typed there is refused in the page's own error bar, and the page is not reloaded.
  await browser.frameEvaluate("(window.__reviewRelayOldCommit = 'same document', true)");
  await browser.frameEvaluate(`fetch("/v1/comments", { method: "POST", body: JSON.stringify({ path: "committed.ts", line: 0, body: "refused" }) })
    .then((response) => response.json().then((body) => { window.__reviewRelayRefused = response.status + " " + body.error; }))`).catch(() => null);
  const refused = await until("the refusal", () => browser.frameEvaluate("window.__reviewRelayRefused ?? null"), 10_000, 200).catch(() => null);
  const sameDocument = await browser.frameEvaluate("window.__reviewRelayOldCommit ?? null").catch(() => null);
  check("a older commits refuse a comment without a reload",
    String(refused).startsWith("409 ") && sameDocument === "same document" && (await bridgeComments()).length === 0, refused ?? "no answer");
  await browser.screenshot(path.join(shots, "older-commit.png"));

  await press("^Show all changes$");
  const all = await showing("^2 commits \\+ uncommitted changes since [0-9a-f]{7}$", ["committed.ts", "uncommitted.txt"], []);
  check("a Show all changes goes back to the whole branch", Boolean(all), all ?? "the line or the files are wrong");

  // The chip names the agent returned by review.viewer.page and navigates through openAgent.
  const chipText = `Connected to Viewer pane e2e agent`;
  const chip = await until("the connected-agent chip", () => browser.find(`^${chipText}$`), 20_000, 500).catch(() => null);
  check("b the pane shows the connected-agent chip", Boolean(chip), chip?.text ?? "not shown");
  let chipOpened = false;
  if (chip) {
    await browser.click(`^${chipText}$`);
    // openAgent changes the active tab inside the workspace; it need not change the workspace URL.
    chipOpened = Boolean(await until("the agent tab from the chip", () => browser.evaluate(`(() => {
      const box = document.querySelector("textarea");
      if (!box) return null;
      const rect = box.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 ? "agent composer visible" : null;
    })()`), 30_000, 300).catch(() => null));
  }
  check("b the agent chip opens the agent's tab", chipOpened, `${await browser.evaluate("location.href")} (in-workspace tab)`);
  await openPanelThroughCommand();
  const reopened = await until("the pane after the agent detour", frameReady, 60_000, 1000).catch(() => null);
  check("b /review-relay view reopens the pane", Boolean(reopened), reopened ? "the viewer rendered again" : "the viewer did not render again");

  // Kill the exact viewer descendant, not a process found by a global pattern. The viewer comes
  // back in a document that does not have our marker. A native reload can reuse the same React
  // generation: recovery is the fresh, themed, working document, not a particular key value.
  await browser.frameEvaluate("(window.__reviewRelayBeforeKill = 'old frame', true)");
  const beforePid = viewerPids()[0];
  await stopViewerProcess();
  const recovered = await until("the pane after the viewer was killed", async () => {
    try {
      const text = await frameReady();
      const marker = await browser.frameEvaluate("window.__reviewRelayBeforeKill ?? null");
      return text && marker === null ? text : null;
    } catch {
      // Recovery temporarily removes HtmlFrame while it requests and mounts the replacement.
      // A missing or navigated context is not failure yet; keep polling until the real deadline.
      return null;
    }
  }, 90_000, 1000).catch(() => null);
  const afterPids = viewerPids();
  const recoveredTheme = await readFrameTheme();
  const recoveredWithTheme = Boolean(recovered) && themeApplied(recoveredTheme);
  check("c killing the viewer makes the pane recover in a new themed frame", recoveredWithTheme && afterPids.length === 1 && afterPids[0] !== beforePid,
    recovered
      ? `viewer pid ${beforePid} -> ${afterPids[0] ?? "none"}; frame rendered again; theme ${themeEvidence(recoveredTheme)}`
      : "the frame did not reload and render");

  // (d) keyboard: the viewer's own keys, with an effect-proven fallback. Real input goes first
  // (keys on the top context, after a real pointer press focused the frame); when the effect does
  // not appear, the same key is retried as a synthetic KeyboardEvent in the frame, and the check
  // records the path that produced the effect: only "focused keys" proves real keyboard input.
  const selectedFile = () => browser.frameEvaluate("document.querySelector('#crumb')?.innerText.trim() || null").catch(() => null);
  const firstFile = await selectedFile();
  const switchPath = await browser.inputWithFallback(
    { real: () => browser.press("}", { frame: true }), synthetic: () => browser.pressSynthetic("}") },
    async () => {
      const value = await selectedFile();
      return value && value !== firstFile ? value : null;
    },
  );
  const secondFile = switchPath === "none" ? null : await selectedFile();
  check("d the viewer's navigation keys work (} moves to the next file)", switchPath !== "none",
    `${secondFile ? `${firstFile} -> ${secondFile}` : `stayed on ${firstFile ?? "nothing"}`} via ${switchPath}`);
  const finderPath = await browser.inputWithFallback(
    { real: () => browser.press(["Control", "e"], { frame: true }), synthetic: () => browser.pressSynthetic(["Control", "e"]) },
    () => browser.frameEvaluate("(() => { const finder = document.querySelector('#finder'); return Boolean(finder && !finder.hidden) || null; })()").catch(() => null),
  );
  check("d the finder opens on Ctrl+E", finderPath !== "none", `finder open via ${finderPath}`);
  // Close the finder again, whichever path opened it.
  await browser.inputWithFallback(
    { real: () => browser.press("Escape", { frame: true }), synthetic: () => browser.pressSynthetic("Escape") },
    () => browser.frameEvaluate("(() => { const finder = document.querySelector('#finder'); return finder?.hidden ? true : null; })()").catch(() => null),
  );
  await browser.screenshot(path.join(shots, "keyboard.png"));

  // The finder takes typed text: open it, type the name, accept the first hit. Typing has its own
  // effect-proven fallback (real keys, else value+input event in the focused field).
  await browser.inputWithFallback(
    { real: () => browser.press(["Control", "e"], { frame: true }), synthetic: () => browser.pressSynthetic(["Control", "e"]) },
    () => browser.frameEvaluate("(() => { const finder = document.querySelector('#finder'); return Boolean(finder && !finder.hidden) || null; })()").catch(() => null),
  );
  const tallTypePath = await browser.inputWithFallback(
    { real: () => browser.type("tall.txt", { frame: true }), synthetic: () => browser.typeInFrameSynthetic("tall.txt") },
    () => browser.frameEvaluate("(() => { const input = document.querySelector('#finder-input'); return input && input.value.includes('tall') ? input.value : null; })()").catch(() => null),
  );
  await browser.inputWithFallback(
    { real: () => browser.press("Enter", { frame: true }), synthetic: () => browser.pressSynthetic("Enter") },
    async () => {
      const rows = await browser.frameEvaluate("document.querySelectorAll('#content .row[data-line]').length").catch(() => 0);
      return rows > 500 ? rows : null;
    },
    30_000,
  );
  const scrollTop = () => browser.frameEvaluate("document.querySelector('#content')?.scrollTop ?? null").catch(() => null);
  const beforeScroll = await scrollTop();
  const scrollPath = await browser.inputWithFallback(
    { real: () => browser.wheel("#content", 0, 600), synthetic: () => browser.scrollInFrameSynthetic("#content", 600) },
    async () => {
      const value = await scrollTop();
      return value !== null && Number(value) > Number(beforeScroll ?? 0) ? value : null;
    },
  );
  const afterScroll = await scrollTop();
  check(
    "e scrolling inside the frame works",
    scrollPath !== "none",
    `scroll over tall.txt (opened by typing via ${tallTypePath}): scrollTop ${beforeScroll} -> ${afterScroll} via ${scrollPath}`,
  );
  await browser.screenshot(path.join(shots, "scrolled.png"));

  // (b) a comment typed in the pane reaches the review with source "human". The user path: a real
  // pointer press on a new-side line number (.num.new) opens the composer (mousedown selects the
  // line, mouseup starts the composer), then the text is typed into the focused textarea and
  // Ctrl+Enter submits. Every step falls back synthetically when its effect does not appear, and
  // the check records which paths produced the comment.
  const commentBody = `pane comment ${Date.now()}`;
  const composerThere = () => browser.frameEvaluate("Boolean(document.querySelector('.composer textarea')) || null").catch(() => null);
  const composerPath = await browser.inputWithFallback(
    { real: async () => (await browser.clickInFrame(".num.new"), "real click"), synthetic: () => browser.openComposerSynthetic() },
    composerThere,
  );
  const typedCommentPath = await browser.inputWithFallback(
    { real: () => browser.type(commentBody, { frame: true }), synthetic: () => browser.typeInFrameSynthetic(commentBody) },
    () => browser.frameEvaluate(`(() => { const box = document.querySelector('.composer textarea'); return box && box.value === ${JSON.stringify(commentBody)} ? true : null; })()`).catch(() => null),
  );
  const submittedPath = await browser.inputWithFallback(
    { real: () => browser.press(["Control", "Enter"], { frame: true }), synthetic: () => browser.pressSynthetic(["Control", "Enter"]) },
    async () => {
      const comments = await bridgeComments();
      return comments.some((comment) => comment.body === commentBody) ? true : null;
    },
    20_000,
  );
  const inReview = await until("the comment in the review", async () => {
    const comments = await bridgeComments();
    return comments.some((comment) => comment.body === commentBody) ? comments : null;
  }, 20_000, 500).catch(() => null);
  const humanSource = inReview?.find((comment) => comment.body === commentBody)?.source;
  check("b a comment typed in the pane reaches the review with source human",
    Boolean(inReview) && humanSource === "human",
    inReview === null
      ? "no comment arrived"
      : `source ${humanSource} (composer via ${composerPath}, typing via ${typedCommentPath}, submit via ${submittedPath})`);
  const reachedAgent = await until("the pane comment in the connected agent's queue or turn", async () => {
    const payload = await c.fetchAgentTimeline(agent);
    return (payload?.entries ?? []).some((entry) => entry?.item?.type === "user_message" && String(entry.item.text).includes(commentBody)) || null;
  }, 30_000, 500).catch(() => null);
  check("b the pane comment reaches the connected agent", Boolean(reachedAgent), reachedAgent ? "listed in its timeline" : "not delivered");
  await browser.screenshot(path.join(shots, "comment-in-pane.png"));
  const shownInPane = await until("the comment in the pane", async () => (await browser.frameText()).includes(commentBody), 10_000, 500).catch(() => null);
  check("b the comment shows in the pane's thread list", Boolean(shownInPane), shownInPane ? "listed" : "not listed");

  // (c) a comment added outside the pane shows up through the event subscription, no reload.
  // The comment lands on the file the frame is showing (tall.txt by now): the viewer renders
  // only the selected file's threads, so the body would never appear on another file.
  const outsideBody = `outside comment ${Date.now()}`;
  const onFile = (await selectedFile()) ?? "tall.txt";
  await browser.frameEvaluate("(window.__reviewRelayEventDocument = 'same document', true)");
  await outsideComment(outsideBody, 0, onFile);
  const viaEvents = await until("the outside comment in the pane", async () => {
    const text = await browser.frameText();
    const marker = await browser.frameEvaluate("window.__reviewRelayEventDocument ?? null");
    return text.includes(outsideBody) && marker === "same document" ? text : null;
  }, 20_000, 1000).catch(() => null);
  check("c a comment added outside the pane shows up through events", Boolean(viaEvents),
    viaEvents ? `shown without a reload (on ${onFile})` : `not shown by events on the same document (on ${onFile})`);
  await browser.screenshot(path.join(shots, "outside-comment.png"));

  // (f) a 20,000-line new file's view, deliberately above the 1 Mi-char sharding threshold, loads.
  writeFileSync(path.join(repo, "big.txt"), `${Array.from({ length: 20_000 }, (_, i) => `line ${i + 1} of the big file ${"x".repeat(70)}`).join("\n")}\n`);
  const sizeStart = performance.now();
  const bigView = await until("the big view through the bridge", async () => {
    const answer = await rpc("review.viewer.request", {
      workspaceId,
      kind: "branch",
      method: "GET",
      path: `/v1/view?path=${encodeURIComponent("big.txt")}`,
    });
    return answer.body?.lines?.length === 20_000 ? answer : null;
  }, 120_000, 2_000).catch(() => null);
  const sizeMs = Math.round(performance.now() - sizeStart);
  const bytes = bigView ? JSON.stringify(bigView.body).length : 0;
  check("f a 20,000-line view loads through the bridge", Boolean(bigView),
    bigView
      ? `${(bytes / 1024 / 1024).toFixed(2)} MB in ${sizeMs} ms; ${bytes > Math.floor(1024 * 1024) ? "sharded" : "unsharded"}`
      : "no answer");
  // And the frame can show it: open the file through the viewer's finder, the same effect-proven
  // way. The viewer polls files every 1.5 s, so wait until big.txt is among them first.
  await until("big.txt listed", async () => (await browser.frameText()).includes("big.txt"), 30_000, 1000).catch(() => null);
  const bigKeysPath = await browser.inputWithFallback(
    { real: () => browser.press(["Control", "e"], { frame: true }), synthetic: () => browser.pressSynthetic(["Control", "e"]) },
    () => browser.frameEvaluate("(() => { const finder = document.querySelector('#finder'); return Boolean(finder && !finder.hidden) || null; })()").catch(() => null),
  );
  const bigTypePath = await browser.inputWithFallback(
    { real: () => browser.type("big.txt", { frame: true }), synthetic: () => browser.typeInFrameSynthetic("big.txt") },
    () => browser.frameEvaluate("(() => { const input = document.querySelector('#finder-input'); return input && input.value.includes('big') ? input.value : null; })()").catch(() => null),
  );
  const bigShown = await browser.inputWithFallback(
    { real: () => browser.press("Enter", { frame: true }), synthetic: () => browser.pressSynthetic("Enter") },
    async () => {
      const rows = await browser.frameEvaluate("document.querySelectorAll('#content .row[data-line]').length").catch(() => 0);
      return rows > 1000 ? rows : null;
    },
    120_000,
  );
  check("f the frame renders the big file", bigShown !== "none", bigShown !== "none" ? `${bigShown} (finder keys via ${bigKeysPath}, typing via ${bigTypePath})` : `not rendered (finder keys via ${bigKeysPath}, typing via ${bigTypePath})`);
  await browser.screenshot(path.join(shots, "big-file.png"));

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
    if (failed && browser) {
      await browser.screenshot(path.join(shots, "failure.png")).catch(() => undefined);
      browser.dumpConsole(path.join(shots, "console.log"));
    }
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
