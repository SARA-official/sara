function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function escapeAttribute(value: string): string {
  return escapeHtml(value).replace(/'/g, '&#39;')
}

function normalizeLines(markdown: string): string {
  return markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

export function markdownToTelegramHtml(markdown: string): string {
  const normalized = normalizeLines(markdown || '')
  const codeBlocks: string[] = []

  const withCodeTokens = normalized.replace(
    /```([a-zA-Z0-9_-]+)?\n?([\s\S]*?)```/g,
    (_match, _lang: string | undefined, code: string) => {
      const idx = codeBlocks.length
      codeBlocks.push(`<pre>${escapeHtml(code.trimEnd())}</pre>`)
      return `@@CODE_BLOCK_${idx}@@`
    }
  )

  const lines = withCodeTokens.split('\n')
  const converted = lines.map((line) => {
    const trimmed = line.trim()
    if (!trimmed) return ''

    const heading = trimmed.match(/^#{1,6}\s+(.+)$/)
    if (heading) {
      return `<b>${escapeHtml(heading[1].trim())}</b>`
    }

    const bullet = trimmed.match(/^[-*+]\s+(.+)$/)
    if (bullet) {
      return `• ${escapeHtml(bullet[1].trim())}`
    }

    const numbered = trimmed.match(/^\d+[.)]\s+(.+)$/)
    if (numbered) {
      return `• ${escapeHtml(numbered[1].trim())}`
    }

    const quote = trimmed.match(/^>\s+(.+)$/)
    if (quote) {
      return `▍ ${escapeHtml(quote[1].trim())}`
    }

    return escapeHtml(line)
  })

  let html = converted.join('\n')

  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, text: string, url: string) => {
    return `<a href="${escapeAttribute(url)}">${text}</a>`
  })

  html = html.replace(/`([^`\n]+)`/g, (_m, code: string) => `<code>${code}</code>`)
  html = html.replace(/\*\*([^*]+)\*\*/g, (_m, text: string) => `<b>${text}</b>`)
  html = html.replace(/__([^_]+)__/g, (_m, text: string) => `<b>${text}</b>`)
  html = html.replace(/~~([^~]+)~~/g, (_m, text: string) => `<s>${text}</s>`)
  html = html.replace(/(^|[\s(])\*([^*\n]+)\*([)\s.,!?]|$)/g, '$1<i>$2</i>$3')
  html = html.replace(/(^|[\s(])_([^_\n]+)_([)\s.,!?]|$)/g, '$1<i>$2</i>$3')

  html = html.replace(/@@CODE_BLOCK_(\d+)@@/g, (_m, rawIndex: string) => {
    const index = Number.parseInt(rawIndex, 10)
    return codeBlocks[index] || ''
  })

  return html.trim()
}
