import type { ImapConnectionConfig, ImapFolderDescriptor } from './ImapMailboxService'
import { getMailSetupProviderProfile } from './mailSetupProviderProfiles'
import { isUnambiguousMailSetupAuthenticationRejection } from './MailSetupConnectionError'

export interface MailSetupLoginConfig extends ImapConnectionConfig {
  account_email?: string
  auth_mechanism?: string
}

export interface MailSetupLoginResult {
  folders: ImapFolderDescriptor[]
  username: string
  attempts: 1 | 2
}

export interface MailSetupMailboxValidator {
  validateAndDiscover(config: ImapConnectionConfig): Promise<ImapFolderDescriptor[]>
}

function localPart(email: string): string | null {
  const separator = email.lastIndexOf('@')
  if (separator <= 0 || separator === email.length - 1) return null
  return email.slice(0, separator)
}

function normalizedHost(host: string): string {
  return host.trim().replace(/\.$/, '').toLowerCase()
}

function fallbackUsername(config: MailSetupLoginConfig): string | null {
  const email = config.account_email ?? config.username
  if (!email || config.username !== email) return null
  const separator = email.lastIndexOf('@')
  if (separator <= 0 || separator === email.length - 1) return null

  const profile = getMailSetupProviderProfile(email.slice(separator + 1))
  if (profile?.login_fallback !== 'local_part_after_auth_rejection' || !profile.imap) return null
  if (normalizedHost(config.host) !== normalizedHost(profile.imap.host) ||
      config.port !== profile.imap.port || config.secure !== profile.imap.secure) return null

  const candidate = localPart(email)
  return candidate && candidate !== config.username ? candidate : null
}

/**
 * Validate through the canonical mailbox guard/TLS path. A profile fallback is attempted at most
 * once and only after an unambiguous structured authentication rejection.
 */
export async function attemptMailSetupLogin(
  config: MailSetupLoginConfig,
  mailbox: MailSetupMailboxValidator,
): Promise<MailSetupLoginResult> {
  const initialConfig: ImapConnectionConfig = {
    host: config.host,
    port: config.port,
    secure: config.secure,
    username: config.username,
    password: config.password,
  }

  try {
    const folders = await mailbox.validateAndDiscover(initialConfig)
    return { folders, username: config.username, attempts: 1 }
  } catch (error) {
    const alternateUsername = fallbackUsername(config)
    if (!alternateUsername || !isUnambiguousMailSetupAuthenticationRejection(error)) throw error

    const folders = await mailbox.validateAndDiscover({ ...initialConfig, username: alternateUsername })
    return { folders, username: alternateUsername, attempts: 2 }
  }
}
