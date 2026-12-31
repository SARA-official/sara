import { getIntegrationSyncProfile, getIntegrationsStatus, createIntegrationConnectIntent, initiateGoogleAuthWithIntent, initiateMicrosoftAuthWithIntent } from '@/lib/api/integrations'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { saveBackgroundModel } from '@/lib/api/workload-model'
import type { WelcomeSnapshot } from './WelcomeEntry'
import { welcomeResumeHref } from './entry-routing'
import type { WelcomeAction, WelcomeConnection, WelcomeModel, WelcomeState, WelcomeStep } from './model'
import type { SaasProgress } from './welcome-saas-capability'
import { sendWelcomeTurn, welcomeCore, welcomePayload } from './welcome-saas-chat'
import { readWelcomeConnections } from './welcome-connections'

type FollowupDecision = NonNullable<SaasProgress['decisions']>
type SaveDecision = (decision: FollowupDecision) => Promise<void>
type FollowupAction = Exclude<WelcomeAction, { type: 'leave' }>
type CredentialSummary = { id: string; provider_type: string; provider_name: string; is_active: boolean }
type ICloudStatus = {
  account_id: string | null
  connected: boolean
  sync_status: 'pending' | 'syncing' | 'synced' | 'failed' | null
  last_synced_at: string | null
}

const iCloudPath = '/api/integrations/caldav'
const photoPath = '/api/onboarding/profile-photo'

export async function readWelcomeDecisionModel(signal: AbortSignal) {
  const response = await welcomeCore('/api/onboarding/decision-model', signal)
  return (await welcomePayload<{ data: {
    configured: boolean
    needs_credential: boolean
    model: WelcomeModel
    effective_model: WelcomeModel | null
  } }>(response)).data
}

async function findJevCredential(signal: AbortSignal) {
  const response = await welcomeCore('/api/user/api-keys', signal)
  if (response.status === 403) return undefined
  const { data } = await welcomePayload<{ data: CredentialSummary[] }>(response)
  const active = data.filter(credential => credential.provider_type === 'typesafe' && credential.is_active)
  return (active.find(credential => credential.provider_name === 'typesafe') ??
    active.find(credential => credential.provider_name === 'jev'))?.id
}

export async function readWelcomeFollowup(
  step: WelcomeStep,
  access: SaasProgress,
  signal: AbortSignal,
  readModels: () => Promise<WelcomeModel[]>,
  preferredReceiptProvider?: WelcomeConnection,
  decision?: Awaited<ReturnType<typeof readWelcomeDecisionModel>>,
): Promise<Partial<WelcomeState>> {
  const confirmations = {
    backgroundModelSaved: access.decisions?.background_model === 'accepted',
    profilePhotoSaved: access.decisions?.profile_photo === 'accepted',
  }
  if (step === 'background-model') return { ...confirmations, backgroundModels: await readModels() }
  if (step === 'decision-model') {
    return { ...confirmations, decision: decision ? { needsCredential: decision.needs_credential, model: decision.model } : undefined }
  }
  if (step !== 'connections' && step !== 'profile-photo') return confirmations

  const [statuses, iCloud, photo, connections] = await Promise.all([
    getIntegrationsStatus(),
    welcomeCore(`${iCloudPath}/status`, signal).then(async response =>
      response.ok ? (await welcomePayload<{ data: ICloudStatus }>(response)).data : undefined),
    step === 'profile-photo' ? welcomeCore(photoPath, signal).then(async response =>
      response.ok ? (await welcomePayload<{ data: WelcomeState['sourceProfilePhoto'] | null }>(response)).data : null
    ) : Promise.resolve(null),
    readWelcomeConnections(signal),
  ])
  signal.throwIfAborted()
  const providers = ['google', 'microsoft', 'imap'] as const
  const available: WelcomeConnection[] = providers.filter(provider => statuses[provider].status_access === 'available')
  if (iCloud) available.push('icloud')
  const latest = preferredReceiptProvider ?? new URLSearchParams(window.location.search).get('welcomeProvider')
  const confirmedProviders = connections.available.filter(provider => {
    const facts = connections.providerStatus?.[provider]
    return facts?.mailbox === 'connected' || facts?.calendar === 'connected'
  })
  const lastConnectedProvider = confirmedProviders.find(provider => provider === latest) ?? confirmedProviders[0]

  return {
    ...confirmations,
    connections: {
      ...connections, available, lastConnectedProvider,
    },
    sourceProfilePhoto: photo ?? undefined,
  }
}

