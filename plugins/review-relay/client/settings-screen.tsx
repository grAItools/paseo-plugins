import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { installRpc, pinnedReleaseRpc, type Settings, settingsDefinition } from "../shared/contracts.ts";

export function SettingsScreen(_props: PluginSurfaceProps) {
  const settings = useSettings(settingsDefinition);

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
  const save = (patch: Partial<Settings>) => void settings.save({ ...values, ...patch }, revision);
  return (
    <>
      {settings.saveError ? <SettingsRow label="Not saved" error={String(settings.saveError)} /> : null}
      <SettingsSection title="grAItools Review Relay">
        <SettingsCard>
          <TextField
            label="Binary path"
            hint="An explicit path to the review-relay binary. Empty: look in paseo-vscode's extensions, the plugin's downloads, then on the daemon's PATH."
            placeholder="review-relay"
            value={values.binaryPath}
            disabled={settings.saving}
            onSave={(binaryPath) => save({ binaryPath })}
          />
        </SettingsCard>
      </SettingsSection>
      <DownloadSection />
    </>
  );
}

/** The consent-gated download of the pinned Review Relay release. Nothing runs on its own. */
function DownloadSection() {
  const callInstall = useRpc(installRpc);
  const readRelease = useRpc(pinnedReleaseRpc);
  const release = useQuery({ queryKey: ["review-relay", "pinned-release"], queryFn: () => readRelease({}) });
  const install = useMutation({ mutationFn: () => callInstall({}) });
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

