'use client'

/**
 * Board / List / Timeline / Calendar as an icon-only segmented control. Every segment has the same
 * width, so nothing shifts when the layout changes, and an accessible name.
 */
import { useTranslations } from 'next-intl'

import { SegmentedControl, type SegmentedControlOption } from '@/design-system'
import type { IconName } from '@/design-system'

import { TASKS_LAYOUTS, type TasksLayout } from './layout'

const ICON: Readonly<Record<TasksLayout, IconName>> = {
  board: 'navigation.views',
  list: 'navigation.list',
  timeline: 'navigation.gantt',
  calendar: 'navigation.calendar',
}

export function LayoutSwitch({
  layout,
  onLayoutChange,
  layouts = TASKS_LAYOUTS,
}: {
  layout: TasksLayout
  onLayoutChange: (layout: TasksLayout) => void
  /** The layouts the host can draw; a layout it cannot draw is not offered. */
  layouts?: readonly TasksLayout[]
}) {
  const t = useTranslations('tasks')
  const options: SegmentedControlOption[] = layouts.map((key) => ({
    value: key,
    label: null,
    icon: ICON[key],
    ariaLabel: t(`toolbar.layout.${key}`),
    title: t(`toolbar.layout.${key}`),
  }))
  return (
    <SegmentedControl
      label={t('toolbar.layout.group')}
      onValueChange={(next) => {
        const key = layouts.find((entry) => entry === next)
        if (key) onLayoutChange(key)
      }}
      options={options}
      semantics="group"
      size="compact"
      value={layout}
    />
  )
}
