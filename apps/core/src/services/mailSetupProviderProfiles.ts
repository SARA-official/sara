import type { MailSetupDiscoveryResponse } from '@sara/contracts'

type MailSetupProviderProfile = Readonly<{
  name: string
  profile_id: string
  profile_revision: number
  domains: readonly string[]
  server_hint_domains?: readonly string[]
  status: MailSetupDiscoveryResponse['status']
  oauth_provider: MailSetupDiscoveryResponse['oauth_provider']
  imap: Readonly<Omit<NonNullable<MailSetupDiscoveryResponse['imap']>, 'username'>> | null
  password_hint: MailSetupDiscoveryResponse['password_hint']
  login_fallback?: 'local_part_after_auth_rejection'
}>

/** Provider setup defaults are data, not provider-specific discovery branches. */
export const MAIL_SETUP_PROVIDER_PROFILES = [
  {
    name: 'iCloud',
    profile_id: 'icloud',
    profile_revision: 1,
    domains: ['icloud.com', 'me.com', 'mac.com'],
    status: 'ready',
    oauth_provider: null,
    imap: { host: 'imap.mail.me.com', port: 993, secure: true },
    password_hint: { kind: 'app_password', help_url: 'https://support.apple.com/102654' },
    login_fallback: 'local_part_after_auth_rejection',
  },
  {
    name: 'Gmail',
    profile_id: 'google',
    profile_revision: 1,
    domains: ['gmail.com', 'googlemail.com'],
    status: 'oauth',
    oauth_provider: 'google',
    imap: null,
    password_hint: null,
  },
  {
    name: 'Outlook',
    server_hint_domains: ['office365.com', 'outlook.office.com'],
    profile_id: 'microsoft',
    profile_revision: 1,
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'],
    status: 'oauth',
    oauth_provider: 'microsoft',
    imap: null,
    password_hint: null,
  },
] as const satisfies readonly MailSetupProviderProfile[]

export type { MailSetupProviderProfile }

/** Resolve only exact domain members; never infer a provider from a suffix. */
export function getMailSetupProviderProfile(domain: string): MailSetupProviderProfile | undefined {
  const normalizedDomain = domain.trim().toLowerCase()
  return MAIL_SETUP_PROVIDER_PROFILES.find((profile) => profile.domains.some(domain => domain === normalizedDomain))
}
