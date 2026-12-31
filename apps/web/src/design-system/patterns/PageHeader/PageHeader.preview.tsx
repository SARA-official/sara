import { Button } from '../../primitives/Button'

import { PageHeader } from './PageHeader'

export interface PageHeaderPreviewProps {
  title: string
  description: string
  actionLabel: string
  backLabel: string
}

/** Rendered as h2 here because the gallery page already owns the one h1. */
export function PageHeaderPreview({ title, description, actionLabel, backLabel }: PageHeaderPreviewProps) {
  return (
    <div style={{ display: 'grid', gap: 'var(--sara-space-6)' }}>
      <PageHeader as="h2" title={title} />
      <PageHeader as="h2" title={title} description={description} actions={<Button variant="primary">{actionLabel}</Button>} />
      <PageHeader
        as="h2"
        title={title}
        description={description}
        back={<Button variant="ghost" iconOnly icon="navigation.back" aria-label={backLabel} />}
        actions={
          <>
            <Button variant="secondary">{actionLabel}</Button>
            <Button variant="primary">{actionLabel}</Button>
          </>
        }
      />
    </div>
  )
}
