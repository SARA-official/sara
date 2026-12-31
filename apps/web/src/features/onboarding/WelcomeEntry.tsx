'use client'

import Link from 'next/link'
import { useQueryClient } from '@tanstack/react-query'
import { useRouter } from 'next/navigation'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, StateNotice } from '@/design-system'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { isUiLocale, type UiLocale } from '@/i18n/config'
import { runWithRequestDeadline } from '@/lib/api/request-deadline'
import { writeLocaleCookie } from '@/lib/locale-cookie'
import { useAuth } from '@/lib/supabase/auth-context'
import { userPreferencesQueryKeys } from '@/lib/user-preferences-query'
import { ChatLeadIn } from '@/features/chat/panes/conversation/ChatLeadIn'
import { welcomeMessages } from './messages'
import type { WelcomeAction, WelcomeState } from './model'
import type { WelcomeAccess } from './entry-routing'
import { WelcomeScreen } from './WelcomeScreen'
import { createWelcomeCapability } from './welcome-capability'
import { createWelcomePreviewCapability, previewConnectProvider, type WelcomePreviewKind } from './welcome-preview-capability'

export type WelcomeMode = 'foss' | 'saas'

export interface WelcomeSnapshot {
  access: WelcomeAccess
  state: WelcomeState
  handoff?: 'reload' | 'sign-in'
  /** The same step once the slower reads for its card are there. Never rejects. */
  rest?: Promise<WelcomeSnapshot>
}

/** The route delegates setup to the canonical Core/Chat adapter and never fabricates a result. */
export interface WelcomeEntryCapability {
  load(signal: AbortSignal): Promise<WelcomeSnapshot>
  run(action: Exclude<WelcomeAction, { type: 'leave' }>, snapshot: WelcomeSnapshot, signal: AbortSignal): Promise<WelcomeSnapshot>
  leave(snapshot: WelcomeSnapshot, signal: AbortSignal): Promise<void>
}

export function WelcomeEntry({ mode, returnHref, signInHref, browserLocale, preview, setupFailed }: {
  mode: WelcomeMode; returnHref: string; signInHref: string; browserLocale: UiLocale
  preview?: WelcomePreviewKind; setupFailed?: 'retry' | 'registration-open'
}) {
  const router = useRouter()
  const queryClient = useQueryClient()
  const [entryLocale] = useState(browserLocale)
  const { signIn, user } = useAuth()
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)
  const userId = user?.id
  const capability = useMemo(() => preview ? createWelcomePreviewCapability(mode, preview, entryLocale) : createWelcomeCapability(mode, entryLocale),
    // Both adapters hold per-visit state that must be discarded when the selected workspace changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mode, preview, entryLocale, workspaceId])
  const [snapshot, setSnapshot] = useState<WelcomeSnapshot | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const currentAction = useRef<AbortController | null>(null)
  const isSignedIn = useRef(false)
  isSignedIn.current = Boolean(userId)
  const messages = welcomeMessages(snapshot?.state.locale ?? entryLocale)
  const isLiveFoss = mode === 'foss' && !preview
  const ineligibleHref = isLiveFoss ? signInHref : returnHref

  useEffect(() => {
    if (isLiveFoss || !userId) return
    const syncWorkspace = () => {
      const current = getActiveWorkspaceId(userId)
      if (current === workspaceId) return
      currentAction.current?.abort()
      currentAction.current = null
      setSnapshot(null)
      setBusy(false)
      setUnavailable(false)
      setWorkspaceId(current)
    }
    syncWorkspace()
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, syncWorkspace)
    window.addEventListener('storage', syncWorkspace)
    return () => {
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, syncWorkspace)
      window.removeEventListener('storage', syncWorkspace)
    }
  }, [isLiveFoss, userId, workspaceId])

  useEffect(() => {
    const controller = new AbortController()
    void capability.load(controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (!result.access.eligible) {
        // Signing in the first account mounts this page anew, after setup has closed. The server then knows
        // the person and goes on with the next step. The sign-in page is only for somebody who is not signed in.
        if (isLiveFoss && isSignedIn.current) window.location.reload()
        else router.replace(ineligibleHref)
        return
      }
      setSnapshot(result)
    }).catch(() => {
      if (!controller.signal.aborted) setUnavailable(true)
    })
    return () => {
      controller.abort()
      currentAction.current?.abort()
    }
  }, [capability, ineligibleHref, isLiveFoss, loadAttempt, router])

  useEffect(() => {
    let current = true
    void snapshot?.rest?.then(next => {
      if (current) setSnapshot(shown => shown === snapshot ? next : shown)
    })
    return () => { current = false }
  }, [snapshot])

  async function run(action: WelcomeAction) {
    if (!snapshot || currentAction.current) return
    const controller = new AbortController()
    currentAction.current = controller
    setBusy(true)
    setUnavailable(false)
    try {
      if (action.type === 'leave') {
        await capability.leave(snapshot, controller.signal)
        if (!controller.signal.aborted) router.replace(returnHref)
      } else {
        const next = await capability.run(action, snapshot, controller.signal)
        if (controller.signal.aborted) return
        if (!next.access.eligible) {
          router.replace(ineligibleHref)
          return
        }
        if (preview) {
          setSnapshot(next)
          return
        }
        if (action.type === 'set-locale' && isUiLocale(action.locale)) {
          // Core stored it as the app language too. Drop what this visit loaded in the old one.
          writeLocaleCookie(action.locale)
          await queryClient.invalidateQueries({ queryKey: userPreferencesQueryKeys.all })
          router.refresh()
        }
        if (next.handoff === 'sign-in' && action.type === 'create-owner') {
          try {
            await runWithRequestDeadline({ timeoutMessage: 'LOGIN_TIMEOUT' }, ({ guard }) =>
              guard(signIn(action.email.trim().toLowerCase(), action.password)))
            if (!controller.signal.aborted) window.location.reload()
          } catch {
            // The account exists. The sign-in page says so and takes the same password.
            if (!controller.signal.aborted) window.location.replace(`${signInHref}&registered=true`)
          }
        } else if (next.handoff === 'reload') window.location.reload()
        else if (next.handoff === 'sign-in') window.location.replace(signInHref)
        else setSnapshot(next)
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      if (currentAction.current === controller) {
        currentAction.current = null
        if (!controller.signal.aborted) setBusy(false)
      }
    }
  }

  if (!snapshot) {
    return (
      <WelcomeScreen
        state={{ flow: mode, step: 'name', locale: entryLocale, turns: [], canLeave: false }}
        actions={{ run }}
        entryStatus={<>
          {unavailable ? <StateNotice
            kind="error"
            message={messages.unavailable}
            action={{ label: messages.retry, onAction: () => {
              setUnavailable(false)
              setLoadAttempt(attempt => attempt + 1)
            } }}
          /> : <ChatLeadIn />}
          {unavailable && !isLiveFoss && <Button asChild variant="secondary"><Link href={ineligibleHref}>{messages.leave}</Link></Button>}
        </>}
      />
    )
  }

  return (
    <WelcomeScreen
      state={{ ...snapshot.state, busy: snapshot.state.busy || busy }}
      actions={{ run, connectProvider: preview ? previewConnectProvider : undefined }}
      setupFailed={setupFailed}
      showUserInitials={Boolean(preview)}
    />
  )
}
