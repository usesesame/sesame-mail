<script lang="ts">
  import { onMount, untrack } from 'svelte'
  import { fillEditor, insertIntoEditor, plainTextToHtml, serializeEditorContent } from '../composeHtml'
  import { sanitizeEmailHtml, sanitizeLinkHref } from '../sanitize'

  const {
    html,
    plain,
    plainText,
    label,
    showToolbar,
    onChange,
    onFiles,
    onSubmitShortcut,
  }: {
    html: string
    plain: boolean
    plainText: string
    label: string
    showToolbar: boolean
    onChange: (next: { html?: string; plainText?: string }) => void
    onFiles: (files: File[]) => void
    onSubmitShortcut: () => void
  } = $props()

  let editorEl = $state<HTMLDivElement | null>(null)
  let linkOpen = $state(false)
  let linkValue = $state('')
  let pressed = $state({ bold: false, italic: false, insertUnorderedList: false, insertOrderedList: false })
  let savedRange: Range | null = null
  let draggingInside = false

  const TOOLS = [
    { command: 'bold', label: 'Bold', icon: 'M7 5h6a3.5 3.5 0 0 1 0 7H7zM7 12h7a3.5 3.5 0 0 1 0 7H7z' },
    { command: 'italic', label: 'Italic', icon: 'M14 5h-4M14 19h-4M14 5l-4 14' },
    { command: 'insertUnorderedList', label: 'Bulleted list', icon: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01' },
    { command: 'insertOrderedList', label: 'Numbered list', icon: 'M10 6h10M10 12h10M10 18h10M4 5h1v4M4 9h2M4 14.5a1 1 0 0 1 2 .5l-2 3h2' },
  ] as const

  onMount(() => {
    if (editorEl) fillEditor(editorEl, untrack(() => html))
    function onSelection(): void {
      if (!editorEl || !document.activeElement || !editorEl.contains(document.activeElement)) return
      refreshPressed()
    }
    document.addEventListener('selectionchange', onSelection)
    return () => document.removeEventListener('selectionchange', onSelection)
  })

  function refreshPressed(): void {
    const state = (command: string): boolean => {
      try {
        return typeof document.queryCommandState === 'function' && document.queryCommandState(command)
      } catch {
        return false
      }
    }
    pressed = {
      bold: state('bold'),
      italic: state('italic'),
      insertUnorderedList: state('insertUnorderedList'),
      insertOrderedList: state('insertOrderedList'),
    }
  }

  function emit(): void {
    if (editorEl) onChange({ html: serializeEditorContent(editorEl).html })
  }

  function run(command: string, value?: string): void {
    editorEl?.focus()
    if (savedRange) {
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(savedRange)
      savedRange = null
    }
    if (typeof document.execCommand === 'function') document.execCommand(command, false, value)
    refreshPressed()
    emit()
  }

  function openLink(): void {
    const selection = window.getSelection()
    savedRange = selection && selection.rangeCount > 0 && editorEl?.contains(selection.anchorNode) ? selection.getRangeAt(0).cloneRange() : null
    linkValue = ''
    linkOpen = true
  }

  function closeLink(): void {
    linkOpen = false
    editorEl?.focus()
  }

  function linkKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    closeLink()
  }

  function applyLink(event: SubmitEvent): void {
    event.preventDefault()
    const raw = linkValue.trim()
    if (!raw) return
    const candidate = /^(https:\/\/|mailto:)/i.test(raw) ? raw : raw.includes('@') && !raw.includes('/') ? `mailto:${raw}` : `https://${raw.replace(/^http:\/\//i, '')}`
    const href = sanitizeLinkHref(candidate)
    linkOpen = false
    if (!href || !editorEl) return
    if (savedRange && savedRange.toString()) {
      run('createLink', href)
      return
    }
    const range = savedRange
    savedRange = null
    editorEl.focus()
    insertIntoEditor(editorEl, [{ kind: 'a', href, children: [{ kind: 'text', text: raw }] }], range)
    emit()
  }

  function onPaste(event: ClipboardEvent): void {
    const data = event.clipboardData
    if (!data) return
    const files = Array.from(data.files ?? [])
    if (files.length > 0) {
      event.preventDefault()
      onFiles(files)
      return
    }
    const pastedHtml = data.getData('text/html')
    if (pastedHtml) {
      event.preventDefault()
      const selection = window.getSelection()
      const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
      if (editorEl) insertIntoEditor(editorEl, sanitizeEmailHtml(pastedHtml).nodes, range)
      emit()
    }
  }

  function dropRange(event: DragEvent): Range | null {
    const doc = editorEl?.ownerDocument
    if (!doc) return null
    if (typeof doc.caretPositionFromPoint === 'function') {
      const position = doc.caretPositionFromPoint(event.clientX, event.clientY)
      if (!position) return null
      try {
        const range = doc.createRange()
        range.setStart(position.offsetNode, position.offset)
        range.collapse(true)
        return range
      } catch {
        return null
      }
    }
    if (typeof doc.caretRangeFromPoint === 'function') return doc.caretRangeFromPoint(event.clientX, event.clientY)
    return null
  }

  function onDrop(event: DragEvent): void {
    const data = event.dataTransfer
    const internal = draggingInside
    draggingInside = false
    if (!data || (data.files?.length ?? 0) > 0) return
    if (internal) return
    event.preventDefault()
    const droppedHtml = data.getData('text/html')
    const source = droppedHtml || plainTextToHtml(data.getData('text/plain'))
    if (!source || !editorEl) return
    insertIntoEditor(editorEl, sanitizeEmailHtml(source).nodes, dropRange(event))
    emit()
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
      event.preventDefault()
      onSubmitShortcut()
    }
  }

  const nativeFocusGroup = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype

  function toolbarButtons(toolbar: HTMLElement): HTMLButtonElement[] {
    return Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button'))
  }

  function toolbarFocusin(event: FocusEvent): void {
    if (nativeFocusGroup) return
    const buttons = toolbarButtons(event.currentTarget as HTMLElement)
    const focused = buttons.indexOf(event.target as HTMLButtonElement)
    if (focused < 0) return
    buttons.forEach((button, i) => (button.tabIndex = i === focused ? 0 : -1))
  }

  function toolbarKeydown(event: KeyboardEvent): void {
    if (nativeFocusGroup || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const toolbar = event.currentTarget as HTMLElement
    const buttons = toolbarButtons(toolbar)
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (index < 0) return
    event.preventDefault()
    const forward = getComputedStyle(toolbar).direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight'
    const next =
      event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === forward ? 1 : -1) + buttons.length) % buttons.length
    buttons.forEach((button, i) => (button.tabIndex = i === next ? 0 : -1))
    buttons[next]?.focus()
  }
