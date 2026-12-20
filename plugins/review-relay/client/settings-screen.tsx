import { openExternalUrl, type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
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
  binaryLocationsRpc,
  installRpc,
  pinnedReleaseRpc,
  type Settings,
  settingsDefinition,
} from "../shared/contracts.ts";
import { hasProblem, locationLines, lookupSummary } from "./lookup-labels.ts";

/** The README section that expands the settings' short guide. */
const GUIDE_URL = "https://github.com/grAItools/paseo-plugins/blob/main/plugins/review-relay/README.md#where-you-review";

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
      <GuideSection />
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

/** Where reviews are written and answered, so the basics need no trip to the docs. */
function GuideSection() {
  return (
    <SettingsSection title="How to review">
      <SettingsCard>
        <SettingsRow
          label="Agent chat"
          hint="/review-relay connects an agent to the review of its working directory. /review-relay review holds comments until /review-relay submit sends them, and /review-relay off disconnects. A pill above the composer shows the state."
        />
        <SettingsRow
          label="Review pane"
          hint="Review in the workspace's + or Ctrl+T tab menu, or /review-relay view, opens the viewer beside the agent with the branch's changes and their threads. /review-relay view files shows every file."
        />
        <SettingsRow
          label="VS Code"
          hint="In the VS Code tab of the paseo-vscode plugin, the Review Relay extension shows the threads in the editor. Install its VSIX, in the binary's version, from Review Relay's GitHub releases with Install from VSIX… in the Extensions view. Open VSX has only 0.4.3, which keeps a review of its own."
        />
        <SettingsAction
          label="All three join the same review of the workspace's git root"
          hint="The full guide is in the plugin's README on GitHub."
          actionLabel="Open guide"
          onPress={() => void openExternalUrl(GUIDE_URL)}
        />
      </SettingsCard>
    </SettingsSection>
  );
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
  const open = shown ?? (report.data ? hasProblem(report.data) : false);
  const answer = report.data
    ? lookupSummary(report.data)
    : { label: report.isError ? "The binary in use is unknown" : "Checking the daemon machine..." };
  return (
    <SettingsSection title="Binary lookup">
      <SettingsCard>
        {report.isError ? <SettingsRow label="Lookup failed" error={String(report.error)} /> : null}
        <SettingsAction
          label={answer.label}
          hint={answer.hint}
          error={answer.error}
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

