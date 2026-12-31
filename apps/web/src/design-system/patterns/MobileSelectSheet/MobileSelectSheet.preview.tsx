'use client'

import * as React from 'react'

import { Button } from '../../primitives/Button'
import type { DrawerPoint } from '../DrawerHandle'
import { MobileSelectSheet, type MobileSelectSheetGroup } from './MobileSelectSheet'

export interface MobileSelectSheetPreviewProps {
  openLabel: string
  title: string
  groups: readonly MobileSelectSheetGroup[]
  actionLabels: { all: string; create: string }
  searchLabel: string
  searchPlaceholder: string
  clearLabel: string
  closeLabel: string
  emptyLabel: string
  resizeLabel: string
  pointLabels: Record<DrawerPoint, string>
}

/** Synthetic picker: two groups with counts, the first option selected, two quiet actions. */
export function MobileSelectSheetPreview({ openLabel, actionLabels, groups, ...copy }: MobileSelectSheetPreviewProps) {
  const [open, setOpen] = React.useState(false)
  const [selectedId, setSelectedId] = React.useState<string | null>(groups[0]?.options[0]?.id ?? null)
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>{openLabel}</Button>
      <MobileSelectSheet
        {...copy}
        open={open}
        onOpenChange={setOpen}
        groups={groups}
        selectedId={selectedId}
        onSelect={(option) => setSelectedId(option.id)}
        actions={[
          { id: 'all', label: actionLabels.all, icon: 'navigation.views', onSelect: () => undefined },
          { id: 'create', label: actionLabels.create, icon: 'action.create', onSelect: () => undefined },
        ]}
      />
    </>
  )
}
