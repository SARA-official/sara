import { useTranslations } from 'next-intl'

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/design-system'
import type { LinkDraft } from './hooks/useNoteLinks'

const ENTITY_TYPES = [
  'contact',
  'company',
  'task',
  'project',
  'email_thread',
  'email_message',
  'calendar_event',
  'asset',
] as const
const LINK_TYPES = ['mention', 'related', 'source', 'attachment'] as const

type NoteLinkSelectsProps = {
  entityType: string
  linkType: LinkDraft['link_type']
  onEntityTypeChange: (value: string) => void
  onLinkTypeChange: (value: LinkDraft['link_type']) => void
}

/** What a new link points to and how it is meant; the same pair in the sidebar and in the phone sheet. */
export function NoteLinkSelects({
  entityType,
  linkType,
  onEntityTypeChange,
  onLinkTypeChange,
}: NoteLinkSelectsProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <div className="nc-link-selects">
      <Select value={entityType} onValueChange={onEntityTypeChange}>
        <SelectTrigger size="sm" fill aria-label={t('entityType')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {ENTITY_TYPES.map((value) => (
            <SelectItem key={value} value={value}>
              {t(`entityTypes.${value}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value={linkType}
        onValueChange={(value) => onLinkTypeChange(value as LinkDraft['link_type'])}
      >
        <SelectTrigger size="sm" fill aria-label={t('linkType')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {LINK_TYPES.map((value) => (
            <SelectItem key={value} value={value}>
              {t(`linkTypes.${value}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
