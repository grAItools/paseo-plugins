import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  type BinaryLocation,
  type BinaryLocations,
  binaryLocationsRpc,
  type BinarySourceId,
  installRpc,
  pinnedReleaseRpc,
  type Settings,
  settingsDefinition,
} from "../shared/contracts.ts";

/** The query the lookup section reads; saving the path and a download refetch it. */
const LOCATIONS_KEY = ["review-relay", "binary-locations"] as const;

export function SettingsScreen(_props: PluginSurfaceProps) {
  const settings = useSettings(settingsDefinition);
  const queryClient = useQueryClient();

  if (settings.status === "loading") return <SettingsRow label="Loading" />;
  if (settings.status !== "ready") {
    return (
      <SettingsCard>
        <SettingsAction
          label="Settings cannot be read"
          error={String(settings.error)}
          actionLabel={settings.status === "invalid" ? "Reset" : "Try again"}
          onPress={() => void (settings.status === "invalid" ? settings.reset() : settings.reload())}
        />
      </SettingsCard>
    );
  }

  const { values, revision } = settings;
  const save = (patch: Partial<Settings>) =>
    void settings
      .save({ ...values, ...patch }, revision)
      .then((saved) => (saved ? queryClient.invalidateQueries({ queryKey: LOCATIONS_KEY }) : undefined));
  return (
    <>
      {settings.saveError ? <SettingsRow label="Not saved" error={String(settings.saveError)} /> : null}
      <SettingsSection title="grAItools Review Relay">
        <SettingsCard>
          <TextField
            label="Binary path"
            hint="An explicit path to the review-relay binary. Empty: the plugin looks in the places listed under Binary lookup."
            placeholder="review-relay"
            value={values.binaryPath}
            disabled={settings.saving}
            onSave={(binaryPath) => save({ binaryPath })}
          />
        </SettingsCard>
      </SettingsSection>
      <LookupSection />
      <DownloadSection />
    </>
  );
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
function describeLocation(location: BinaryLocation): string {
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
function locationLines(report: BinaryLocations): string {
  return report.locations
    .map((location, index) => {
      const inUse = location.source === report.used ? " (in use)" : "";
      return `${index + 1}. ${capitalized(SOURCE_NAMES[location.source])}: ${describeLocation(location)}${inUse}`;
    })
    .join("\n");
}

/** The answer to "do I need to download?": the binary the lookup uses, or why there is none. */
function summary(report: BinaryLocations): { label: string; hint?: string; error?: string } {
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

/**
 * The binary the lookup uses, and on request where it looks and what each place holds, so the user
 * can tell whether a download is needed. The daemon runs the lookup; the paths are on its machine.
 * The list opens by itself when a place holds a binary that is too old or does not run.
 */
function LookupSection() {
  const readLocations = useRpc(binaryLocationsRpc);
  const report = useQuery({ queryKey: LOCATIONS_KEY, queryFn: () => readLocations({}) });
  const [shown, setShown] = useState<boolean | null>(null);
  const problem = report.data?.locations.some((l) => l.state === "too-old" || l.state === "failed") ?? false;
  const open = shown ?? problem;
  const answer = report.data ? summary(report.data) : null;
  return (
    <SettingsSection title="Binary lookup">
      <SettingsCard>
        {report.isError ? <SettingsRow label="Lookup failed" error={String(report.error)} /> : null}
        <SettingsAction
          label={answer?.label ?? "Checking the daemon machine..."}
          hint={answer?.hint}
          error={answer?.error}
          actionLabel={report.isFetching ? "Checking..." : "Check again"}
          disabled={report.isFetching}
          onPress={() => void report.refetch()}
        />
        {report.data ? (
          <SettingsAction
            label="Where the plugin looks"
            hint={
              open
                ? locationLines(report.data)
                : "The binary path setting, the paseo-vscode extension, the plugin's downloads, then PATH, on the daemon's machine. The first binary that runs is used."
            }
            actionLabel={open ? "Hide" : "Show"}
            onPress={() => setShown(!open)}
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

/** The consent-gated download of the pinned Review Relay release. Nothing runs on its own. */
function DownloadSection() {
  const callInstall = useRpc(installRpc);
  const readRelease = useRpc(pinnedReleaseRpc);
  const queryClient = useQueryClient();
  const release = useQuery({ queryKey: ["review-relay", "pinned-release"], queryFn: () => readRelease({}) });
  const install = useMutation({
    mutationFn: () => callInstall({}),
    onSettled: () => queryClient.invalidateQueries({ queryKey: LOCATIONS_KEY }),
  });
  const result = install.data;
  const version = release.data?.version ?? "";
  const source = release.data?.source ?? "github.com/statiolake/review-relay";
  const label = install.isPending
    ? "Downloading..."
    : version.length > 0
      ? `Download Review Relay ${version} from ${source}`
      : `Download Review Relay from ${source}`;
  return (
    <SettingsSection title="Download">
      <SettingsCard>
        <SettingsAction
          label="Download Review Relay"
          hint={`Downloads the pinned Review Relay release from ${source}, checks it against the SHA-256 hash pinned in the plugin's source, and installs it under the plugin's data folder. Nothing downloads until you press this button.`}
          actionLabel={label}
          disabled={install.isPending}
          onPress={() => install.mutate()}
        />
        {install.isError ? <SettingsRow label="Download failed" error={String(install.error)} /> : null}
        {result && result.ok ? (
          <SettingsRow label={`Installed ${result.version ?? ""}`} hint={result.path} />
        ) : null}
        {result && !result.ok && result.error ? (
          <SettingsRow label="Download failed" error={result.error} />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

/** A text field with an explicit Save, like the reference plugin's restart message. */
function TextField({
  label,
  hint,
  placeholder,
  value,
  disabled,
  onSave,
}: {
  label: string;
  hint?: string;
  placeholder?: string;
  value: string;
  disabled?: boolean;
  onSave(text: string): void;
}) {
  const [draft, setDraft] = useState(value);
  const changed = draft !== value;
  return (
    <>
      <SettingsInput
        label={label}
        hint={hint}
        placeholder={placeholder}
        initialValue={value}
        onChangeText={setDraft}
        disabled={disabled}
      />
      {changed ? <SettingsAction label="Path changed" actionLabel="Save" onPress={() => onSave(draft.trim())} /> : null}
    </>
  );
}

