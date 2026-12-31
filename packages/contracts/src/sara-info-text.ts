/** Canonical deterministic info display formatter, used by Core and existing Web readers. */
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g
// A code after "Grund:" is always replaced; a bare known code only when it stands alone (never inside a mail address).
const REASON_LABEL = /\b(Grund|Reason):\s*([a-z][a-z0-9]*(?:_[a-z0-9]+)+)/g
const BARE_CODE = /(?<![@\w.-])[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?![@\w-])/g
// Mail-processing infos start with the sender slot: "<sender> · <reason> · …". A bare address there has no name.
const LEADING_ADDRESS = /^[^\s@·]+@([^\s@·]+)(?= · |$)/

export interface HumanizeContext {
  formatTime(iso: string): string
  /** Optional localized machine label; free prose is never translated. */
  reasonLabel?: string
  /** Plain sentence for a known reason code; null when unknown. */
  reason(code: string): string | null
  fallbackReason: string
  /** "Absender bei {domain}" for an address without a name. */
  addressWithoutName(domain: string): string
}

export function humanizeInfoText(text: string, context: HumanizeContext): string {
  return text
    .replace(ISO_TIME, (iso) => {
      const formatted = context.formatTime(iso.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`)
      return formatted || iso
    })
    .replace(REASON_LABEL, (_m, label: string, code: string) => `${context.reasonLabel ?? label}: ${context.reason(code) ?? context.fallbackReason}`)
    .replace(BARE_CODE, (code) => context.reason(code) ?? code)
    .replace(LEADING_ADDRESS, (_m, domain: string) => context.addressWithoutName(domain))
}
