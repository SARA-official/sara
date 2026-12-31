import DOMPurify from 'dompurify'

/**
 * Mail HTML for the reading pane: one sanitising pass, then trusted edits on the sanitised tree
 * (inline cid images, blocked remote images, safe links). Pure apart from the DOM it builds, so the
 * same input and options always give the same output.
 */

const ALLOWED_TAGS = [
  'a',
  'article',
  'b',
  'blockquote',
  'br',
  'code',
  'div',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'img',
  'li',
  'ol',
  'p',
  'pre',
  'section',
  'small',
  'span',
  'strong',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
]

const ALLOWED_ATTR = [
  'align',
  'alt',
  'class',
  'colspan',
  'height',
  'href',
  'loading',
  'referrerpolicy',
  'rel',
  'rowspan',
  'src',
  'style',
  'target',
  'title',
  'width',
]

/** A 1 x 1 transparent GIF: the stand-in source of a blocked image, so the browser never asks the network. */
const BLANK_IMAGE =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

/** http, https and protocol-relative sources are remote; data: and cid: belong to the mail itself. */
const REMOTE_SOURCE = /^\s*(?:https?:)?\/\//i
/** A CSS url() that points at the network (inline style backgrounds, list markers, content). */
const REMOTE_CSS_URL = /url\(\s*['"]?\s*(?:https?:)?\/\//i

export function normalizeCid(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/^cid:/i, '').replace(/[<>]/g, '').trim().toLowerCase()
  return normalized || null
}

/** Only a `cid:` source refers to an attachment of the mail. */
function cidFromSource(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !/^\s*cid:/i.test(value)) return null
  return normalizeCid(value)
}

export interface PrepareEmailHtmlOptions {
  /** Resolved inline attachments by normalised content id (download URL or data URL). */
  cidToUrl: Record<string, string>
  /** True (default): remote images and remote CSS images are not requested. False: shown as they are. */
  blockRemoteImages?: boolean
  /** Text of the stand-in for an inline image whose attachment could not be resolved. */
  unavailableLabel: string
}

export interface PreparedEmailHtml {
  html: string
  /** Remote images (img sources and CSS url() values) that were left out; 0 when loading was allowed. */
  blockedImages: number
}

export function prepareEmailHtml(
  rawHtml: string,
  { cidToUrl, blockRemoteImages = true, unavailableLabel }: PrepareEmailHtmlOptions
): PreparedEmailHtml {
  const body = DOMPurify.sanitize(rawHtml, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: true,
    RETURN_DOM: true,
  }) as HTMLElement
  // The resolved inline URLs are ours; a source equal to one of them is never a remote image of the sender.
  const trusted = new Set(Object.values(cidToUrl))
  let blockedImages = 0

  body.querySelectorAll<HTMLImageElement>('img').forEach((image) => {
    const src = image.getAttribute('src')
    const cid = cidFromSource(src)
    if (cid) {
      const resolved = cidToUrl[cid]
      if (resolved) {
        image.setAttribute('src', resolved)
        image.setAttribute('loading', 'lazy')
        return
      }
      const placeholder = body.ownerDocument.createElement('div')
      placeholder.setAttribute('data-email-image-unavailable', '')
      placeholder.textContent = unavailableLabel
      image.replaceWith(placeholder)
      return
    }
    // Blocked: lazy, nothing is requested anyway. Loaded on request: eager. A lazy image inside the
    // scaled, clipped shadow-root box was never requested (blank gaps after "Bilder laden").
    image.setAttribute('loading', blockRemoteImages ? 'lazy' : 'eager')
    image.setAttribute('referrerpolicy', 'no-referrer')
    if (src && !trusted.has(src) && REMOTE_SOURCE.test(src) && blockRemoteImages) {
      image.setAttribute('src', BLANK_IMAGE)
      image.setAttribute('data-email-image-blocked', '')
      blockedImages += 1
    }
  })

  if (blockRemoteImages) {
    body.querySelectorAll<HTMLElement>('[style]').forEach((node) => {
      const style = node.getAttribute('style') ?? ''
      if (!REMOTE_CSS_URL.test(style)) return
      const kept = style.split(';').filter((declaration) => {
        if (!REMOTE_CSS_URL.test(declaration)) return true
        blockedImages += 1
        return false
      })
      node.setAttribute('style', kept.join(';'))
    })
  }

  // A link in a mail never replaces the app: it opens beside it, without handing over the opener.
  body.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((anchor) => {
    anchor.setAttribute('target', '_blank')
    anchor.setAttribute('rel', 'noopener noreferrer')
  })

  return { html: body.innerHTML, blockedImages }
}

export type TextSegment = { kind: 'text'; value: string } | { kind: 'link'; value: string }

const TEXT_URL = /\bhttps?:\/\/[^\s<>"'\]]+/gi
const TRAILING_PUNCTUATION = /[.,;:!?)]+$/u

/**
 * Splits plain mail text into text and http(s) link segments. Nothing else is turned into a link
 * (no mailto, no javascript, no bare domains), and trailing sentence punctuation stays outside the link.
 */
export function linkifyText(text: string): TextSegment[] {
  const segments: TextSegment[] = []
  let cursor = 0
  for (const match of text.matchAll(TEXT_URL)) {
    const start = match.index ?? 0
    const raw = match[0]
    const trailing = TRAILING_PUNCTUATION.exec(raw)?.[0] ?? ''
    const url = trailing ? raw.slice(0, -trailing.length) : raw
    if (!url) continue
    if (start > cursor) segments.push({ kind: 'text', value: text.slice(cursor, start) })
    segments.push({ kind: 'link', value: url })
    cursor = start + url.length
  }
  if (cursor < text.length) segments.push({ kind: 'text', value: text.slice(cursor) })
  return segments
}
