export type MarkdownSelection = { start: number; end: number }

export function resolveMarkdownSelection({
  mode,
  markdown,
  textSelection,
  visualRoot,
}: {
  mode: 'text' | 'visual'
  markdown: string
  textSelection?: MarkdownSelection | null
  visualRoot?: HTMLElement | null
}): MarkdownSelection {
  if (mode === 'text' && textSelection) return textSelection

  if (mode === 'visual' && visualRoot) {
    const selection = window.getSelection()
    if (selection && selection.rangeCount > 0) {
      const selectedText = selection.toString().trim()
      if (selectedText.length > 0) {
        const start = markdown.indexOf(selectedText)
        if (start >= 0) return { start, end: start + selectedText.length }
      }

      const anchor =
        selection.anchorNode instanceof Element
          ? selection.anchorNode
          : (selection.anchorNode?.parentElement ?? undefined)
      if (anchor) {
        const block = anchor.closest('li, p, h1, h2, h3, h4, blockquote, pre, div')
        const blockText = block?.textContent?.trim()
        if (blockText) {
          const blockStart = markdown.indexOf(blockText)
          if (blockStart >= 0) return { start: blockStart, end: blockStart + blockText.length }
        }
      }
    }

    const atEnd = markdown.length
    return { start: atEnd, end: atEnd }
  }

  return { start: 0, end: 0 }
}

export function transformSelectedMarkdownLines(
  current: string,
  selection: MarkdownSelection,
  transform: (line: string) => string
): string {
  const lineStart = current.lastIndexOf('\n', Math.max(0, selection.start - 1)) + 1
  const lineEndRaw = current.indexOf('\n', selection.end)
  const lineEnd = lineEndRaw === -1 ? current.length : lineEndRaw
  const segment = current.slice(lineStart, lineEnd)
  const transformed = segment
    .split('\n')
    .map((line) => transform(line))
    .join('\n')
  return `${current.slice(0, lineStart)}${transformed}${current.slice(lineEnd)}`
}
