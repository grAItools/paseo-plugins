import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { settingsDefinition } from "../shared/settings.ts";

export function SettingsScreen(_props: PluginSurfaceProps) {
  const settings = useSettings(settingsDefinition);
  const [draft, setDraft] = useState<string | null>(null);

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
  const save = (change: Partial<typeof values>) => settings.save({ ...values, ...change }, revision);
  const threshold = Number(draft ?? values.thresholdTokens);
  const valid = Number.isInteger(threshold) && threshold >= 50_000;

  return (
    <>
      {settings.saveError ? <SettingsRow label="Not saved" error={String(settings.saveError)} /> : null}
      <SettingsSection title="Idle compaction">
        <SettingsCard>
          <SettingsSwitch
            label="Compact idle agents"
            hint="Sends /compact 50 to 57 minutes after the last request, before the 1 h prompt cache expires."
            value={values.compactEnabled}
            disabled={settings.saving}
            onValueChange={(compactEnabled) => void save({ compactEnabled })}
          />
          <SettingsSwitch
            label="Dry run"
            hint="Only write to the plugin log what would be compacted."
            value={values.dryRun}
            disabled={settings.saving}
            onValueChange={(dryRun) => void save({ dryRun })}
          />
          <SettingsInput
            label="Minimum context (tokens)"
            initialValue={String(values.thresholdTokens)}
            error={valid ? undefined : "A whole number of at least 50000"}
            onChangeText={setDraft}
          />
          <SettingsAction
            label="Save minimum context"
            actionLabel="Save"
            disabled={!valid || settings.saving || threshold === values.thresholdTokens}
            onPress={() => void save({ thresholdTokens: threshold }).then((saved) => saved && setDraft(null))}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Entrypoint label">
        <SettingsCard>
          <SettingsSwitch
            label="Label sessions as Paseo"
            hint="Starts Claude Code with CLAUDE_CODE_ENTRYPOINT=Paseo. Changing this reopens each session before its next prompt."
            value={values.labelEnabled}
            disabled={settings.saving}
            onValueChange={(labelEnabled) => void save({ labelEnabled })}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
