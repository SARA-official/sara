/** Repair the legacy trailing presentation envelope, never classify reply meaning. */
export function splitTrailingChatReplyDetails(content: string, existingDetails?: string): {
  content: string
  details: string | undefined
  relocated: boolean
} {
  const unchanged = { content, details: existingDetails, relocated: false }
  let offset = 0
  let fence: { character: string; length: number } | undefined
  for (const line of content.split(/(?<=\n)/)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (delimiter) {
      if (!fence) fence = { character: delimiter[1]![0]!, length: delimiter[1]!.length }
      else if (delimiter[1]![0] === fence.character && delimiter[1]!.length >= fence.length &&
          !line.slice(delimiter[0].length).trim()) fence = undefined
    } else if (!fence) {
      const bracketEnvelope = /^ {0,3}\[Details\][ \t]*\r?\n$/.test(line)
      const htmlEnvelope = /^ {0,3}<details\b[^>]*>/i.test(line)
        ? /^ {0,3}<details\b[^>]*>((?:(?!<\/?details\b)[\s\S])*)<\/details>\s*$/i.exec(content.slice(offset))
        : null
      if (!bracketEnvelope && !htmlEnvelope) {
        offset += line.length
        continue
      }
      const reply = content.slice(0, offset).trimEnd()
      const details = (htmlEnvelope ? htmlEnvelope[1]! : content.slice(offset + line.length))
        .replace(/^\s*<details\b[^>]*>\s*/i, '')
        .replace(/\s*<\/details>\s*$/i, '')
        .replace(/^\s*<summary\b[^>]*>([\s\S]*?)<\/summary>\s*/i,
          (_envelope, title: string) => `${title.trim()}\n\n`).trim()
      // An envelope cannot supply a missing answer or invent empty details.
      if (!reply.trim() || !details) return unchanged
      return {
        content: reply,
        details: existingDetails?.trim() && existingDetails.trim() !== details
          ? `${existingDetails}\n\n${details}` : existingDetails?.trim() ? existingDetails : details,
        relocated: true,
      }
    }
    offset += line.length
  }
  return unchanged
}
