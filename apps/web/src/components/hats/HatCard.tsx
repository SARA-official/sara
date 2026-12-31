'use client'

import { Hat } from '@/types/hats'
import * as LucideIcons from 'lucide-react'
import { Badge, Button, Card } from '@/design-system'
import { hatColorKey } from './hat-colors'
import colors from './hat-colors.module.css'
import styles from './hats.module.css'
import { cn } from '@/lib/utils'

interface HatCardProps {
  hat: Hat
  onEdit: (hat: Hat) => void
  /** Its page is on the way. */
  opening?: boolean
  onSetDefault: (hat: Hat) => void
}

export function HatCard({ hat, opening, onEdit, onSetDefault }: HatCardProps) {
  // The icon name is data the user picked, so it cannot come from the semantic icon registry.
  const IconComponent = (LucideIcons as any)[hat.icon] || LucideIcons.Briefcase
  const linksCount = Array.isArray(hat.links) ? hat.links.length : 0
  const mandate = hat.mandate_completeness ?? 0
  const description =
    hat.description?.trim() ||
    'No description yet. Open this hat hub to define context, links, and enrichment.'

  return (
    <Card size="md">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0 flex-1 space-y-3">
          <div className="flex items-center gap-3">
            <div
              className={cn(styles.hatIcon, colors.color)}
              data-hat-color={hatColorKey(hat.color)}
            >
              <IconComponent aria-hidden="true" />
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className={styles.hatName}>{hat.name}</h3>
              {hat.is_default && (
                <Badge size="xs" tone="info" icon="action.favourite">
                  Default
                </Badge>
              )}
              <Badge size="xs" icon={false}>
                Order {hat.sort_order}
              </Badge>
              <Badge size="xs" icon="action.link">
                {linksCount} links
              </Badge>
              <Badge
                size="xs"
                tone={mandate >= 70 ? 'success' : mandate >= 40 ? 'warning' : 'danger'}
              >
                Mandate {mandate}%
              </Badge>
              {hat.autonomy_level && (
                <Badge size="xs" icon={false}>
                  {hat.autonomy_level}
                </Badge>
              )}
            </div>
          </div>

          <p className="line-clamp-2 text-sm text-sara-color-text-secondary">{description}</p>
          {hat.prompt_fragment?.trim() && (
            <p className="line-clamp-1 text-xs text-sara-color-text-muted">
              Prompt hint: {hat.prompt_fragment}
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 lg:justify-end">
          {!hat.is_default && (
            <Button
              variant="neutral"
              size="sm"
              leadingIcon="action.favourite"
              onClick={() => onSetDefault(hat)}
            >
              Set Default
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            trailingIcon="navigation.forward"
            loading={opening}
            onClick={() => onEdit(hat)}
          >
            Open Hub
          </Button>
        </div>
      </div>
    </Card>
  )
}
