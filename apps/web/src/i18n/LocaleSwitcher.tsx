'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useRouter } from 'next/navigation'
import { isUiLocale, type UiLocale } from './config'
import { readLocaleCookie, writeLocaleCookie } from '@/lib/locale-cookie'
import { useAuth } from '@/lib/supabase/auth-context'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import {
  Field,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  useToast,
} from '@/design-system'

export interface LocaleSwitcherProps {
  value?: UiLocale
  onLocaleChange?: (locale: UiLocale) => void
}

export function LocaleSwitcher({ value, onLocaleChange }: LocaleSwitcherProps) {
  const runtimeLocale = useLocale()
  const currentLocale = value ?? (isUiLocale(runtimeLocale) ? runtimeLocale : 'en')
  const { user } = useAuth()
  const router = useRouter()
  const t = useTranslations('settings.interfaceLanguage')
  const { toast } = useToast()
  const [pending, setPending] = useState(false)

  const changeLocale = async (candidate: string) => {
    if (!isUiLocale(candidate) || candidate === currentLocale || pending) return
    const previousLocale = readLocaleCookie() ?? currentLocale

    writeLocaleCookie(candidate)
    onLocaleChange?.(candidate)

    if (!user) {
      router.refresh()
      return
    }

    setPending(true)
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/user/preferences`, {
        method: 'PATCH',
        headers: await getAuthHeaders(),
        body: JSON.stringify({ ui_locale: candidate }),
      })

      if (response.ok || response.status === 401) {
        router.refresh()
        return
      }

      writeLocaleCookie(previousLocale)
      onLocaleChange?.(previousLocale)
      toast({
        variant: 'destructive',
        title: t('saveErrorTitle'),
        description: t('saveErrorDescription'),
      })
    } catch {
      writeLocaleCookie(previousLocale)
      onLocaleChange?.(previousLocale)
      toast({
        variant: 'destructive',
        title: t('saveErrorTitle'),
        description: t('saveErrorDescription'),
      })
    } finally {
      setPending(false)
    }
  }

  return (
    <Select
      value={currentLocale}
      onValueChange={(next) => void changeLocale(next)}
      disabled={pending}
    >
      <Field label={t('label')} description={t('description')}>
        <SelectTrigger id="interface-language" fill>
          <SelectValue />
        </SelectTrigger>
      </Field>
      <SelectContent>
        <SelectItem value="en">{t('options.en')}</SelectItem>
        <SelectItem value="de">{t('options.de')}</SelectItem>
      </SelectContent>
    </Select>
  )
}
