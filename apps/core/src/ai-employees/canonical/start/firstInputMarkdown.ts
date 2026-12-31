import { unmarkSources } from './previousMarks'
// Render admitted records as Markdown data. Keep arrays in reader order and preserve every field.
// firstInput.ts owns the section order. Never introduce authority, fetch sources or trim evidence here.

// A stored value must not open another heading, list, link or code block. Preserve literal
// backslashes separately from escaped line breaks and choose a span longer than any embedded run.
export function literal(value: string): string {
  if (!value) return '""'
  const text = unmarkSources(value).replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n')
    .replace(/[\v\f\u0085\u2028\u2029]/g, sign => '\\u' + sign.charCodeAt(0).toString(16).padStart(4, '0'))
  let width = 1
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1)
  const fence = '`'.repeat(width)
  const padding = /^[` ]|[` ]$/.test(text) ? ' ' : ''
  return fence + padding + text + padding + fence
}

/** Stored text as it was written. Every further line carries the quote mark, so none can open a heading or list. */
export function quoted(value: string, block = false): string {
  const lines = value.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)
  if (lines.length === 1 && !block) return literal(value)
  return (block ? '' : '\n') + lines.map(line => (block ? '> ' : '  > ') + unmarkSources(line)).join('\n')
}

function field(label: string | null, value: unknown, indent: string): string {
  // The broker still resolves the same reference. Only the generated field heading
  // changes. Literal source values and quoted technical examples are untouched.
  const name = label === 'unit_id' ? 'Source reference'
    : label === null || /^[a-zA-Z][a-zA-Z0-9_]*$/.test(label) ? label : literal(label)
  const bullet = indent + (name === null ? '-' : `- ${name}:`)
  if (value === null || typeof value !== 'object') {
    return bullet + ' ' + (typeof value === 'string' ? literal(value) : String(value))
  }
  const next = indent + '  '
  if (Array.isArray(value)) {
    if (!value.length) return bullet + ' empty list'
    return [bullet, ...value.map(item => field(null, item, next))].join('\n')
  }
  const fields = Object.entries(value)
  if (!fields.length) return bullet + ' empty record'
  return [bullet, ...fields.map(([key, item]) => field(key, item, next))].join('\n')
}

export function inputSection(title: string, data: Record<string, unknown>): string {
  return [`## ${title}`, ...Object.entries(data).map(([key, value]) => field(key, value, ''))].join('\n')
}
