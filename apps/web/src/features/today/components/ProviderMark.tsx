import { SaraIcon } from '@/design-system'

/**
 * Small provider mark of an event's calendar. The name next to it always carries the meaning, so the
 * mark is decorative. Providers without a mark (SARA's own calendar, IMAP, unknown) get the generic
 * event icon.
 */
export function ProviderMark({ provider, size = 12 }: { provider: string | null | undefined; size?: number }) {
  if (provider === 'google') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-provider="google">
        <path fill="#4285F4" d="M23 12.27c0-.85-.08-1.67-.22-2.45H12v4.64h6.16a5.27 5.27 0 0 1-2.29 3.46v2.87h3.7C21.73 18.8 23 15.8 23 12.27z" />
        <path fill="#34A853" d="M12 23.5c3.1 0 5.7-1.03 7.57-2.79l-3.7-2.87c-1.03.69-2.34 1.1-3.87 1.1-2.98 0-5.5-2.01-6.4-4.72H1.78v2.96A11.5 11.5 0 0 0 12 23.5z" />
        <path fill="#FBBC05" d="M5.6 14.22a6.9 6.9 0 0 1 0-4.44V6.82H1.78a11.5 11.5 0 0 0 0 10.36l3.82-2.96z" />
        <path fill="#EA4335" d="M12 5.06c1.69 0 3.2.58 4.39 1.72l3.29-3.29C17.7 1.65 15.1.5 12 .5A11.5 11.5 0 0 0 1.78 6.82L5.6 9.78C6.5 7.07 9.02 5.06 12 5.06z" />
      </svg>
    )
  }
  if (provider === 'microsoft') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" data-provider="microsoft">
        <path fill="#F25022" d="M2 2h9.5v9.5H2z" />
        <path fill="#7FBA00" d="M12.5 2H22v9.5h-9.5z" />
        <path fill="#00A4EF" d="M2 12.5h9.5V22H2z" />
        <path fill="#FFB900" d="M12.5 12.5H22V22h-9.5z" />
      </svg>
    )
  }
  return <SaraIcon name="entity.event" size="xs" decorative />
}
