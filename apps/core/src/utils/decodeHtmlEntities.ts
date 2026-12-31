import { decodeHTML } from 'entities'

/** Decode HTML character references once at a known HTML-to-text boundary. */
export function decodeHtmlEntities(value: string): string {
  return decodeHTML(value)
}
