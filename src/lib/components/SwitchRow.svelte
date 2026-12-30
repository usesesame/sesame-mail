<script lang="ts">
  interface Props {
    id: string
    title: string
    note: string
    on: boolean
    ontoggle: () => void
  }

  const { id, title, note, on, ontoggle }: Props = $props()
</script>

<div class="list-row">
  <div>
    <div class="row-title" {id}>{title}</div>
    <p class="row-note">{note}</p>
  </div>
  <button type="button" class="switch" class:on role="switch" aria-checked={on} aria-labelledby={id} onclick={ontoggle}></button>
</div>
