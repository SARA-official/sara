/** One stable-policy/current-context boundary for every canonical source. */
export const CANONICAL_PROMPT_CONTEXT_HEADING = '# Capabilities and context'
export const CANONICAL_PROMPT_CONTEXT_BOUNDARY = `\n${CANONICAL_PROMPT_CONTEXT_HEADING}\n`

/** Owner prose is a markdown section; each header line carries the exact byte lengths. */
export const OWNER_SYSTEM_PROMPTS_HEADING = '# Owner-Systemtexte'

export interface OwnerPromptSection {
  scope: 'tenant_default' | 'selected_profile'
  profile_id: string
  prompt_id: string
  version: number
  offset_bytes: number
  included_bytes: number
  total_bytes: number
}

const OWNER_SECTION_HEADER =
  /^## (Mandant-Standard|Ausgewähltes Profil) · Profil ([^\n·]+) · ([^\n·]+) · Version ([0-9]+) · ([0-9]+) von ([0-9]+) Bytes\n/

/** Advance a string index by an exact UTF-8 byte count; owner prose is opaque. */
function advanceBytes(text: string, index: number, bytes: number): number {
  let byteCount = 0
  let position = index
  while (byteCount < bytes && position < text.length) {
    const character = String.fromCodePoint(text.codePointAt(position)!)
    byteCount += Buffer.byteLength(character, 'utf8')
    position += character.length
  }
  return byteCount === bytes ? position : -1
}

function truncationNotice(profileId: string, included: number, total: number): string {
  return `[OWNER SYSTEM PROMPT TRUNCATED: included ${included} of ${total} UTF-8 bytes; full text: /settings/sara or authenticated GET /api/prompts/system?profile_id=${profileId}; this API is not a model tool.]`
}

/**
 * Forward-walk the owner section by the renderer's recorded lengths. Never searches for a line
 * inside the opaque owner prose, so a heading or size line in it cannot move the boundary.
 */
function walkOwnerSection(prefix: string): { sections: OwnerPromptSection[]; end: number } | null {
  if (!prefix.startsWith(`${OWNER_SYSTEM_PROMPTS_HEADING}\n`)) return null
  let position = OWNER_SYSTEM_PROMPTS_HEADING.length + 1
  let offsetBytes = Buffer.byteLength(prefix.slice(0, position), 'utf8')
  const sections: OwnerPromptSection[] = []
  while (position < prefix.length) {
    while (position < prefix.length && prefix[position] === '\n') {
      position += 1
      offsetBytes += 1
    }
    if (position >= prefix.length) break
    const header = OWNER_SECTION_HEADER.exec(prefix.slice(position))
    if (!header) return null
    const version = Number(header[4])
    const included = Number(header[5])
    const total = Number(header[6])
    if (![version, included, total].every(Number.isSafeInteger) || included > total) return null
    const profileId = header[2]!
    const scope = header[1] === 'Mandant-Standard' ? 'tenant_default' : 'selected_profile'
    position += header[0].length
    offsetBytes += Buffer.byteLength(header[0], 'utf8')
    if (offsetBytes + included > Buffer.byteLength(prefix, 'utf8')) return null
    const contentStart = position
    sections.push({ scope, profile_id: profileId, prompt_id: header[3]!, version,
      offset_bytes: offsetBytes, included_bytes: included, total_bytes: total })
    position = advanceBytes(prefix, contentStart, included)
    if (position < 0) return null
    offsetBytes += included
    while (position < prefix.length && prefix[position] === '\n') {
      position += 1
      offsetBytes += 1
    }
    if (included < total) {
      const notice = truncationNotice(profileId, included, total)
      if (!prefix.startsWith(notice, position)) return null
      position += notice.length
      offsetBytes += Buffer.byteLength(notice, 'utf8')
      if (prefix[position] !== '\n') return null
      position += 1
      offsetBytes += 1
    }
  }
  return { sections, end: position }
}

export function parseOwnerPromptSections(prefix: string): OwnerPromptSection[] | null {
  return walkOwnerSection(prefix)?.sections ?? null
}

/** Character index where the owner section ends, or -1 when it cannot be walked exactly. */
export function ownerPromptSectionEnd(prefix: string): number {
  return walkOwnerSection(prefix)?.end ?? -1
}

export function splitCanonicalPromptForHistory(
  prompt: string, ownerPrefix?: string,
): { prefix: string; context: string } {
  // Owner text is opaque. An explicitly supplied pin determines its exact boundary; the legacy
  // XML wrapper is retained for callers and fixtures that already render that frame.
  const ownerEnd = ownerPrefix !== undefined ? ownerPrefix.length
    : prompt.startsWith(OWNER_SYSTEM_PROMPTS_HEADING)
      ? ownerPromptSectionEnd(prompt)
      : prompt.startsWith('<owner_authored_system_prompts>')
        ? prompt.lastIndexOf('\n</owner_authored_system_prompts>\n') + 1 : 0
  const split = prompt.indexOf(CANONICAL_PROMPT_CONTEXT_BOUNDARY, Math.max(0, ownerEnd))
  return split < 0 ? { prefix: prompt, context: '' }
    : { prefix: prompt.slice(0, split), context: prompt.slice(split + 1) }
}