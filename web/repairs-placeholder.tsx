import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Pending, Placeholder, PlaceholderButton } from "./loading.tsx";
import { SettingsRow } from "./ui.tsx";

// Fix settings load separately. These hold their exact place meanwhile.
export function AutomaticFixesPlaceholder({ readOnly }: { readOnly: boolean }) {
  return (
    <SettingsRow
      className="agent-fix-summary"
      label="Automatic fixes"
      onClick={readOnly ? undefined : () => {}}
      disabled
      value={
        <Pending inline label="Loading automatic fixes">
          <Placeholder width={88} />
        </Pending>
      }
    />
  );
}

export function FixPanelPlaceholder() {
  return (
    <LayerCard className="panel repair-panel finding-fix-panel">
      <h3>Fix this bug</h3>
      <FixPlaceholder />
    </LayerCard>
  );
}

export function FixPlaceholder() {
  return (
    <Pending label="Loading fix" className="fix-placeholder">
      <Placeholder width="60%" />
      <PlaceholderButton width={64} />
    </Pending>
  );
}
