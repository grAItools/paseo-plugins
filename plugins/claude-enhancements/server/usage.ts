/**
 * The usage model of the guard: what a reading is, how fast it grows, and when to pause. Pure, so
 * the tests can drive it with plain numbers.
 */

/** The two Claude windows that block every model: `five_hour` and `weekly`, as Paseo names them. */
export type WindowId = "five_hour" | "weekly";
export const WINDOW_IDS: readonly WindowId[] = ["five_hour", "weekly"];

export interface WindowReading {
  usedPct: number;
  /** Epoch ms. */
  resetsAt: number;
}

export interface Reading {
  /** Epoch ms when the numbers were measured: a fetch, or a rate-limit event of a running agent. */
  at: number;
  windows: Partial<Record<WindowId, WindowReading>>;
}

/** The window fields of a Paseo usage report, as `listUsage` and `usage_report_changed` carry them. */
interface ReportWindow {
  id: string;
  usedPct?: number | null;
  resetsAt?: string | null;
}

/** One report's windows, or null when it has neither Claude window with a usage and a reset. */
export function readWindows(windows: readonly ReportWindow[], at: number): Reading | null {
  const reading: Reading = { at, windows: {} };
  for (const window of windows) {
    if (!(WINDOW_IDS as readonly string[]).includes(window.id)) continue;
    const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    if (typeof window.usedPct !== "number" || !Number.isFinite(window.usedPct) || !Number.isFinite(resetsAt)) continue;
    reading.windows[window.id as WindowId] = { usedPct: window.usedPct, resetsAt };
  }
  return Object.keys(reading.windows).length ? reading : null;
}

/**
 * Several Claude logins in one reading: each window keeps the fullest login, so the guard pauses
 * for the first login to run out. Agents of the other logins pause with it (documented limit).
 */
export function fullest(readings: readonly Reading[]): Reading | null {
  if (!readings.length) return null;
  const merged: Reading = { at: Math.min(...readings.map((reading) => reading.at)), windows: {} };
  for (const id of WINDOW_IDS) {
    for (const reading of readings) {
      const window = reading.windows[id];
      const current = merged.windows[id];
      if (window && (!current || window.usedPct > current.usedPct)) merged.windows[id] = window;
    }
  }
  return merged;
}

const MINUTE = 60_000;
/** How far back the burn rate looks. */
export const RATE_SPAN_MS = 20 * MINUTE;

export interface Sample {
  at: number;
  usedPct: number;
}

/**
 * Adds a reading to the history of one window and drops what is too old or from an earlier window
 * (a different reset time means a new window, whose usage started again from about zero).
 */
export function addSample(history: Sample[], resetsAt: number, previousResetsAt: number | null, sample: Sample): Sample[] {
  const kept = previousResetsAt !== null && Math.abs(previousResetsAt - resetsAt) > MINUTE ? [] : history;
  return [...kept.filter((old) => old.at < sample.at && sample.at - old.at <= RATE_SPAN_MS), sample];
}

/**
 * Percent per minute, never negative: the larger of the average since the window began (which the
 * window length gives) and a least-squares slope over the last 20 minutes, when those span at least
 * five. Usage comes in whole percents, so a short slope alone can read zero while agents burn.
 */
export function burnRate(history: readonly Sample[], window: WindowReading, windowMs: number, now: number): number {
  const elapsed = now - (window.resetsAt - windowMs);
  const average = elapsed >= 5 * MINUTE ? Math.max(0, window.usedPct / (elapsed / MINUTE)) : 0;
  const recent = history.filter((sample) => now - sample.at <= RATE_SPAN_MS);
  if (recent.length < 2 || recent[recent.length - 1]!.at - recent[0]!.at < 5 * MINUTE) return average;
  const meanT = recent.reduce((sum, s) => sum + s.at, 0) / recent.length;
  const meanU = recent.reduce((sum, s) => sum + s.usedPct, 0) / recent.length;
  let num = 0;
  let den = 0;
  for (const s of recent) {
    num += (s.at - meanT) * (s.usedPct - meanU);
    den += (s.at - meanT) ** 2;
  }
  return Math.max(average, den > 0 ? (num / den) * MINUTE : 0);
}

export const WINDOW_MS: Record<WindowId, number> = { five_hour: 5 * 60 * MINUTE, weekly: 7 * 24 * 60 * MINUTE };
/** Time an agent takes to finish its step after the wrap-up message. */
export const WIND_DOWN_MS = 5 * MINUTE;
/** Older readings make the guard warn instead of acting. */
export const STALE_MS = 15 * MINUTE;
export const MIN_THRESHOLD = 50;
export const MAX_THRESHOLD = 98;

export type ThresholdSettings = { mode: "adaptive" } | { mode: "fixed"; pct: number };

export interface Decision {
  /** The usage at which the guard pauses this window. */
  thresholdPct: number;
  /** Percent per minute. */
  ratePctPerMin: number;
  /** Epoch ms when usage reaches 100% at this rate, or null when it does not grow. */
  runsOutAt: number | null;
  pause: boolean;
}

/**
 * Adaptive: keep in reserve what the running agents burn while the reading ages and while they wind
 * down, plus a margin that grows with their number; pause once less is left, unless the window
 * resets before it would run out. Fixed: pause at the given percent, unless the reset is closer
 * than the wind-down.
 */
export function decide(
  window: WindowReading,
  ratePctPerMin: number,
  readingAgeMs: number,
  runningAgents: number,
  settings: ThresholdSettings,
  now: number,
): Decision {
  const remaining = Math.max(0, 100 - window.usedPct);
  const runsOutAt = ratePctPerMin > 0 ? now + (remaining / ratePctPerMin) * MINUTE : null;
  const margin = Math.min(5, 1 + 0.5 * runningAgents);
  const reserve = ratePctPerMin * ((Math.max(0, readingAgeMs) + WIND_DOWN_MS) / MINUTE) + margin;
  const thresholdPct =
    settings.mode === "fixed"
      ? settings.pct
      : Math.round(Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, 100 - reserve)) * 10) / 10;
  const above = window.usedPct >= thresholdPct;
  const pause =
    runningAgents > 0 &&
    above &&
    window.resetsAt - now > WIND_DOWN_MS &&
    (settings.mode === "fixed" || runsOutAt === null || runsOutAt < window.resetsAt || window.usedPct >= MAX_THRESHOLD);
  return { thresholdPct, ratePctPerMin, runsOutAt, pause };
}
