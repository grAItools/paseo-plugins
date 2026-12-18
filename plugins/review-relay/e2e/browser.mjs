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
      if (!answer) return;
      browser.pending.delete(message.id);
      answer(message);
    });
    await browser.command("session.new", { capabilities: {} });
    browser.context = (await browser.command("browsingContext.getTree", {})).contexts[0].context;
    await browser.command("browsingContext.setViewport", { context: browser.context, viewport: { width: 1400, height: 900 } });
    return browser;
  }

  constructor() {
    this.process = null;
    this.ws = null;
    this.context = null;
    this.sequence = 0;
    this.pending = new Map();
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
