'use client'

import * as React from 'react'
import type { ReactNode } from 'react'

import { Button } from '../../primitives/Button'
import {
  GlobalNavigation,
  type GlobalNavigationContextItem,
  type GlobalNavigationCopy,
} from './GlobalNavigation'
import styles from './GlobalNavigation.module.css'

export interface GlobalNavigationPreviewProps {
  copy: GlobalNavigationCopy
  fullVariantLabel: string
  subsetVariantLabel: string
  subsetNavigationLabel: string
  workspaceName: string
  hatContext: ReactNode
  contextItems: readonly GlobalNavigationContextItem[]
}

export function GlobalNavigationPreview({
  copy,
  fullVariantLabel,
  subsetVariantLabel,
  subsetNavigationLabel,
  workspaceName,
  hatContext,
  contextItems,
}: GlobalNavigationPreviewProps) {
  const [variant, setVariant] = React.useState<'full' | 'subset'>('full')

  return (
    <div className={styles.previewFrame}>
      <Button
        type="button"
        variant="secondary"
        size="md"
        aria-pressed={variant === 'subset'}
        data-navigation-action={
          variant === 'full' ? 'show-subset-navigation-variant' : 'show-full-navigation-variant'
        }
        onClick={() => setVariant((current) => (current === 'full' ? 'subset' : 'full'))}
      >
        {subsetVariantLabel}
      </Button>
      <section
        aria-label={variant === 'full' ? fullVariantLabel : subsetVariantLabel}
        data-navigation-preview-variant={variant}
      >
        {variant === 'full' ? (
          <GlobalNavigation
            copy={copy}
            activeModule="tasks"
            visibleAreas={['ask', 'today', 'work', 'relations', 'knowledge']}
            areaCounts={{ today: 2, work: 12 }}
            workspace={{ name: workspaceName, onSwitch: () => undefined }}
            hatContext={hatContext}
            contextItems={contextItems}
            onContextCollapsedChange={() => undefined}
            onContextMenu={() => undefined}
          />
        ) : (
          <GlobalNavigation
            copy={{ ...copy, navigationLabel: subsetNavigationLabel }}
            activeModule="notes"
            visibleAreas={['today', 'work', 'knowledge']}
            contextItems={contextItems.slice(0, 1)}
          />
        )}
      </section>
    </div>
  )
}
