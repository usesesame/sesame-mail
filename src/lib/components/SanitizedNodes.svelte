<script lang="ts">
  import Self from './SanitizedNodes.svelte'
  import type { SanitizedNode } from '../types'
  import { cleanLink, linkHost } from '../linkClean'

  interface Props {
    nodes: SanitizedNode[]
    showImages?: boolean
  }

  const { nodes, showImages = false }: Props = $props()
</script>

{#each nodes as node, idx (idx)}
  {#if node.kind === 'text'}
    {node.text}
  {:else if node.kind === 'br'}
    <br />
  {:else if node.kind === 'hr'}
    <hr />
  {:else if node.kind === 'a'}
    {@const href = cleanLink(node.href)}
    <a {href} title={linkHost(href) || undefined} target="_blank" rel="noopener noreferrer">
      <Self nodes={node.children} {showImages} />
    </a>
  {:else if node.kind === 'img'}
    {#if showImages}
      <img src={node.src} alt={node.alt} referrerpolicy="no-referrer" loading="lazy" />
    {/if}
  {:else if node.kind === 'element'}
    {#if node.tag === 'p'}
      <p><Self nodes={node.children} {showImages} /></p>
    {:else if node.tag === 'div'}
      <div><Self nodes={node.children} {showImages} /></div>
    {:else if node.tag === 'span'}
      <span><Self nodes={node.children} {showImages} /></span>
    {:else if node.tag === 'strong'}
      <strong><Self nodes={node.children} {showImages} /></strong>
    {:else if node.tag === 'em'}
      <em><Self nodes={node.children} {showImages} /></em>
    {:else if node.tag === 'u'}
      <u><Self nodes={node.children} {showImages} /></u>
    {:else if node.tag === 's'}
      <s><Self nodes={node.children} {showImages} /></s>
    {:else if node.tag === 'code'}
      <code><Self nodes={node.children} {showImages} /></code>
    {:else if node.tag === 'pre'}
      <pre><Self nodes={node.children} {showImages} /></pre>
    {:else if node.tag === 'blockquote'}
      <blockquote><Self nodes={node.children} {showImages} /></blockquote>
    {:else if node.tag === 'ul'}
      <ul><Self nodes={node.children} {showImages} /></ul>
    {:else if node.tag === 'ol'}
      <ol><Self nodes={node.children} {showImages} /></ol>
    {:else if node.tag === 'li'}
      <li><Self nodes={node.children} {showImages} /></li>
    {:else if node.tag === 'h1'}
      <h1><Self nodes={node.children} {showImages} /></h1>
    {:else if node.tag === 'h2'}
      <h2><Self nodes={node.children} {showImages} /></h2>
    {:else if node.tag === 'h3'}
      <h3><Self nodes={node.children} {showImages} /></h3>
    {:else if node.tag === 'table'}
      <table><Self nodes={node.children} {showImages} /></table>
    {:else if node.tag === 'tbody'}
      <tbody><Self nodes={node.children} {showImages} /></tbody>
    {:else if node.tag === 'tr'}
      <tr><Self nodes={node.children} {showImages} /></tr>
    {:else if node.tag === 'th'}
      <th><Self nodes={node.children} {showImages} /></th>
    {:else if node.tag === 'td'}
      <td><Self nodes={node.children} {showImages} /></td>
    {/if}
  {/if}
{/each}
