<script lang="ts">
  import type { AccountLinks } from '../accountLinks'

  interface Props {
    planTier: string
    links: AccountLinks | null
    billingOn: boolean
  }

  const { planTier, links, billingOn }: Props = $props()

  function planLabel(tier: string): string {
    const clean = tier.trim()
    if (!clean) return ''
    return clean.charAt(0).toUpperCase() + clean.slice(1).replace(/[_-]+/g, ' ')
  }
</script>

<h2 class="settings-title">Account</h2>
{#if planTier}
  <div class="surface-list">
    <div class="list-row">
      <div class="row-title">Plan</div>
      <span class="row-value">{planLabel(planTier)}</span>
    </div>
  </div>
{/if}
{#if links}
  <h3 class="section-label">On your Sesame account</h3>
  <div class="surface-list link-list">
    {#each [[links.security, 'Password and passkeys'], [links.sessions, 'Signed-in devices'], ...(billingOn ? [[links.plan, 'Plan and billing']] : []), [links.notifications, 'Email notifications']] as [href, label] (label)}
      <a class="list-row" {href} target="_blank" rel="noopener noreferrer">
        <span class="row-title">{label}</span>
        <svg class="external-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M7 17 17 7" />
          <path d="M8 7h9v9" />
        </svg>
      </a>
    {/each}
  </div>
{/if}
