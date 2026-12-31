/**
 * What a paste into the composer hands to the one upload path.
 *
 * A screenshot copied from the screen arrives as a `File` with an empty name and a `image/png`
 * type. The upload path refuses it in that state for a reason the reader cannot see:
 * `validateChatUploadFile` (`@/lib/chat-upload`) reads the extension *from the name*, so a nameless
 * image is "the wrong type" before a single byte is sent. Naming it here is therefore not
 * cosmetics — it is what makes the paste take the same path as "Datei anhängen" instead of being
 * refused by it.
 *
 * The stamp is built from the clock's own parts rather than through `@/i18n/formats`, because that
 * module formats a date for a *reader* in their locale ("09.10.2026", "14:05") and a file name has
 * to stay ASCII, sortable and free of the separators a path or a URL reads as structure. No helper
 * there produces one, and the locale APIs are forbidden inside `features/chat`
 * (`__tests__/no-text-inference.test.ts`, which reads comments too), so the parts are padded by
 * hand.
 */

/** `YYYY-MM-DD HH-MM` of one moment on the reader's own clock: sortable, and safe in a file name. */
export function pastedFileStamp(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}-${pad(at.getMinutes())}`
}

/** The extension an image MIME carries, or null when it is not a plain image subtype. */
function imageExtension(mime: string): string | null {
  const match = /^image\/([a-z0-9]+(?:[.+_-][a-z0-9]+)*)$/i.exec(mime.trim())
  return match ? `.${match[1]!.toLowerCase()}` : null
}

/**
 * Names a clipboard invents instead of the reader's: Chrome hands a pasted screenshot over as
 * "image.png", Firefox as "image.jpg". They carry no information a reader gave, so they count as
 * nameless and get the stamp. A name a reader's system chose ("Bildschirmfoto 2026-10-10 …png",
 * a file dragged out of a folder) stays exactly as it arrived.
 */
const GENERIC_CLIPBOARD_NAMES = new Set([
  'image.png',
  'image.jpg',
  'image.jpeg',
  'image.gif',
  'image.webp',
  'image.bmp',
  'image.avif',
  'blob',
])

/**
 * The pasted files, each with a name.
 *
 * Only a file the clipboard sent *without* a name of the reader's own is named — a screenshot,
 * including the generic names a clipboard invents ("image.png"). A file dragged out of a folder
 * or copied from Files keeps the name it arrived with, exactly as the file input does.
 *
 * @param label catalogue text for "Screenshot", resolved by the caller (never hardcoded here)
 */
export function namePastedFiles(files: readonly File[], label: string, at: Date): File[] {
  return files.map((file) => {
    const arrived = file.name.trim()
    if (arrived.length > 0 && !GENERIC_CLIPBOARD_NAMES.has(arrived.toLowerCase())) return file
    const extension = imageExtension(file.type) ?? '.png'
    /* The bytes, the type and the modification time are the pasted file's own; only the name is
       new, so the type and size refusals downstream read exactly what the clipboard carried. */
    return new File([file], `${label} ${pastedFileStamp(at)}${extension}`, {
      type: file.type || 'image/png',
      lastModified: file.lastModified,
    })
  })
}
