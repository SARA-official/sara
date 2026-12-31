'use client'

import type { ReactNode } from 'react'

import { GlobalNavigationPreview } from '@/design-system/layout/GlobalNavigation/GlobalNavigation.preview'
import { MobileNavigationPreview } from '@/design-system/layout/MobileNavigation/MobileNavigation.preview'
import { MobileDrawerPreview } from '@/design-system/patterns/MobileDrawer/MobileDrawer.preview'
import { MobileSelectSheetPreview } from '@/design-system/patterns/MobileSelectSheet/MobileSelectSheet.preview'
import { HeaderIconButtonPreview, TopHeaderPreview } from '@/design-system/layout/TopHeader/TopHeader.preview'

import styles from './design-system-preview.module.css'
import {
  getNavigationPreviewCopy,
  NAVIGATION_PREVIEW_NAMES,
  type NavigationPreviewName,
} from './navigation-preview-copy'
import type { PreviewCopy, PreviewLocale } from './preview-copy'
import { PreviewErrorBoundary } from './preview-error-boundary'

interface NavigationSectionsProps {
  locale: PreviewLocale
  longText: boolean
  previewCopy: PreviewCopy
}

export function NavigationSections({ locale, longText, previewCopy }: NavigationSectionsProps) {
  const copy = getNavigationPreviewCopy(locale, longText)

  const previews: Record<NavigationPreviewName, ReactNode> = {
    GlobalNavigation: (
      <GlobalNavigationPreview
        {...copy.globalNavigation}
        hatContext={<span>{copy.globalNavigation.hatContextLabel}</span>}
      />
    ),
    TopHeader: (
      <TopHeaderPreview
        {...copy.topHeader}
        activityPortrait={
          <span aria-label={copy.topHeader.portraitLabel} role="img">
            S
          </span>
        }
      />
    ),
    MobileNavigation: <MobileNavigationPreview {...copy.mobileNavigation} />,
    MobileDrawer: <MobileDrawerPreview {...copy.drawerExample} {...copy.mobileDrawer} />,
  }

  return (
    <>
      <div className={styles.catalogueHeading}>
        <h2 id="navigation-catalogue-title">{copy.catalogueTitle}</h2>
        <p>{copy.catalogueDescription}</p>
      </div>
      <section className={styles.layoutSection} data-navigation-section="HeaderIconButton" aria-labelledby="header-icon-button-preview">
        <div className={styles.sectionHeading}>
          <h3 id="header-icon-button-preview">HeaderIconButton</h3>
        </div>
        <HeaderIconButtonPreview label={copy.topHeader.copy.search} />
      </section>
      <section className={styles.layoutSection} data-navigation-section="MobileSelectSheet" aria-labelledby="mobile-select-sheet-preview">
        <div className={styles.sectionHeading}><h3 id="mobile-select-sheet-preview">MobileSelectSheet</h3></div>
        <MobileSelectSheetPreview {...copy.mobileSelectSheet} closeLabel={copy.drawerExample.closeLabel} resizeLabel={copy.mobileDrawer.resizeLabel}
          pointLabels={copy.mobileDrawer.pointLabels} />
      </section>
      <div className={styles.layoutList}>
        {NAVIGATION_PREVIEW_NAMES.map((name) => (
          <div key={name} className={styles.layoutSection} data-navigation-section={name}>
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
                <div
                  className={styles.navigationPreviewViewport}
                  data-navigation-preview-viewport={name}
                >
                  {previews[name]}
                </div>
              </PreviewErrorBoundary>
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