async function post(path: string, signal: AbortSignal, body: unknown, method = 'POST') {
  return welcomePayload(await welcomeCore(path, signal, method, body))
}

async function startOAuth(provider: 'google' | 'microsoft', signal: AbortSignal) {
  const current = new URL(window.location.href)
  const returnTarget = new URL(welcomeResumeHref(current.searchParams.get('returnUrl')), current.origin)
  returnTarget.searchParams.set('welcomeProvider', provider)
  const returnUrl = returnTarget.href
  const profile = await getIntegrationSyncProfile(provider)
  const intent = await createIntegrationConnectIntent(provider, {
    redirect_url: returnUrl,
    profile: {
      ...profile,
      initial_sync_products: ['email', 'calendar'],
      periodic_sync_products: ['email', 'calendar'],
    },
  })
  const initiate = provider === 'google' ? initiateGoogleAuthWithIntent : initiateMicrosoftAuthWithIntent
  const redirect = await initiate(returnUrl, intent.connect_intent_id)
  signal.throwIfAborted()
  window.location.assign(redirect)
}

export async function applyWelcomeFollowup(
  action: FollowupAction,
  snapshot: WelcomeSnapshot,
  threadId: string,
  signal: AbortSignal,
  saveDecision: SaveDecision,
): Promise<void> {
  switch (action.type) {
    case 'select-background-model':
      await saveBackgroundModel(action.modelId)
      await saveDecision({ background_model: 'accepted' })
      return
    case 'connect-decision-model': {
      const credentialId = action.apiKey
        ? (await welcomePayload<{ data: { id: string } }>(await welcomeCore(
          '/api/user/api-keys', signal, 'POST', { provider: 'typesafe', api_key: action.apiKey },
        ))).data.id
        : await findJevCredential(signal)
      if (!credentialId) throw new Error('WELCOME_ACTION_UNAVAILABLE')
      const { data: result } = await welcomePayload<{ data: { valid?: boolean } }>(
        await welcomeCore(`/api/user/api-keys/${encodeURIComponent(credentialId)}/test`, signal, 'POST')
      )
      if (result.valid !== true) throw new Error('WELCOME_ACTION_UNAVAILABLE')
      const { data: active } = await welcomePayload<{ data: { jev_active: boolean } }>(
        await welcomeCore('/api/onboarding/decision-model', signal, 'POST', { credential_id: credentialId }),
      )
      if (active.jev_active !== true) throw new Error('ONBOARDING_DECISION_MODEL_NOT_ACTIVE')
      await saveDecision({ decision_model: 'accepted' })
      return
    }
    case 'connect-google':
    case 'connect-microsoft':
      await startOAuth(action.type === 'connect-google' ? 'google' : 'microsoft', signal)
      return
    case 'provider-connected':
      // The form already connected what could be connected; the person chose to move on.
      await saveDecision({ connections: 'accepted' })
      return
    case 'adopt-provider-photo': {
      const photo = snapshot.state.sourceProfilePhoto
      if (!photo) throw new Error('WELCOME_ACTION_UNAVAILABLE')
      await post(photoPath, signal, { account_id: photo.account_id, photo_etag: photo.photo_etag })
      await saveDecision({ profile_photo: 'accepted' })
      return
    }
    case 'upload-profile-photo': {
      const body = new FormData()
      body.append('file', action.file)
      const headers = new Headers(await getAuthHeaders())
      headers.delete('content-type')
      const result = await fetch(`${getApiBaseUrl()}/api/user/avatar`, { method: 'POST', headers, body, signal })
      await welcomePayload(result)
      await saveDecision({ profile_photo: 'accepted' })
      return
    }
    case 'send-message':
      await sendWelcomeTurn(threadId, { content: action.content, idempotency_key: `welcome:${crypto.randomUUID()}` }, signal)
      if (snapshot.state.step === 'website' && /https?:\/\/\S+/u.test(action.content)) await saveDecision({ website: 'accepted' })
      return
    default:
      throw new Error('WELCOME_ACTION_UNAVAILABLE')
  }
}
