'use client'

/**
 * The Display popover (boards v7, spec 6).
 *
 * Props (controlled, no internal state):
 * - `density` / `onDensityChange`: compact, standard or detailed.
 * - `properties` / `onPropertyToggle`: the card properties the board can show, each on or off.
 *   The caller lists only properties whose data the task card actually has.
 * - `onManageFields`: the "Manage fields" action (Settings, Fields). Absent: the action is not drawn.
 * - `extra`: more rows for the same popover, e.g. the board-wide Test mode switch the toolbar owns.
 * - `disabled`: disables the trigger.
 */

import { useId, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import {
  Button,
  PendingSlot,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
  Switch,
} from '@/design-system'

import { ToolbarControl } from '../ToolbarControl'
import styles from './popovers.module.css'

export type TasksDensity = 'compact' | 'standard' | 'detailed'

export const TASKS_DENSITIES: readonly TasksDensity[] = ['compact', 'standard', 'detailed']

export interface TasksDisplayProperty {
  key: string
  /** Already translated. */
  label: string
  on: boolean
}

export interface TasksDisplayMenuProps {
  density: TasksDensity
  onDensityChange: (density: TasksDensity) => void
  properties: readonly TasksDisplayProperty[]
  onPropertyToggle: (key: string, on: boolean) => void
  onManageFields?: () => void
  extra?: ReactNode
  disabled?: boolean
}

function isDensity(value: string): value is TasksDensity {
  return TASKS_DENSITIES.indexOf(value as TasksDensity) >= 0
}

export function TasksDisplayMenu({
  density,
  onDensityChange,
  properties,
  onPropertyToggle,
  onManageFields,
  extra,
  disabled,
}: TasksDisplayMenuProps) {
  const t = useTranslations('tasks')
  const id = useId()
  const label = t('toolbar.display')

  return (
    <Popover>
      <PopoverTrigger asChild>
        <ToolbarControl disabled={disabled} icon="action.display" label={label} />
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={label} collisionPadding={16} inset="compact" sideOffset={6} width="md">
        <div className={styles.displayBody}>
          <div className={styles.densitySection}>
            <p aria-hidden="true" className={styles.sectionTitle}>
              {t('toolbar.displayMenu.density')}
            </p>
            <SegmentedControl
              fullWidth
              label={t('toolbar.displayMenu.density')}
              onValueChange={(value) => {
                if (isDensity(value)) onDensityChange(value)
              }}
              options={TASKS_DENSITIES.map((key) => ({
                label: t(`toolbar.displayMenu.densities.${key}`),
                value: key,
              }))}
              size="compact"
              value={density}
            />
          </div>

          <p aria-hidden="true" className={`${styles.sectionTitle} ${styles.dividedTitle}`}>
            {t('toolbar.displayMenu.properties')}
          </p>
          {properties.length > 0 ? (
            properties.map((property) => {
              const switchId = `${id}-${property.key}`
              return (
                <label className={styles.propertyRow} htmlFor={switchId} key={property.key}>
                  <span className={styles.rowLabel}>{property.label}</span>
                  <Switch
                    flush
                    checked={property.on}
                    id={switchId}
                    onCheckedChange={(on) => onPropertyToggle(property.key, on)}
                  />
                </label>
              )
            })
          ) : (
            /* Core stores no per-board card properties yet: the list is drawn as pending data. */
            <div className={styles.pendingBlock}>
              <PendingSlot variant="quiet" label={t('toolbar.displayMenu.propertiesPending')} />
            </div>
          )}

          {extra}

          {onManageFields ? (
            <div className={styles.manageRow}>
              <Button
                align="start"
                appearance="link"
                leadingIcon="navigation.settings"
                onClick={onManageFields}
                size="compact"
                trailingIcon="navigation.chevronRight"
                variant="ghost"
              >
                {t('toolbar.board.manageFields')}
              </Button>
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}
