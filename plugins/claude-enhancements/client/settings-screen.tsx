import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { settingsDefinition } from "../shared/settings.ts";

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
  return (
    <>
      {settings.saveError ? <SettingsRow label="Not saved" error={String(settings.saveError)} /> : null}
      <SettingsSection title="Entrypoint label">
        <SettingsCard>
          <SettingsSwitch
            label="Label sessions as Paseo"
            hint="Starts Claude Code with CLAUDE_CODE_ENTRYPOINT=Paseo. Changing this reopens each session before its next prompt."
            value={values.labelEnabled}
            disabled={settings.saving}
            onValueChange={(labelEnabled) => void settings.save({ ...values, labelEnabled }, revision)}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
