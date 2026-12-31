/**
 * The one short name a model is shown under: the composer's model chip and the chat menu.
 */

const VENDOR_NAMES: Record<string, string> = {
  deepseek: 'DeepSeek',
  gpt: 'GPT',
  openai: 'OpenAI',
  gemini: 'Gemini',
  mistral: 'Mistral',
  llama: 'Llama',
  qwen: 'Qwen',
  grok: 'Grok',
  kimi: 'Kimi',
  glm: 'GLM',
  minimax: 'MiniMax',
  claude: '',
}

function capitalise(word: string): string {
  return word.length === 0 ? word : word[0]!.toUpperCase() + word.slice(1)
}

/**
 * A readable short name for the chip: "Claude Opus 5.5" reads "Opus 5.5", a code such as
 * "deepseek-v4.1-flash-1017" reads "DeepSeek Flash". A label that already has spaces is a human
 * label and only loses the "Claude " prefix; a code is split on dashes, the vendor gets its
 * spelling, version tags (`v4.1`) and long numbers (dates, builds) are dropped, short numbers that
 * follow each other become one version ("4", "5" read "4.5"), and words are capitalised.
 */
export function shortModelLabel(label: string | null | undefined): string | null {
  const trimmed = label?.trim()
  if (!trimmed) return null
  if (/\s/.test(trimmed)) return trimmed.replace(/^Claude\s+/i, '') || trimmed

  const tokens = trimmed.split(/[-_/]+/).filter(Boolean)
  const words: string[] = []
  let version: string[] = []
  const flushVersion = () => {
    if (version.length > 0) words.push(version.join('.'))
    version = []
  }
  tokens.forEach((token, index) => {
    const lower = token.toLowerCase()
    if (index === 0 && lower in VENDOR_NAMES) {
      const vendor = VENDOR_NAMES[lower]
      if (vendor) words.push(vendor)
      return
    }
    if (/^v\d/i.test(token) || /^\d{4,}$/.test(token)) return
    if (/^\d{1,2}$/.test(token)) {
      version.push(token)
      return
    }
    flushVersion()
    words.push(/^\d/.test(token) ? token : capitalise(lower))
  })
  flushVersion()
  return words.join(' ') || trimmed
}
