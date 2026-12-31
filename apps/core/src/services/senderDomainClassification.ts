/**
 * Shared sender-domain classification.
 *
 * One place for "is this a consumer mailbox provider", "is this local-part an automated sender" and
 * "which registrable domain does this host belong to". Used by the mail gate (which keeps its
 * original, narrower provider list) and by company suggestions from sender domains.
 */

/**
 * The provider list the mail gate has always used for its operational-message heuristic.
 * Kept byte-identical so importing it from here does not change gate behaviour.
 */
export const EMAIL_GATE_FREE_MAILBOX_DOMAINS: readonly string[] = [
  'gmail.com',
  'outlook.com',
  'hotmail.com',
  'yahoo.com',
  'icloud.com',
]

/**
 * Consumer / free-mail providers. A sender on one of these is a private mailbox, not a company
 * domain. Superset of EMAIL_GATE_FREE_MAILBOX_DOMAINS; matched on the registrable domain and on
 * every subdomain of it.
 */
export const CONSUMER_MAIL_DOMAINS: readonly string[] = [
  ...EMAIL_GATE_FREE_MAILBOX_DOMAINS,
  // Google / Microsoft / Apple / Yahoo families
  'googlemail.com',
  'live.com',
  'live.at',
  'live.de',
  'msn.com',
  'outlook.at',
  'outlook.de',
  'hotmail.de',
  'hotmail.co.uk',
  'hotmail.fr',
  'me.com',
  'mac.com',
  'yahoo.de',
  'yahoo.co.uk',
  'yahoo.fr',
  'ymail.com',
  'rocketmail.com',
  'aol.com',
  // DACH consumer providers
  'gmx.at',
  'gmx.de',
  'gmx.net',
  'gmx.ch',
  'gmx.com',
  'web.de',
  't-online.de',
  'freenet.de',
  'arcor.de',
  'mail.de',
  'posteo.de',
  'posteo.net',
  'mailbox.org',
  'a1.net',
  'aon.at',
  'chello.at',
  'kabsi.at',
  'drei.at',
  'inode.at',
  'liwest.at',
  'bluewin.ch',
  'hispeed.ch',
  // International privacy / free providers
  'proton.me',
  'protonmail.com',
  'pm.me',
  'tutanota.com',
  'tuta.io',
  'hey.com',
  'fastmail.com',
  'zoho.com',
  'mail.com',
  'yandex.com',
  'yandex.ru',
  'mail.ru',
  'qq.com',
  '163.com',
]

/**
 * Local-parts that mark an automated sender. Anchored at the start; a separator-led suffix
 * ("noreply-billing", "bounce+abc") still matches. Deliberately does NOT contain info/office/hello/
 * support/billing: those are real company inboxes.
 *
 * The same expression is used in SQL (PostgreSQL ARE) and in JavaScript, so it must stay inside
 * the syntax both engines share.
 */
export const BULK_LOCAL_PART_PATTERN =
  '^(no[-_.]?reply|do[-_.]?not[-_.]?reply|newsletters?|news|notifications?|notify|mailer-daemon|postmaster|bounces?|alerts?|updates?|digest|marketing|promo(tion)?s?|automated|auto[-_.]?(reply|responder|mailer))([-_.+].*)?$'

const bulkLocalPartRegExp = new RegExp(BULK_LOCAL_PART_PATTERN)

export function isBulkLocalPart(localPart: string): boolean {
  return bulkLocalPartRegExp.test(localPart.trim().toLowerCase())
}

/**
 * Two-label suffixes under which the registrable domain has three labels: country-code second
 * levels and a few hosted platforms.
 *
 * This is a conservative rule, NOT a public-suffix parser: `tldts` and `psl` are in the lockfile
 * only as transitive dependencies (mailauth, tough-cookie) and `apps/core/package.json` is a sealed
 * runtime pin, so neither can be declared here without a pin and lockfile change. Anything not in
 * this list is reduced to its last two labels, which is right for the ordinary gTLD/ccTLD case and
 * wrong for unlisted two-label suffixes (they collapse into one shared "domain") and for hosted
 * platforms such as *.github.io. The list is passed to SQL as a parameter, so SQL and JavaScript
 * always agree.
 */
export const TWO_LABEL_PUBLIC_SUFFIXES: readonly string[] = [
  // Austria
  'co.at',
  'or.at',
  'gv.at',
  'ac.at',
  // United Kingdom
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'ltd.uk',
  'plc.uk',
  'me.uk',
  // Oceania
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'co.nz',
  'org.nz',
  'net.nz',
  // Asia
  'co.jp',
  'ne.jp',
  'or.jp',
  'co.kr',
  'co.in',
  'net.in',
  'org.in',
  'com.cn',
  'com.hk',
  'com.sg',
  'com.tw',
  'com.my',
  'co.id',
  'co.th',
  'co.il',
  'com.tr',
  // Americas / Africa
  'com.br',
  'com.mx',
  'com.ar',
  'com.co',
  'co.za',
  // Europe
  'com.pl',
  'com.ua',
  'com.es',
  'com.pt',
  'com.gr',
  'co.hu',
  // Hosted platforms: every customer has its own label under a shared two-label suffix
  'onmicrosoft.com',
  'github.io',
  'myshopify.com',
  'blogspot.com',
  'wordpress.com',
  'herokuapp.com',
  'netlify.app',
  'vercel.app',
  'pages.dev',
  'web.app',
]

const twoLabelSuffixSet = new Set(TWO_LABEL_PUBLIC_SUFFIXES)

/** Lower-cased host without protocol, path, port, trailing dot or a leading "www.". */
export function normalizeHost(value: string | null | undefined): string | null {
  if (!value) return null
  let host = value.trim().toLowerCase()
  if (!host) return null
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  host = host.split(/[/?#]/)[0] ?? ''
  host = host.replace(/^[^@]*@/, '')
  host = host.replace(/:\d+$/, '').replace(/\.+$/, '').replace(/^www\./, '')
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return null
  return host
}

/** Registrable domain of a host under the conservative rule above. */
export function registrableDomain(value: string | null | undefined): string | null {
  const host = normalizeHost(value)
  if (!host) return null
  const labels = host.split('.')
  if (labels.length <= 2) return host
  const lastTwo = labels.slice(-2).join('.')
  return twoLabelSuffixSet.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo
}

/** Host part of an e-mail address, or null when the value is not a plain address. */
export function emailHost(address: string | null | undefined): string | null {
  if (!address) return null
  const trimmed = address.trim().toLowerCase()
  const at = trimmed.lastIndexOf('@')
  if (at <= 0) return null
  return normalizeHost(trimmed.slice(at + 1))
}

export function matchesDomainList(domain: string, list: readonly string[]): boolean {
  return list.some((entry) => domain === entry || domain.endsWith(`.${entry}`))
}

export function isConsumerMailDomain(domain: string): boolean {
  return matchesDomainList(domain, CONSUMER_MAIL_DOMAINS)
}
