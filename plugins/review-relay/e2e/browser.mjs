// Headless Firefox driven over WebDriver BiDi, with no driver or browser download: Firefox speaks
// BiDi itself on --remote-debugging-port. Only what the UI test needs.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { sleep, until } from "./lib.mjs";

// `ws` comes with @getpaseo/client, which the end-to-end test already uses.
const WebSocket = createRequire(import.meta.url)("ws");

// WebDriver BiDi key actions use the raw key for printable characters and these code points for
// the rest (the "normalized key value" table in the spec's input actions).
const KEY_NAMES = {
  Control: "\uE009",
  Shift: "\uE008",
  Alt: "\uE00A",
  Meta: "\uE03D",
  Enter: "\uE006",
  Escape: "\uE00C",
  Tab: "\uE004",
  ArrowUp: "\uE013",
  ArrowDown: "\uE015",
  ArrowLeft: "\uE012",
  ArrowRight: "\uE014",
  Backspace: "\uE003",
  Delete: "\uE017",
};

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export class Browser {
  /** Starts Firefox with a fresh profile under `dir`. Call `close()` in a finally. */
  static async start(dir) {
    const browser = new Browser();
    const profile = path.join(dir, "firefox-profile");
    mkdirSync(profile);
    const port = await freePort();
    // cwd in the test folder, so the harness counts Firefox among the processes it must see exit.
    browser.process = spawn("firefox", ["--headless", "--no-remote", "--profile", profile, `--remote-debugging-port=${port}`, "about:blank"], {
      cwd: dir,
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, MOZ_HEADLESS: "1" },
    });
    let stderr = "";
    browser.process.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    await until("Firefox's WebDriver BiDi", () => {
      if (browser.process.exitCode !== null) throw new Error(`firefox exited with ${browser.process.exitCode}: ${stderr.slice(-500)}`);
      return stderr.includes("WebDriver BiDi listening");
    }, 60_000, 250);
    browser.ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
    await new Promise((resolve, reject) => {
      browser.ws.once("open", resolve);
      browser.ws.once("error", reject);
    });
    browser.ws.on("message", (data) => {
      const message = JSON.parse(data);
      const answer = message.id !== undefined ? browser.pending.get(message.id) : undefined;
      if (answer) {
        browser.pending.delete(message.id);
        answer(message);
        return;
      }
      // Events arrive with no id. Console entries are kept for failure reports.
      if (message.type === "event" && message.method === "log.entryAdded") {
        const entry = message.params ?? {};
        browser.console.push({
          level: entry.level ?? "unknown",
          text: String(entry.text ?? "").slice(0, 2_000),
          realm: entry.source?.realm ?? null,
          context: entry.source?.context ?? null,
          time: new Date().toISOString(),
        });
      }
    });
    await browser.command("session.new", { capabilities: {} });
    browser.context = (await browser.command("browsingContext.getTree", {})).contexts[0].context;
    await browser.command("browsingContext.setViewport", { context: browser.context, viewport: { width: 1400, height: 900 } });
    // Console capture: log.entryAdded covers console.log/error and uncaught errors in the page and
    // its iframes; each entry names the browsing context it came from.
    await browser.command("session.subscribe", { events: ["log.entryAdded"] });
    return browser;
  }

  constructor() {
    this.process = null;
    this.ws = null;
    this.context = null;
    this.sequence = 0;
    this.pending = new Map();
    this.console = [];
  }

  command(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer in 60 s`));
      }, 60_000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.type === "error") reject(new Error(`${method}: ${message.error}: ${message.message}`));
        else resolve(message.result);
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async navigate(url) {
    await this.command("browsingContext.navigate", { context: this.context, url, wait: "complete" });
  }

  /** Evaluates `expression` in the page and returns its value (strings, numbers, booleans, null). */
  async evaluate(expression) {
    const result = await this.command("script.evaluate", { expression, target: { context: this.context }, awaitPromise: true });
    if (result.type === "exception") throw new Error(`page script: ${result.exceptionDetails?.text}`);
    return result.result?.value ?? null;
  }

  text() {
    return this.evaluate("document.body.innerText");
  }

  /**
   * The innermost element whose trimmed text matches `pattern` (a RegExp source): its center and
   * whether its text is cut (scrollWidth > clientWidth on it or its parent). Null if none.
   */
  async find(pattern) {
    const found = await this.evaluate(`(() => {
      const re = new RegExp(${JSON.stringify(pattern)});
      const el = [...document.querySelectorAll("body *")].filter((e) => re.test((e.innerText ?? e.textContent ?? "").trim())).pop();
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cut = (e) => Boolean(e) && e.scrollWidth > e.clientWidth + 1;
      return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: el.innerText.trim(), cut: cut(el) || cut(el.parentElement) });
    })()`);
    return found ? JSON.parse(found) : null;
  }

  /**
   * The context of the first child browsing context (the plugin's HtmlFrame iframe), refreshed on
   * every call so a reloaded frame is followed. Null while the frame is not there. BiDi reaches
   * into a child context regardless of the iframe's sandbox, which same-realm DOM access cannot.
   */
  async frameContext() {
    const tree = await this.command("browsingContext.getTree", { root: this.context, maxDepth: 1 });
    const children = tree.contexts[0]?.children ?? [];
    return children[0]?.context ?? null;
  }

  /** `evaluate` in the frame's context; throws when no frame is open. */
  async frameEvaluate(expression) {
    const context = await this.frameContext();
    if (!context) throw new Error("no iframe context");
    const result = await this.command("script.evaluate", { expression, target: { context }, awaitPromise: true });
    if (result.type === "exception") throw new Error(`frame script: ${result.exceptionDetails?.text}`);
    return result.result?.value ?? null;
  }

  /**
   * Presses one key or a chord. A chord is `[modifier, key]` with modifier "Control", "Shift",
   * "Alt" or "Meta"; a bare string is one key ("a", "Enter", "Escape", "ArrowDown", ...).
   * `{ frame: true }` sends the keys to the frame's context instead of the page's.
   */
  async press(key, { frame = false } = {}) {
    const chord = Array.isArray(key) ? key : [key];
    const keyOf = (name) => KEY_NAMES[name] ?? name;
    const actions = [];
    for (let at = 0; at < chord.length; at += 1) {
      const mapped = keyOf(chord[at]);
      if (at < chord.length - 1) actions.push({ type: "keyDown", value: mapped });
      else actions.push({ type: "keyDown", value: mapped }, { type: "keyUp", value: mapped });
    }
    // Release the modifiers in reverse, so a chord leaves no key held.
    for (let at = chord.length - 2; at >= 0; at -= 1) actions.push({ type: "keyUp", value: keyOf(chord[at]) });
    const context = frame ? await this.frameContext() : this.context;
    if (!context) throw new Error("no iframe context");
    await this.command("input.performActions", {
      context,
      actions: [{ type: "key", id: "keyboard", actions }],
    });
  }

  /** Types text into whatever has focus, one key per character, in the page's or the frame's context. */
  async type(text, { frame = false } = {}) {
    const context = frame ? await this.frameContext() : this.context;
    if (!context) throw new Error("no iframe context");
    for (const character of text) {
      await this.command("input.performActions", {
        context,
        actions: [{ type: "key", id: "keyboard", actions: [{ type: "keyDown", value: character }, { type: "keyUp", value: character }] }],
      });
      await sleep(15);
    }
  }

  /** A real pointer press at page coordinates, in the page's or the frame's context. */
  async clickAt(x, y, { frame = false } = {}) {
    const context = frame ? await this.frameContext() : this.context;
    if (!context) throw new Error("no iframe context");
    await this.command("input.performActions", {
      context,
      actions: [{
        type: "pointer",
        id: "mouse",
        parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerMove", x, y },
          { type: "pointerDown", button: 0 },
          { type: "pause", duration: 50 },
          { type: "pointerUp", button: 0 },
        ],
      }],
    });
  }

  /** Clicks the center of the first element matching a CSS selector, in the page or the frame. */
  async clickSelector(selector, { frame = false } = {}) {
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
    })()`;
    const found = frame ? await this.frameEvaluate(expression) : await this.evaluate(expression);
    if (!found) throw new Error(`nothing matches ${selector}`);
    const { x, y } = JSON.parse(found);
    await this.clickAt(x, y, { frame });
  }

  /** A real wheel scroll at the center of `selector` (default: the frame's #content). */
  async wheel(selector, deltaX, deltaY) {
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
    })()`;
    const found = await this.frameEvaluate(expression);
    if (!found) throw new Error(`nothing matches ${selector}`);
    const { x, y } = JSON.parse(found);
    const context = await this.frameContext();
    if (!context) throw new Error("no iframe context");
    await this.command("input.performActions", {
      context,
      actions: [{
        type: "wheel",
        id: "wheel",
        actions: [{ type: "scroll", x, y, deltaX, deltaY }],
      }],
    });
  }

  /** The frame's visible text, for content checks across the whole viewer. */
  frameText() {
    return this.frameEvaluate("document.body.innerText");
  }

  /**
   * The console entries captured so far: `{level, text, realm, context, time}`. `context` is the
   * browsing context (the page, or the frame's), so the pane's `[review-relay pane]` lines are
   * told apart from the viewer page's own.
   */
  consoleEntries() {
    return [...this.console];
  }

  /**
   * The console's errors and warnings, one per line, newest last. BiDi names the level "warn" but
   * the payload may say "warning"; both are kept. An entry's origin is "in frame" only when its
   * context is not the page's own (the page and an iframe are distinct browsing contexts).
   */
  consoleProblems() {
    return this.console
      .filter((entry) => ["error", "warn", "warning"].includes(entry.level))
      .map((entry) => `[${entry.level}${entry.context && entry.context !== this.context ? " in frame" : ""}] ${entry.text}`);
  }

  /** Real pointer input at the center of the element `find(pattern)` returns. */
  async click(pattern) {
    const target = await this.find(pattern);
    if (!target) throw new Error(`nothing to click matches /${pattern}/`);
    await this.command("input.performActions", {
      context: this.context,
      actions: [{
        type: "pointer",
        id: "mouse",
        parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerMove", x: target.x, y: target.y },
          { type: "pointerDown", button: 0 },
          { type: "pause", duration: 50 },
          { type: "pointerUp", button: 0 },
        ],
      }],
    });
  }

  async screenshot(file) {
    const { data } = await this.command("browsingContext.captureScreenshot", { context: this.context });
    writeFileSync(file, Buffer.from(data, "base64"));
  }

  /** Writes every captured console entry, newest last, for a failure's shots folder. */
  dumpConsole(file) {
    const lines = this.console.map((entry) => `${entry.time} [${entry.level}]${entry.context === this.context ? "" : " frame"}: ${entry.text}`);
    writeFileSync(file, `${lines.join("\n")}\n`);
  }

  async close() {
    try {
      if (this.ws?.readyState === WebSocket.OPEN) {
        await Promise.race([this.command("session.end", {}).catch(() => undefined), sleep(3000)]);
        this.ws.close();
      }
    } catch {}
    if (this.process && this.process.exitCode === null) {
      this.process.kill("SIGTERM");
      await until("firefox to exit", () => this.process.exitCode !== null || this.process.signalCode !== null, 10_000).catch(() => {
        this.process.kill("SIGKILL");
      });
    }
  }
}
