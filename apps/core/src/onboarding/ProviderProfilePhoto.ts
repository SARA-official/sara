import { createHash } from 'node:crypto'
import { getDatabase } from '../config/database'
import { processAvatarTo256Webp, storeCanonicalUserAvatar } from '../routes/user'
import { integrationAccountService, type IntegrationAccountRecord } from '../services/IntegrationAccountService'
import { providerFetch } from '../services/providerEgress'
import { OperationError } from '../utils/errors'
import { readOnboardingState, type OnboardingScope } from './onboardingWorkspaceState'

type PhotoAccount = IntegrationAccountRecord & { provider: 'google' | 'microsoft' }
type AvatarUser = Parameters<typeof storeCanonicalUserAvatar>[0]
const rasterTypes = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/avif', 'image/gif'])

function isPhotoAccount(account: IntegrationAccountRecord): account is PhotoAccount {
  return (account.provider === 'google' || account.provider === 'microsoft') && !account.deleted_at
}

async function assertOnboardingAccess(scope: OnboardingScope) {
  const state = await readOnboardingState(getDatabase(), scope)
  if (!state.eligible) throw new OperationError('Onboarding is unavailable.', 'ONBOARDING_NOT_AVAILABLE', 404)
}

async function getAccountPhoto(account: PhotoAccount): Promise<Response | null> {
  const token = await integrationAccountService.getValidAccessToken(account)
  const headers = { authorization: `Bearer ${token}` }
  if (account.provider === 'microsoft') {
    // Graph binds /me to the delegated subject authorised by this integration account.
    return providerFetch('https://graph.microsoft.com/v1.0/me/photo/$value', {
      headers: { ...headers, accept: 'image/*' },
    }, { serverPurpose: 'microsoft_profile_photo' })
  }

  const identity = await providerFetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { ...headers, accept: 'application/json' },
  }, { serverPurpose: 'google_profile_identity' })
  if (!identity.ok) return null
  const claims: unknown = await identity.json()
  if (!claims || typeof claims !== 'object' ||
      !('sub' in claims) || claims.sub !== account.provider_account_id ||
      !('picture' in claims) || typeof claims.picture !== 'string') return null

  // providerFetch validates the fixed Google image hosts and paths, public DNS and no redirects.
  // Never send the integration token to the image host.
  return providerFetch(claims.picture, {
    headers: { accept: 'image/*' },
  }, { serverPurpose: 'google_profile_photo' })
}

async function readAccountPhoto(account: PhotoAccount) {
  try {
    const response = await getAccountPhoto(account)
    if (!response?.ok) return null
    const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (!type || !rasterTypes.has(type)) return null
    const bytes = await processAvatarTo256Webp(Buffer.from(await response.arrayBuffer()))
    return { bytes, etag: createHash('sha256').update(bytes).digest('hex') }
  } catch {
    // A provider can omit this optional photo, including when a previous grant no longer
    // permits it. Provider exceptions can contain credentials, so return no image only.
    return null
  }
}

async function isStillActive(scope: OnboardingScope, account: PhotoAccount) {
  const current = await integrationAccountService.getActiveAccount(scope.tenantId, scope.userId, account.provider, account.id)
  return current && isPhotoAccount(current) && current.config_revision === account.config_revision &&
    current.provider_account_id === account.provider_account_id
}

export async function readOnboardingProviderPhoto(scope: OnboardingScope) {
  await assertOnboardingAccess(scope)
  const accounts = (await integrationAccountService.getActiveAccounts(scope.tenantId, scope.userId))
    .filter(isPhotoAccount)
    .sort((left, right) => new Date(right.created_at).getTime() - new Date(left.created_at).getTime() || left.id.localeCompare(right.id))
  for (const account of accounts) {
    const photo = await readAccountPhoto(account)
    if (photo && await isStillActive(scope, account)) {
      return {
        provider: account.provider === 'google' ? 'Google' : 'Microsoft',
        url: `data:image/webp;base64,${photo.bytes.toString('base64')}`,
        account_id: account.id,
        photo_etag: photo.etag,
      } as const
    }
  }
  return null
}

export async function adoptOnboardingProviderPhoto(scope: OnboardingScope, user: AvatarUser, input: { account_id: string; photo_etag: string }) {
  await assertOnboardingAccess(scope)
  if (user.id !== scope.userId) throw new OperationError('Unauthorized.', 'UNAUTHORIZED', 401)
  const account = (await integrationAccountService.getActiveAccounts(scope.tenantId, scope.userId))
    .filter(isPhotoAccount).find(account => account.id === input.account_id)
  if (!account) throw new OperationError('The provider photo is unavailable.', 'ONBOARDING_PROVIDER_PHOTO_UNAVAILABLE', 404)

  const photo = await readAccountPhoto(account)
  if (!photo || photo.etag !== input.photo_etag || !await isStillActive(scope, account)) {
    throw new OperationError('The provider photo changed. Reload the preview.', 'ONBOARDING_PROVIDER_PHOTO_STALE', 409)
  }
  const avatar = await storeCanonicalUserAvatar(user, scope.tenantId, photo.bytes, 'image/webp')
  return { avatar_url: avatar.url }
}
