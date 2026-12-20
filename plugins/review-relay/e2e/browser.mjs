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
    let spawnError = null;
    browser.process.once("error", (error) => {
      spawnError = error;
    });
    let stderr = "";
    browser.process.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    await until("Firefox's WebDriver BiDi", () => {
      if (spawnError) throw new Error(`could not start Firefox: ${spawnError.message}`, { cause: spawnError });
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
    // A headless top-level context can stay backgrounded until a pointer arrives. Timers and the
    // daemon connection then remain suspended, which is not how a visible app behaves for a user.
    await this.command("browsingContext.activate", { context: this.context });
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
   * The context of the newest child browsing context (the plugin's active HtmlFrame iframe),
   * refreshed on every call so a reloaded frame is followed. BiDi can retain hidden older contexts
   * temporarily. BiDi reaches into a child context regardless of the iframe's sandbox, which
   * same-realm DOM access cannot.
   */
  async frameContext() {
    const tree = await this.command("browsingContext.getTree", { root: this.context, maxDepth: 1 });
    const children = tree.contexts[0]?.children ?? [];
    return children.at(-1)?.context ?? null;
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
   * The iframe's box in page coordinates. Key and pointer actions are addressed to the top-level
   * browsing context, so a point inside the frame must be translated: the frame is sandboxed
   * (its contentDocument is null from the page), but its layout box still is.
   */
  async frameBoxInPage() {
    const found = await this.evaluate(`(() => {
      const frame = document.querySelector("iframe");
      if (!frame) return null;
      const r = frame.getBoundingClientRect();
      return JSON.stringify({ x: r.x, y: r.y, width: r.width, height: r.height });
    })()`);
    return found ? JSON.parse(found) : null;
  }

  /**
   * The center of the first element matching `selector` inside the frame, translated from the
   * frame's own viewport (where its getBoundingClientRect applies) into page coordinates.
   */
  async framePointInPage(selector) {
    const box = await this.frameBoxInPage();
    if (!box) throw new Error("no iframe in the page");
    // The iframe's border (clientLeft/Top) sits between its box and the child's viewport origin,
    // where the frame's own getBoundingClientRect starts.
    const inset = JSON.parse(
      (await this.evaluate(`(() => {
        const frame = document.querySelector("iframe");
        return JSON.stringify(frame ? { left: frame.clientLeft, top: frame.clientTop } : { left: 0, top: 0 });
      })()`)) ?? "{\"left\":0,\"top\":0}",
    );
    const found = await this.frameEvaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      // A real press can only land on what is on screen (the target may have scrolled away).
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
    })()`);
    if (!found) throw new Error(`nothing matches ${selector} in the frame`);
    const point = JSON.parse(found);
    return { x: Math.round(box.x + inset.left + point.x), y: Math.round(box.y + inset.top + point.y) };
  }

  /**
   * A real pointer press on a point inside the frame, sent to the top context in page
   * coordinates. This both clicks the target and moves focus into the iframe, which is what makes
   * later key actions reach the viewer: BiDi key actions go to the focused element, and focus
   * never enters a sandboxed iframe without a pointer press inside it.
   */
  async clickInFrame(selector) {
    const { x, y } = await this.framePointInPage(selector);
    await this.command("input.performActions", {
      context: this.context,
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

  /**
   * Presses one key or a chord on the top-level context, after focusing the frame with a pointer
   * press. A chord is `[modifier, key]` with modifier "Control", "Shift", "Alt" or "Meta"; a bare
   * string is one key ("a", "Enter", "Escape", "ArrowDown", ...). Returns the input path used:
   * "focused keys" when the frame could be focused for real key events, "synthetic" when the
   * press had to be dispatched as a KeyboardEvent in the frame instead.
   */
  async press(key, { frame = false } = {}) {
    const chord = Array.isArray(key) ? key : [key];
    if (!frame) return this.pressKeysOn(this.context, chord);
    if (await this.frameHasFocus()) return this.pressKeysOn(this.context, chord);
    // The viewer script-focuses its own inputs (the finder, the composer): press that input
    // before anything else, so a stray focus click never lands somewhere that would dismiss it.
    if ((await this.refocusFrameInput()) && (await this.frameHasFocus())) return this.pressKeysOn(this.context, chord);
    if (await this.focusFrame()) return this.pressKeysOn(this.context, chord);
    // Last resort: a synthetic KeyboardEvent on the frame's focused element. The viewer's
    // handlers do not check isTrusted, but this proves the handler logic, not real input.
    return (await this.pressSynthetic(chord)).replace("synthetic keys", "synthetic");
  }

  /**
   * Types text into whatever has focus, one key per character, and returns the path used:
   * "typed keys" for real key events after the frame took focus, "synthetic value" when focus
   * would not enter the frame and the value had to be written into the focused input directly,
   * "no focused input" when there was nothing to type into.
   */
  async type(text, { frame = false } = {}) {
    if (frame && !(await this.frameHasFocus())) {
      if (!((await this.refocusFrameInput()) || (await this.focusFrame())) || !(await this.frameHasFocus())) {
        return (await this.typeInFrameSynthetic(text)) ?? "no focused input";
      }
    }
    for (const character of text) {
      await this.pressKeysOn(this.context, [character]);
      await sleep(15);
    }
    return "typed keys";
  }

  /**
   * Whether key actions on the top context reach the frame: the page's active element is the
   * iframe. Not the frame's document.hasFocus(), which headless Firefox always reports false.
   */
  async frameHasFocus() {
    return Boolean(await this.evaluate("document.activeElement === document.querySelector('iframe')").catch(() => false));
  }

  /** Focuses the iframe element from the page, which routes top-context key actions into it. */
  async focusIframeElement() {
    await this.evaluate("(document.querySelector('iframe')?.focus(), true)");
  }

  /**
   * Presses the frame's focused input (when the viewer script-focused one) with a real pointer
   * press, restoring focus to exactly that element. Returns whether such an input was pressed.
   * Clicking the input itself is safe: the finder's backdrop only closes on a press on the
   * backdrop, and the composer is inline.
   */
  async refocusFrameInput() {
    const marked = await this.frameEvaluate(`(() => {
      const target = document.activeElement;
      if (!target || !/^(INPUT|TEXTAREA)$/.test(target.tagName)) return null;
      const rect = target.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      document.querySelectorAll("[data-pane-focus-target]").forEach((el) => el.removeAttribute("data-pane-focus-target"));
      target.setAttribute("data-pane-focus-target", "1");
      return "ok";
    })()`).catch(() => null);
    if (!marked) return false;
    try {
      await this.clickInFrame("[data-pane-focus-target]");
      if (!(await this.frameHasFocus())) await this.focusIframeElement();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Writes `text` into the frame's focused input and fires its input event, for when real focus
   * cannot be obtained. The viewer listens to `input` on its fields, so its own logic runs; this
   * proves the handlers, not that real typing reaches the frame. Null when nothing is focused.
   */
  async typeInFrameSynthetic(text) {
    return this.frameEvaluate(`(() => {
      const target = document.activeElement;
      if (!target || !/^(INPUT|TEXTAREA)$/.test(target.tagName)) return null;
      target.value = ${JSON.stringify(text)};
      target.dispatchEvent(new Event("input", { bubbles: true }));
      return "synthetic value";
    })()`).catch(() => null);
  }

  /**
   * The synthetic counterpart of the `.num.new` click that opens the composer. The viewer's
   * #content handler reads event.target.closest('.num.new'), so the mousedown is dispatched on
   * the line-number element itself and bubbles; the document mouseup then starts the composer,
   * exactly the two events a real press produces. For when a real pointer press has no effect.
   */
  async openComposerSynthetic() {
    await this.frameEvaluate(`(() => {
      const num = document.querySelector('.num.new');
      if (!num) return;
      num.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, shiftKey: false }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
    })()`);
    return "synthetic composer";
  }

  /**
   * Sends key actions to one browsing context. The key value is the raw character or the BiDi
   * normalized code point for named keys.
   */
  async pressKeysOn(context, chord) {
    const keyOf = (name) => KEY_NAMES[name] ?? name;
    const actions = [];
    for (let at = 0; at < chord.length; at += 1) {
      const mapped = keyOf(chord[at]);
      if (at < chord.length - 1) actions.push({ type: "keyDown", value: mapped });
      else actions.push({ type: "keyDown", value: mapped }, { type: "keyUp", value: mapped });
    }
    // Release the modifiers in reverse, so a chord leaves no key held.
    for (let at = chord.length - 2; at >= 0; at -= 1) actions.push({ type: "keyUp", value: keyOf(chord[at]) });
    await this.command("input.performActions", {
      context,
      actions: [{ type: "key", id: "keyboard", actions }],
    });
    return "focused keys";
  }

  /**
   * Puts focus inside the frame with a real pointer press, and reports whether the frame's
   * document now owns the focus. Focus is what routes later key actions on the top context into
   * the viewer. The press lands on a diff row's text: an inert cell, so the click only focuses
   * the frame (a line-number click would open the composer, and the tree would switch files).
   */
  async focusFrame() {
    try {
      await this.clickInFrame(".row[data-line] .text, #crumb");
    } catch {
      return false;
    }
    // In headless Firefox a press on an inert element inside the frame does not move focus into
    // it; focusing the iframe element from the page does (checked with a plain sandboxed srcdoc).
    if (!(await this.frameHasFocus())) await this.focusIframeElement();
    return this.frameHasFocus();
  }

  /**
   * Dispatches a synthetic keydown+keyup for a chord in the frame, as the fallback when real key
   * input produces no effect. `key` and the modifier flags are derived so `commandKey(event)`
   * (ctrlKey on Linux) and key matching behave; synthetic events do not perform native actions,
   * they only run the viewer's handlers. Returns "synthetic keys".
   */
  async pressSynthetic(key) {
    const chord = Array.isArray(key) ? key : [key];
    const control = chord.includes("Control");
    const last = chord[chord.length - 1];
    await this.frameEvaluate(`(() => {
      const key = ${JSON.stringify(last)};
      const control = ${JSON.stringify(control)};
      const target = document.activeElement ?? document.body;
      // Only key and the modifier flags matter to the viewer's handlers; code is best-effort.
      const code = /^[a-z]$/i.test(key) ? \`Key\${key.toUpperCase()}\` : /^[0-9]$/.test(key) ? \`Digit\${key}\` : key;
      const options = { key, code, ctrlKey: control, metaKey: false, altKey: false, shiftKey: false, bubbles: true, cancelable: true };
      target.dispatchEvent(new KeyboardEvent("keydown", options));
      target.dispatchEvent(new KeyboardEvent("keyup", options));
    })()`);
    return "synthetic keys";
  }

  /** A real pointer press at page coordinates, in the page's context. */
  async clickAt(x, y) {
    await this.command("input.performActions", {
      context: this.context,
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

  /**
   * A real wheel scroll over the center of `selector` in the frame, addressed to the top context
   * in page coordinates (pointer and wheel input goes through the frame's box, like clicks).
   */
  async wheel(selector, deltaX, deltaY) {
    const { x, y } = await this.framePointInPage(selector);
    await this.command("input.performActions", {
      context: this.context,
      actions: [{
        type: "wheel",
        id: "wheel",
        actions: [{ type: "scroll", x, y, deltaX, deltaY }],
      }],
    });
    return "real wheel";
  }

  /**
   * The synthetic counterpart of `wheel`: scrolls `#content` (the viewer's scroll container) by
   * writing scrollTop in the frame, for when real wheel input has no effect.
   */
  async scrollInFrameSynthetic(selector, deltaY) {
    await this.frameEvaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (el) el.scrollTop += ${Number(deltaY) || 0};
    })()`);
    return "synthetic scroll";
  }

  /** The frame's visible text, for content checks across the whole viewer. */
  frameText() {
    return this.frameEvaluate("document.body.innerText");
  }

  /**
   * One input step with an effect-proven fallback: `step.real` runs first (real input through the
   * top context), then `effect()` polls for its result. When real input produces no effect within
   * `timeout` ms, `step.synthetic` runs instead (synthetic events or direct DOM writes in the
   * frame) and the effect is polled again. Returns which path produced the effect, so a check can
   * label its evidence; "none" when neither did.
   */
  async inputWithFallback(step, effect, timeout = 8_000) {
    const sawEffect = async () => {
      try {
        return (await effect()) ?? null;
      } catch {
        return null;
      }
    };
    const realPath = await step.real();
    if (await until("the effect of real input", sawEffect, timeout, 250).catch(() => null)) return realPath;
    await step.synthetic();
    if (await until("the effect of synthetic input", sawEffect, timeout, 250).catch(() => null)) return "synthetic";
    return "none";
  }

  /**
   * The console entries captured so far: `{level, text, realm, context, time}`. `context` is the
   * browsing context (the page, or the frame's), so host and viewer-frame messages can be told apart.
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
