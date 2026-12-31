'use client'

import * as React from 'react'

import { AppFramePreview } from '@/design-system/layout/AppFrame/AppFrame.preview'
import { CanvasLayoutPreview } from '@/design-system/layout/CanvasLayout/CanvasLayout.preview'
import { DocumentLayoutPreview } from '@/design-system/layout/DocumentLayout/DocumentLayout.preview'
import { SplitLayoutPreview } from '@/design-system/layout/SplitLayout/SplitLayout.preview'
import { WorkspaceLayoutPreview } from '@/design-system/layout/WorkspaceLayout/WorkspaceLayout.preview'

import styles from './design-system-preview.module.css'
import {
  getLayoutPreviewCopy,
  LAYOUT_PREVIEW_NAMES,
  type LayoutPreviewName,
} from './layout-preview-copy'
import type { PreviewCopy, PreviewLocale } from './preview-copy'
import { PreviewErrorBoundary } from './preview-error-boundary'

interface LayoutSectionsProps {
  locale: PreviewLocale
  longText: boolean
  previewCopy: PreviewCopy
}

export function LayoutSections({ locale, longText, previewCopy }: LayoutSectionsProps) {
  const [splitSecondaryOpen, setSplitSecondaryOpen] = React.useState(false)
  const copy = getLayoutPreviewCopy(locale, longText)

  const previews: Record<LayoutPreviewName, React.ReactNode> = {
    AppFrame: <AppFramePreview {...copy.appFrame} />,
    DocumentLayout: <DocumentLayoutPreview {...copy.document} />,
    WorkspaceLayout: <WorkspaceLayoutPreview {...copy.workspace} />,
    SplitLayout: (
      <>
        <button
          type="button"
          className={styles.layoutAction}
          data-layout-action="open-split-secondary"
          onClick={() => setSplitSecondaryOpen(true)}
        >
          {copy.split.openSecondaryLabel}
        </button>
        <SplitLayoutPreview
          copy={copy.split}
          secondaryOpen={splitSecondaryOpen}
          onSecondaryClose={() => setSplitSecondaryOpen(false)}
        />
      </>
    ),
    CanvasLayout: <CanvasLayoutPreview copy={copy.canvas} />,
  }

  return (
    <>
      <div className={styles.catalogueHeading}>
        <h2 id="layout-catalogue-title">{copy.catalogueTitle}</h2>
        <p>{copy.catalogueDescription}</p>
      </div>
      <div className={styles.layoutList}>
        {LAYOUT_PREVIEW_NAMES.map((name) => (
          <div key={name} className={styles.layoutSection} data-layout-section={name}>
            <div className={styles.sectionHeading}>
              <h3>{name}</h3>
              <p>{copy.sectionDescriptions[name]}</p>
            </div>
            <div className={styles.layoutCanvas}>
              <PreviewErrorBoundary
                sectionName={name}
                failureLabel={previewCopy.sectionFailed}
                retryLabel={previewCopy.retrySection}
                resetKey={`${locale}-${longText ? 'long' : 'normal'}-${name}`}
              >
                {previews[name]}
              </PreviewErrorBoundary>
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
