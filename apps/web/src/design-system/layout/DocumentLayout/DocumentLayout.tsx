'use client'

import * as React from 'react'

import type { RouteLayoutType } from '@sara/contracts'

import { useNestedScrollOwnerWarning } from '../AppFrame/layout-invariants'
import styles from './DocumentLayout.module.css'

export const DOCUMENT_LAYOUT_TYPE = 'document' satisfies RouteLayoutType

export interface DocumentLayoutProps {
  id?: string
  children?: React.ReactNode
  scrollRegionLabel: string
  stickyHeader?: React.ReactNode
  bottomBar?: React.ReactNode
}

export const DocumentLayout = React.forwardRef<HTMLDivElement, DocumentLayoutProps>(
  ({ children, scrollRegionLabel, stickyHeader, bottomBar, id }, ref) => {
    const rootRef = React.useRef<HTMLDivElement>(null)
    useNestedScrollOwnerWarning(rootRef, 'DocumentLayout')

    React.useImperativeHandle(ref, () => rootRef.current as HTMLDivElement)

    return (
      <div
        id={id}
        ref={rootRef}
        className={styles.root}
        data-has-bottom-bar={Boolean(bottomBar)}
        data-has-sticky-header={Boolean(stickyHeader)}
        data-sara-layout={DOCUMENT_LAYOUT_TYPE}
      >
        <section
          className={styles.scrollOwner}
          role="region"
          aria-label={scrollRegionLabel}
          tabIndex={0}
          data-sara-scroll-owner={DOCUMENT_LAYOUT_TYPE}
        >
          {stickyHeader ? <header className={styles.stickyHeader}>{stickyHeader}</header> : null}
          <div className={styles.content}>{children}</div>
          {bottomBar ? <footer className={styles.bottomBar}>{bottomBar}</footer> : null}
        </section>
      </div>
    )
  }
)
DocumentLayout.displayName = 'DocumentLayout'
