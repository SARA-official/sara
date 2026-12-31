'use client'

import type * as React from 'react'

import { Button } from '../Button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './DropdownMenu'

export interface DropdownMenuPreviewProps {
  usageGuidance: React.ReactNode
  triggerLabel: React.ReactNode
  menuLabel: React.ReactNode
  editLabel: React.ReactNode
  copyLabel: React.ReactNode
  copyDescription: string
  deleteLabel: React.ReactNode
}

export function DropdownMenuPreview({
  usageGuidance,
  triggerLabel,
  menuLabel,
  editLabel,
  copyLabel,
  copyDescription,
  deleteLabel,
}: DropdownMenuPreviewProps) {
  return (
    <div>
      <p>{usageGuidance}</p>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="secondary" data-preview="dropdown-menu-description">{triggerLabel}</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent width="md">
          <DropdownMenuLabel>{menuLabel}</DropdownMenuLabel>
          <DropdownMenuItem icon="action.edit">{editLabel}</DropdownMenuItem>
          <DropdownMenuItem icon="action.copy" description={copyDescription}>{copyLabel}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="danger" icon="action.delete">
            {deleteLabel}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" appearance="toolbar" trailingIcon="action.expand">
            {triggerLabel}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent density="compact" width="md" align="start">
          <DropdownMenuLabel>{menuLabel}</DropdownMenuLabel>
          <DropdownMenuItem icon="action.edit">{editLabel}</DropdownMenuItem>
          <DropdownMenuItem icon="action.copy">{copyLabel}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="danger" icon="action.delete">
            {deleteLabel}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
