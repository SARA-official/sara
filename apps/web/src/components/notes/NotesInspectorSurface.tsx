'use client'

import type { ComponentProps, ReactNode } from 'react'
import { NotesInspector } from './NotesInspector'

type NotesInspectorSurfaceProps = {
  inspectorProps: Omit<ComponentProps<typeof NotesInspector>, 'children'>
  children: ReactNode
}

export function NotesInspectorSurface({ inspectorProps, children }: NotesInspectorSurfaceProps) {
  return (
    <NotesInspector {...inspectorProps}>
      <div className="nc-right" data-hidden={inspectorProps.showContext ? undefined : 'true'}>
        {children}
      </div>
    </NotesInspector>
  )
}
