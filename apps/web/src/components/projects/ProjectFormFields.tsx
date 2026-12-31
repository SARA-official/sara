'use client'

import { useTranslations } from 'next-intl'

import {
  Alert,
  Field,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@/design-system'
import type { ProjectStatus } from '@/lib/api/projects'

import { PROJECT_STATUSES } from './project-status'
import styles from './projects.module.css'

export interface ProjectFormData {
  name: string
  description: string
  status: ProjectStatus
  start_date: string
  target_end_date: string
  actual_end_date: string
}

const DATES = [
  ['start_date', 'startDate'],
  ['target_end_date', 'targetEndDate'],
  ['actual_end_date', 'actualEndDate'],
] as const

/** The fields the add and the edit dialog share. */
export function ProjectFormFields({
  idPrefix,
  data,
  disabled,
  error,
  nameError,
  onChange,
}: {
  idPrefix: 'add' | 'edit'
  data: ProjectFormData
  disabled: boolean
  error: string | null
  nameError?: string
  onChange: (change: Partial<ProjectFormData>) => void
}) {
  const t = useTranslations('boards.projects')
  return (
    <>
      <Field label={t('form.name')} required requiredText={t('form.required')} error={nameError}>
        <Input
          id={`${idPrefix}-name`}
          value={data.name}
          onChange={(event) => onChange({ name: event.target.value })}
          disabled={disabled}
          placeholder={idPrefix === 'add' ? t('form.namePlaceholder') : undefined}
        />
      </Field>
      <Field label={t('form.description')}>
        <Textarea
          id={`${idPrefix}-description`}
          value={data.description}
          onChange={(event) => onChange({ description: event.target.value })}
          disabled={disabled}
          rows={3}
          placeholder={idPrefix === 'add' ? t('form.descriptionPlaceholder') : undefined}
        />
      </Field>
      <div className={styles.field}>
        <Label htmlFor={`${idPrefix}-status`}>{t('status.label')}</Label>
        <Select
          value={data.status}
          onValueChange={(status) => onChange({ status: status as ProjectStatus })}
          disabled={disabled}
        >
          <SelectTrigger id={`${idPrefix}-status`} fill>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PROJECT_STATUSES.map((status) => (
              <SelectItem key={status} value={status}>
                {t(`status.${status}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {DATES.map(([key, label]) => (
        <Field key={key} label={t(`form.${label}`)}>
          <Input
            id={`${idPrefix}-${key}`}
            type="date"
            value={data[key]}
            onChange={(event) => onChange({ [key]: event.target.value })}
            disabled={disabled}
          />
        </Field>
      ))}
      {error ? <Alert tone="danger" icon="status.danger" description={error} /> : null}
    </>
  )
}
