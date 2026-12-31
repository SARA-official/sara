'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import { Card, Skeleton, Switch } from '@/design-system'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'
import { useAuth } from '@/lib/supabase/auth-context'
import {
  useUserPreferencesQuery,
  userPreferencesQueryKeys,
  type UserPreferencesDocument,
} from '@/lib/user-preferences-query'
import styles from './AiSettings.module.css'

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Settings/SARA row for `additional_preferences.chat.streaming`; absent means on. */
export function ChatStreamingSetting() {
  const t = useTranslations('settings.saraPersonality.streaming')
  const { user, loading: authLoading } = useAuth()
  const userId = user?.id ?? null
  const queryClient = useQueryClient()
  const preferences = useUserPreferencesQuery(userId, !authLoading)
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)

  const additional = record(preferences.data?.additional_preferences) ?? {}
  const chat = record(additional.chat) ?? {}
  const enabled = chat.streaming !== false
  const ready = Boolean(userId) && preferences.isSuccess

  const setStreaming = async (next: boolean) => {
    if (!userId || saving) return
    const current =
      queryClient.getQueryData<UserPreferencesDocument>(userPreferencesQueryKeys.subject(userId)) ?? {}
    const currentAdditional = record(current.additional_preferences) ?? {}
    const currentChat = record(currentAdditional.chat) ?? {}
    const nextDocument: UserPreferencesDocument = {
      ...current,
      additional_preferences: {
        ...currentAdditional,
        chat: { ...currentChat, streaming: next },
      },
    }
    setSaving(true)
    setSaveFailed(false)
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/preferences`, {
        method: 'PATCH',
        body: JSON.stringify({ additional_preferences: nextDocument.additional_preferences }),
      })
      if (!response.ok) throw new Error('preferences-save-failed')
      queryClient.setQueryData(userPreferencesQueryKeys.subject(userId), nextDocument)
    } catch {
      setSaveFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card
      role="group"
      aria-labelledby="chat-streaming-label"
      aria-busy={preferences.isPending || saving}
    >
      <div className={styles.toggle}>
        <div className={styles.lines}>
          <label id="chat-streaming-label" htmlFor="chat-streaming" className={styles.name}>
            {t('label')}
          </label>
          <p id="chat-streaming-description" className={styles.help}>
            {t('description')}
          </p>
          {saveFailed && (
            <p role="alert" className={styles.help}>
              {t('saveFailed')}
            </p>
          )}
        </div>
        <div className={styles.switchSlot}>
          {preferences.isPending ? (
            <Skeleton size="sm" />
          ) : (
            <Switch
              flush
              id="chat-streaming"
              aria-labelledby="chat-streaming-label"
              aria-describedby="chat-streaming-description"
              checked={enabled}
              disabled={!ready || saving}
              loading={saving}
              onCheckedChange={(next) => void setStreaming(next)}
            />
          )}
        </div>
      </div>
    </Card>
  )
}
