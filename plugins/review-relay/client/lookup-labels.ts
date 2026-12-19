// The settings screen's Binary lookup text. Kept apart from settings-screen.tsx so a unit test can load it.
import type { BinaryLocation, BinaryLocations, BinarySourceId } from "../shared/contracts.ts";

/** The answer row: a label, and a hint or, when the lookup fails, an error. */
export interface LookupSummary {
  label: string;
  hint?: string;
  error?: string;
}

/** Each place the lookup tries, as a sentence names it. */
const SOURCE_NAMES: Record<BinarySourceId, string> = {
  setting: "the binary path setting",
  extension: "the Review Relay extension in paseo-vscode",
  download: "the plugin's downloads",
  path: "the daemon's PATH",
};

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** One place the lookup tries, in a few words: what is there. */
export function describeLocation(location: BinaryLocation): string {
  const at = location.path ?? location.where;
  switch (location.state) {
    case "found":
      return `${location.version ?? "a binary"} at ${at}`;
    case "too-old":
      return `${location.version ?? "a binary"} at ${at}, too old`;
    case "failed":
      return `${at} does not run (${location.detail ?? "unknown error"})`;
    case "unset":
      return "not set";
    case "missing":
      switch (location.source) {
        case "path":
          return location.detail ?? "not on PATH";
        case "download":
          return `nothing downloaded (${location.where})`;
        case "extension":
          return location.detail ? `${location.detail} (${location.where})` : `nothing at ${location.where}`;
        case "setting":
          return `nothing at ${location.where}`;
      }
  }
}

/** One line per place, in lookup order, the one in use marked. */
export function locationLines(report: BinaryLocations): string {
  return report.locations
    .map((location, index) => {
      const inUse = location.source === report.used ? " (in use)" : "";
      return `${index + 1}. ${capitalized(SOURCE_NAMES[location.source])}: ${describeLocation(location)}${inUse}`;
    })
    .join("\n");
}

/** The answer to "do I need to download?": the binary the lookup uses, or why there is none. */
export function lookupSummary(report: BinaryLocations): LookupSummary {
  const used = report.locations.find((location) => location.source === report.used);
  if (used) {
    const advice =
      used.source === "path"
        ? "A download would be used instead, since the plugin's downloads come before PATH."
        : "No download is needed.";
    return {
      label: `Uses review-relay ${used.version ?? ""}`.trim(),
      hint: `${used.path ?? used.where}, from ${SOURCE_NAMES[used.source]}. ${advice}`,
    };
  }
  if (report.error) {
    const old = report.locations.find((location) => location.state === "too-old");
    const fix = old?.source === "path" ? " Downloading fixes this, since the plugin's downloads come before PATH." : "";
    return { label: "The first binary found is too old", error: `${report.error}${fix}` };
  }
  return {
    label: "No review-relay found",
    hint: "None of the places the plugin looks has a binary that runs. Download it below, or set the binary path.",
  };
}

/** Whether a place holds a binary that is too old or does not run: then the list opens by itself. */
export function hasProblem(report: BinaryLocations): boolean {
  return report.locations.some((location) => location.state === "too-old" || location.state === "failed");
}
