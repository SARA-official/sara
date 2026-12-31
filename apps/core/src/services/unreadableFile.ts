// Why no attempt can read a file, from the messages of the tools that tried (pdfinfo, pdftotext, our own decoder).
// The upload, the file reader and the start of a chat say the same.
export type UnreadableReason = 'password' | 'not_utf8' | 'damaged'

export const UNREADABLE: Record<UnreadableReason, string> = {
  password: 'It is protected by a password. Only a copy without one can be read.',
  not_utf8: 'Its characters are not stored as valid UTF-8 text.',
  damaged: 'The file is damaged or not what its name says.',
}

/** Another attempt cannot change these. */
export const FINAL: ReadonlySet<string> = new Set([...Object.keys(UNREADABLE), 'unsupported'])

export function unreadableReason(errors: unknown): UnreadableReason | undefined {
  const said = JSON.stringify(errors ?? '')
  return /incorrect password/i.test(said) ? 'password' : /not valid UTF-8/i.test(said) ? 'not_utf8'
    : /may not be a pdf|couldn't find trailer/i.test(said) ? 'damaged' : undefined
}
