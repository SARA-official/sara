'use client'

import {
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { Button, SaraIcon } from '@/design-system'
import {
  PropertyActionSheet,
  type PropertyActionLabels,
  type PropertyRowLabelAction,
} from './PropertyActionSheet'
import styles from './PropertyRow.module.css'

export type { PropertyActionLabels, PropertyRowLabelAction } from './PropertyActionSheet'

export interface PropertyRowProps {
  propertyId: string
  /** A dependent row follows this property and shares its existing visibility/order choice. */
  groupWith?: string
  label: string
  labelId?: string
  icon?: ReactNode
  children: ReactNode
  /** The parent supplies its current viewport decision so the row opens the matching surface. */
  mobile?: boolean
  /** Only actions the current field and actor can perform are supplied. */
  labelActions?: readonly PropertyRowLabelAction[]
  labelActionLabels?: PropertyActionLabels
  onLabelAction?: (action: PropertyRowLabelAction, propertyId: string) => void
  /** Existing list state retained for the canonical parent visibility flow. */
  hidden?: boolean
  saving?: boolean
  onVisibilityChange?: (visible: boolean) => void
  reordering?: boolean
  dragging?: boolean
  onReorderPointerDown?: (event: ReactPointerEvent<HTMLButtonElement>, propertyId: string) => void
  onReorderKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>, propertyId: string) => void
}

/** Shared native, membership and schema field row; editors retain their canonical writers. */
export function PropertyRow({
  propertyId,
  groupWith,
  label,
  labelId,
  icon,
  children,
  mobile = false,
  labelActions = [],
  labelActionLabels,
  onLabelAction,
  hidden,
  saving,
  reordering = false,
  dragging = false,
  onReorderPointerDown,
  onReorderKeyDown,
}: PropertyRowProps) {
  const [sheetOpen, setSheetOpen] = useState(false)
  const labelContent = (
    <>
      <span className={styles.icon}>
        {icon ?? <SaraIcon decorative name="action.edit" size="xs" />}
      </span>
      <span className={styles.labelText} title={label}>
        {label}
      </span>
    </>
  )

  return (
    <div
      className={styles.row}
      data-property-id={propertyId}
      data-group-with={groupWith}
      data-hidden={hidden || undefined}
      data-reordering={reordering || undefined}
      data-dragging={dragging || undefined}
    >
      <dt className={styles.label} id={labelId}>
        {reordering ? (
          <span className={styles.reorderHandle}>
            <Button
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              aria-label={
                labelActionLabels?.grabber ? `${labelActionLabels.grabber} ${label}` : label
              }
              disabled={saving}
              hitArea="always"
              icon="action.drag"
              iconOnly
              onKeyDown={(event) => onReorderKeyDown?.(event, propertyId)}
              onPointerDown={(event) => onReorderPointerDown?.(event, propertyId)}
              size="sm"
              type="button"
              variant="ghost"
            />
          </span>
        ) : null}
        {labelActions.length > 0 && labelActionLabels && onLabelAction ? (
          <PropertyActionSheet
            mobile={mobile}
            propertyId={propertyId}
            label={label}
            actions={labelActions}
            labels={labelActionLabels}
            disabled={saving}
            open={sheetOpen}
            onOpenChange={setSheetOpen}
            onAction={onLabelAction}
            trigger={
              <button
                className={styles.labelTrigger}
                type="button"
                aria-haspopup="dialog"
                aria-expanded={sheetOpen}
                onClick={mobile ? () => setSheetOpen(true) : undefined}
              >
                {labelContent}
              </button>
            }
          />
        ) : (
          labelContent
        )}
      </dt>
      <dd className={styles.value}>{children}</dd>
    </div>
  )
}
