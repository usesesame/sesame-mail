<script lang="ts">
  import type { MailPreferences } from '../preferences'
  import ChoiceRow from './ChoiceRow.svelte'
  import SwitchRow from './SwitchRow.svelte'

  interface Props {
    preferences: MailPreferences
    alertsOn: boolean
    alertNote: string
    onchange: (patch: Partial<MailPreferences>) => void
    onToggleAlerts: () => void
  }

  const { preferences, alertsOn, alertNote, onchange, onToggleAlerts }: Props = $props()
</script>

<h2 class="settings-title">General</h2>
<div class="surface-list">
  <ChoiceRow
    id="pref-theme"
    title="Theme"
    note="System follows your device."
    choices={[['system', 'System'], ['light', 'Light'], ['dark', 'Dark']]}
    value={preferences.theme}
    onchange={(theme) => onchange({ theme })}
  />
  <ChoiceRow
    id="pref-images"
    title="Remote images"
    note="Loading them tells the sender your IP address."
    choices={[['ask', 'Ask'], ['never', 'Never load']]}
    value={preferences.remoteImages}
    onchange={(remoteImages) => onchange({ remoteImages })}
  />
  <SwitchRow
    id="pref-cards"
    title="Summary cards"
    note="Tracking codes, totals and dates appear above the message."
    on={preferences.smartCards}
    ontoggle={() => onchange({ smartCards: !preferences.smartCards })}
  />
  <SwitchRow
    id="pref-alerts"
    title="New mail alerts"
    note={alertNote || 'Shows the sender and subject while Mail is open in a tab.'}
    on={alertsOn}
    ontoggle={onToggleAlerts}
  />
</div>