</script>

{#if plain}
  <textarea
    class="editor plain-editor"
    aria-label={label}
    value={plainText}
    oninput={(event) => onChange({ plainText: event.currentTarget.value })}
    onkeydown={onKeydown}
  ></textarea>
{:else}
  <div
    bind:this={editorEl}
    class="editor rich-editor"
    contenteditable="true"
    role="textbox"
    aria-multiline="true"
    aria-label={label}
    tabindex="0"
    oninput={emit}
    onpaste={onPaste}
    ondrop={onDrop}
    ondragstart={() => (draggingInside = true)}
    ondragend={() => (draggingInside = false)}
    onkeydown={onKeydown}
  ></div>
  {#if showToolbar}
    <div
      class="format-toolbar"
      role="toolbar"
      aria-label="Text formatting"
      tabindex="-1"
      {...{ focusgroup: 'toolbar wrap' }}
      onkeydown={toolbarKeydown}
      onfocusin={toolbarFocusin}
    >
      {#each TOOLS as tool, index (tool.command)}
        <button
          type="button"
          class="icon-button"
          tabindex={nativeFocusGroup ? undefined : index === 0 ? 0 : -1}
          aria-label={tool.label}
          title={tool.label}
          aria-pressed={pressed[tool.command]}
          onmousedown={(event) => event.preventDefault()}
          onclick={() => run(tool.command)}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={tool.icon} /></svg>
        </button>
      {/each}
      <button
        type="button"
        class="icon-button"
        tabindex={nativeFocusGroup ? undefined : -1}
        aria-label="Link"
        title="Link"
        aria-expanded={linkOpen}
        onmousedown={(event) => event.preventDefault()}
        onclick={openLink}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg>
      </button>
    </div>
    {#if linkOpen}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <form class="link-form" onsubmit={applyLink} onkeydown={linkKeydown}>
        <!-- svelte-ignore a11y_autofocus -->
        <input type="text" bind:value={linkValue} placeholder="Link address" aria-label="Link address" autofocus />
        <button type="submit" class="secondary-button">Add link</button>
        <button type="button" class="text-button" onclick={closeLink}>Cancel</button>
      </form>
    {/if}
  {/if}
{/if}
