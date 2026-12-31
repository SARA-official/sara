'use client'

import { useCallback, useEffect, useState } from 'react'
import type { ContactColumns } from './ContactRow'

/**
 * Column widths are a per-viewer convenience: remembered in this browser, separately for the
 * details and the relationship column sets, and never sent to Core. A column nobody resized keeps
 * its designed default, so the list looks as designed until someone asks for otherwise.
 */
export type ResizableColumn = 'name' | 'email' | 'phone' | 'org' | 'flow' | 'work'
export type ColumnWidths = Partial<Record<ResizableColumn, number>>

export const RESIZABLE_COLUMNS: Record<ContactColumns, readonly ResizableColumn[]> = {
  details: ['name', 'email', 'phone', 'org'],
  relationships: ['name', 'flow', 'work'],
}
export const MIN_COLUMN_WIDTH = 110
export const MAX_COLUMN_WIDTH = 720

const STORAGE_KEY = 'sara.contacts.columnWidths.v1'

export function clampWidth(value: number): number {
  return Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, value)))
}

function sanitize(input: unknown): Record<ContactColumns, ColumnWidths> {
  const result: Record<ContactColumns, ColumnWidths> = { details: {}, relationships: {} }
  if (!input || typeof input !== 'object') return result
  for (const mode of ['details', 'relationships'] as const) {
    const stored = (input as Record<string, unknown>)[mode]
    if (!stored || typeof stored !== 'object') continue
    for (const column of RESIZABLE_COLUMNS[mode]) {
      const value = (stored as Record<string, unknown>)[column]
      if (typeof value === 'number' && Number.isFinite(value))
        result[mode][column] = clampWidth(value)
    }
  }
  return result
}

function read(): Record<ContactColumns, ColumnWidths> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    return sanitize(raw ? JSON.parse(raw) : null)
  } catch {
    return { details: {}, relationships: {} }
  }
}

function write(value: Record<ContactColumns, ColumnWidths>) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
  } catch {
    // Private windows and blocked storage still resize; the width just is not remembered.
  }
}

/** The CSS custom property a column's width override is written to. */
export function columnVariable(column: ResizableColumn): `--contacts-col-${ResizableColumn}` {
  return `--contacts-col-${column}`
}

export function useColumnWidths(mode: ContactColumns) {
  const [all, setAll] = useState<Record<ContactColumns, ColumnWidths>>({
    details: {},
    relationships: {},
  })
  useEffect(() => setAll(read()), [])

  const setWidth = useCallback(
    (column: ResizableColumn, width: number | null) => {
      setAll((current) => {
        const nextMode = { ...current[mode] }
        if (width === null) delete nextMode[column]
        else nextMode[column] = clampWidth(width)
        const next = { ...current, [mode]: nextMode }
        write(next)
        return next
      })
    },
    [mode]
  )

  return { widths: all[mode], setWidth }
}
