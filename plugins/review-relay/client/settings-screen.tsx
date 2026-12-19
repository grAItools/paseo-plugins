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

const SOURCE_LABELS: Record<BinarySourceId, string> = {
  setting: "Binary path setting",
  extension: "Review Relay extension in paseo-vscode",
  download: "The plugin's downloads",
  path: "The daemon's PATH",
};

/** One place the lookup tries: what is there, in words. */
function describeLocation(location: BinaryLocation): string {
  switch (location.state) {
    case "found":
      return `Found review-relay ${location.version ?? ""} at ${location.path ?? location.where}.`;
    case "too-old":
      return `Found review-relay ${location.version ?? ""} at ${location.path ?? location.where}, older than the plugin supports.`;
    case "failed":
      return `${location.path ?? location.where} is there but does not run: ${location.detail ?? "unknown error"}.`;
    case "unset":
      return "Not set.";
    case "missing":
      switch (location.source) {
        case "path":
          return `Not found: ${location.detail ?? "not on PATH"}.`;
        case "download":
          return `Nothing downloaded yet in ${location.where}.`;
        case "extension":
          return location.detail ? `Not found: ${location.detail} (${location.where}).` : `Nothing at ${location.where}.`;
        case "setting":
          return `Nothing at ${location.where}.`;
      }
  }
}

/** The answer to "do I need to download?": the binary the lookup uses, or why there is none. */
function LookupSummary({ report }: { report: BinaryLocations }) {
  const used = report.locations.find((location) => location.source === report.used);
  if (used) {
    const later =
      used.source === "path"
        ? " A download would be used instead, since the plugin's downloads come before PATH."
        : " No download is needed.";
    return (
      <SettingsRow
        label={`Uses review-relay ${used.version ?? ""}`.trim()}
        hint={`${used.path ?? used.where}, found in place ${report.locations.indexOf(used) + 1} below.${later}`}
      />
    );
  }
  if (report.error) {
    const old = report.locations.find((location) => location.state === "too-old");
    const fix =
      old?.source === "path" ? " Downloading below fixes this, since the plugin's downloads come before PATH." : "";
    return <SettingsRow label="The first binary found is too old" error={`${report.error}${fix}`} />;
  }
  return (
    <SettingsRow
      label="No review-relay found"
      hint="None of the places below has a binary that runs. Download it below, or set the binary path."
    />
  );
}

/**
 * Where the lookup looks, in its order, and what it finds in each place, so the user can tell
 * whether a download is needed. The daemon runs the lookup; the paths are on its machine.
 */
function LookupSection() {
  const readLocations = useRpc(binaryLocationsRpc);
  const report = useQuery({ queryKey: LOCATIONS_KEY, queryFn: () => readLocations({}) });
  return (
    <SettingsSection title="Binary lookup">
      <SettingsCard>
        {report.isPending ? <SettingsRow label="Checking the daemon machine..." /> : null}
        {report.isError ? <SettingsRow label="Lookup failed" error={String(report.error)} /> : null}
        {report.data ? <LookupSummary report={report.data} /> : null}
        {report.data?.locations.map((location, index) => (
          <SettingsRow
            key={location.source}
            label={`${index + 1}. ${SOURCE_LABELS[location.source]}${location.source === report.data.used ? " (in use)" : ""}`}
            hint={location.state === "too-old" || location.state === "failed" ? undefined : describeLocation(location)}
            error={location.state === "too-old" || location.state === "failed" ? describeLocation(location) : undefined}
          />
        ))}
        <SettingsAction
          label="Check again"
          hint="The plugin uses the first place that has a binary that runs. The paths are on the daemon's machine."
          actionLabel={report.isFetching ? "Checking..." : "Check again"}
          disabled={report.isFetching}
          onPress={() => void report.refetch()}
        />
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

