<script lang="ts">
  import { UNDO_SEND_CHOICES, type MailPreferences } from '../preferences'
  import ChoiceRow from './ChoiceRow.svelte'

  interface Props {
    preferences: MailPreferences
    hasSignature: boolean
    onchange: (patch: Partial<MailPreferences>) => void
    onEditSignature: () => void
  }

  const { preferences, hasSignature, onchange, onEditSignature }: Props = $props()

  const undoChoices = UNDO_SEND_CHOICES.map((seconds) => [seconds, seconds === 0 ? 'Off' : `${seconds}s`] as const)
</script>

<h2 class="settings-title">Compose</h2>
<div class="surface-list">
  <ChoiceRow
    id="pref-compose"
    title="New messages open"
    note="Replies always open under the message."
    choices={[['docked', 'Docked'], ['expanded', 'Full size']]}
    value={preferences.composeMode}
    onchange={(composeMode) => onchange({ composeMode })}
  />
  <ChoiceRow
    id="pref-undo"
    title="Undo send"
    note="How long you can take a message back."
    choices={undoChoices}
    value={preferences.undoSendSeconds}
    onchange={(undoSendSeconds) => onchange({ undoSendSeconds })}
  />
  <div class="list-row">
    <div>
      <div class="row-title">Name and signature</div>
      <p class="row-note">{hasSignature ? 'Added to new messages.' : 'No signature yet.'}</p>
    </div>
    <button type="button" class="secondary-button" onclick={onEditSignature}>Edit</button>
  </div>
</div>
