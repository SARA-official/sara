'use client'

import type { ReactElement } from 'react'
import { Button, MobileDrawer, Popover, PopoverContent, PopoverTrigger } from '@/design-system'
import type { IconName } from '@/design-system'
import styles from './PropertyActionSheet.module.css'

export type PropertyRowLabelAction =
  | 'rename'
  | 'edit'
  | 'visibility'
  | 'duplicate'
  | 'delete'
  | 'reorder'

export interface PropertyActionLabels {
  rename: string
  edit: string
  visibility: string
  duplicate: string
  delete: string
  reorder: string
  close: string
  grabber: string
}

const actionGroups: readonly (readonly PropertyRowLabelAction[])[] = [
  ['rename', 'edit'],
  ['visibility', 'duplicate'],
  ['delete'],
  ['reorder'],
]

const actionIcons: Readonly<Record<PropertyRowLabelAction, IconName>> = {
  rename: 'action.edit',
  edit: 'action.edit',
  visibility: 'action.showContext',
  duplicate: 'action.copy',
  delete: 'action.delete',
  reorder: 'action.sort',
}

export interface PropertyActionSheetProps {
  mobile: boolean
  propertyId: string
  label: string
  actions: readonly PropertyRowLabelAction[]
  labels: PropertyActionLabels
  disabled?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onAction: (action: PropertyRowLabelAction, propertyId: string) => void
  trigger: ReactElement
}

/** One presentation surface for property-label actions; action ownership stays with the parent. */
export function PropertyActionSheet({
  mobile,
  propertyId,
  label,
  actions,
  labels,
  disabled = false,
  open,
  onOpenChange,
  onAction,
  trigger,
}: PropertyActionSheetProps) {
  const actionSet = new Set(actions)
  const content = (
    <div className={styles.groups}>
      {actionGroups.map((group, index) => {
        const available = group.filter((action) => actionSet.has(action))
        if (available.length === 0) return null
        return (
          <div className={styles.group} key={index}>
            {available.map((action) => (
              <Button
                key={action}
                align="start"
                disabled={disabled}
                disabledLook="dimmed"
                leadingIcon={actionIcons[action]}
                onClick={() => {
                  onOpenChange(false)
                  onAction(action, propertyId)
                }}
                size="md"
                tone={action === 'delete' ? 'alert' : undefined}
                trailingIcon={action === 'visibility' ? 'action.expand' : undefined}
                type="button"
                variant="ghost"
              >
                {labels[action]}
              </Button>
            ))}
          </div>
        )
      })}
    </div>
  )

  if (mobile) {
    return (
      <>
        {trigger}
        <MobileDrawer
          open={open}
          onOpenChange={onOpenChange}
          title={label}
          closeLabel={labels.close}
          fit="content"
        >
          {content}
        </MobileDrawer>
      </>
    )
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="start" side="bottom" sideOffset={6} inset="compact" width="xs">
        <h2 className={styles.fullTitle}>{label}</h2>
        {content}
      </PopoverContent>
    </Popover>
  )
}
