'use client'

import { createContext, useContext } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayTime, formatRelative } from '@/i18n/formats'
import type { OrderProject, WorkMilestone } from '@/lib/api/work-orders'

import { useClock } from './first-paint'
import type { OrderGroup } from './order-states'
import type { ProjectUrl } from './project-url'

export type ProjectForm =
  | { kind: 'topic'; topicId?: string; parentId?: string }
  | { kind: 'milestone'; topicId: string; milestone?: WorkMilestone }
  | { kind: 'stand'; topicId: string; body: string; version: number }
  | { kind: 'order'; topicId?: string; milestoneId?: string; toInbox?: boolean }

export interface ProjectContextValue {
  project: OrderProject
  url: ProjectUrl
  href: (target: Partial<ProjectUrl>) => string
  go: (target: Partial<ProjectUrl>) => void
  openOrder: (orderId: string) => void
  openForm: (form: ProjectForm) => void
}
export const ProjectContext = createContext<ProjectContextValue | null>(null)
export function useProject(): ProjectContextValue {
  const value = useContext(ProjectContext)
  if (!value) throw new Error('useProject must be used inside ProjectScreen')
  return value
}

/** Is the reader the one who decides here? Core decides by itself; this only chooses the words. */
export const useIsOwner = () => useProject().project.mine !== false

/** Names of the columns. The one that waits for the release says whose it is to everybody else. */
export function useGroupLabel(): (group: OrderGroup) => string {
  const t = useTranslations('tasks.project')
  const { project } = useProject()
  const own = useIsOwner()
  return (group) => (group === 'accepted' && !own ? t('group.acceptedOf', { name: project.owner.name }) : t(`group.${group}`))
}

/** Dates of the project surfaces in the reader's language. */
export function useWorkDates() {
  const raw = useLocale()
  const locale = isUiLocale(raw) ? raw : DEFAULT_UI_LOCALE
  const now = useClock()
  return {
    date: (value: string) => formatDisplayDate(locale, value),
    /** The clock time today, the date with it on any other day. */
    since: (value: string) => {
      const day = formatDisplayDate(locale, value)
      return `${day === formatDisplayDate(locale, now()) ? '' : `${day}, `}${formatDisplayTime(locale, value)}`
    },
    /** Date and clock time, for a history. */
    stamp: (value: string) => `${formatDisplayDate(locale, value)}, ${formatDisplayTime(locale, value)}`,
    ago: (value: string, style: 'long' | 'short' = 'long') => {
      const minutes = Math.round((Date.parse(value) - now()) / 60_000)
      if (Math.abs(minutes) < 60) return formatRelative(locale, minutes, 'minute', style)
      if (Math.abs(minutes) < 60 * 24) return formatRelative(locale, Math.round(minutes / 60), 'hour', style)
      return Math.abs(minutes) < 60 * 24 * 14 ? formatRelative(locale, Math.round(minutes / 1440), 'day', style) : formatDisplayDate(locale, value)
    },
  }
}
