<script lang="ts" generics="T extends string | number">
  import { slidingSelection } from '../slidingSelection'

  interface Props {
    id: string
    title: string
    note: string
    choices: ReadonlyArray<readonly [T, string]>
    value: T
    onchange: (value: T) => void
  }

  const { id, title, note, choices, value, onchange }: Props = $props()
</script>

<div class="list-row">
  <div>
    <div class="row-title" {id}>{title}</div>
    <p class="row-note">{note}</p>
  </div>
  <div class="segmented" use:slidingSelection={'.selected'} role="radiogroup" aria-labelledby={id}>
    {#each choices as [choice, label] (choice)}
      <label class:selected={value === choice}>
        <input type="radio" name={id} value={choice} checked={value === choice} onchange={() => onchange(choice)} />
        <span>{label}</span>
      </label>
    {/each}
  </div>
</div>
