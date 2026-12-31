'use client'

import { useTranslations } from 'next-intl'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { TodayPreparation, TodayPreparationUpdate } from '@sara/contracts'

import { Switch } from '@/design-system'
import { todayPreparationApi } from '@/lib/api/today-preparation'
import { toast } from '@/lib/toast'
import { InlineRow, SettingsGroup } from './shared/SettingsControls'
import { SettingsGroupSkeleton } from './shared/SettingsPageFrame'

const QUERY_KEY = ['settings', 'today-preparation'] as const

/**
 * For whom "Heute" is prepared in the background: every member with on and off, and the default for
 * whoever comes later. Guests and AI employees are never offered; Core leaves them out.
 */
export function TodayPreparationSettings() {
  const t = useTranslations('settings.todayPreparation')
  const client = useQueryClient()
  const setting = useQuery({ queryKey: QUERY_KEY, queryFn: todayPreparationApi.read, staleTime: 0, retry: false })
  const change = useMutation({
    mutationFn: (update: Omit<TodayPreparationUpdate, 'expected_revision'>) =>
      todayPreparationApi.update({ ...update, expected_revision: setting.data!.revision }),
    onSuccess: (next: TodayPreparation) => { client.setQueryData(QUERY_KEY, next) },
    onError: () => { toast.error({ title: t('failed') }); void client.invalidateQueries({ queryKey: QUERY_KEY }) },
  })

  // Members without the right to administer get no answer, and nothing to look at.
  if (setting.isError) return null
  return (
    <SettingsGroup wrapDescription title={t('title')} description={t('description')}>
      {setting.isPending ? <SettingsGroupSkeleton /> : (
        <>
          {setting.data.members.map((member) => (
            <Row
              key={member.user_id}
              label={member.name}
              hint={[member.test_account ? t('testAccount') : null, t(member.prepared ? 'on' : 'off')].filter(Boolean).join(' · ')}
              switchLabel={t('switch', { name: member.name })}
              checked={member.prepared}
              disabled={change.isPending}
              onChange={(on) => change.mutate({ members: { [member.user_id]: on } })}
            />
          ))}
          <Row
            label={t('newMembers.label')}
            hint={t('newMembers.hint')}
            switchLabel={t('newMembers.switch')}
            checked={setting.data.new_members}
            disabled={change.isPending}
            onChange={(on) => change.mutate({ new_members: on })}
          />
        </>
      )}
    </SettingsGroup>
  )
}

function Row({ label, hint, switchLabel, checked, disabled, onChange }: {
  label: string
  hint: string
  switchLabel: string
  checked: boolean
  disabled: boolean
  onChange: (on: boolean) => void
}) {
  return (
    <InlineRow label={label} hint={hint} wide={false}>
      <Switch aria-label={switchLabel} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </InlineRow>
  )
}
