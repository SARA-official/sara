'use client'

import { Button, Input, ListRow, StateNotice } from '@/design-system'
import type { LinkableEntity, NoteDetail } from '@/lib/api/notes'
import type { LinkDraft, LinkEntityCache } from './hooks/useNoteLinks'
import type { TouchEventHandler } from 'react'
import { useTranslations } from 'next-intl'
import { NoteLinkSelects } from './NoteLinkSelects'
import { NotesPhoneSheet } from './NotesPhoneSheet'

type MobileLinksSurfaceProps = {
  selectedNote: NoteDetail | null
  selectedNoteId: string | null
  linkDraft: LinkDraft
  linkResults: LinkableEntity[]
  linkCache: LinkEntityCache
  linkSearching: boolean
  addingLink: boolean
  aiBusy: boolean
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: TouchEventHandler<HTMLElement>
  onClose: () => void
  onAiHelp: () => void
  onDraftChange: (patch: Partial<LinkDraft>) => void
  onSelectResult: (item: LinkableEntity) => void
  onAddLink: () => void
  onRemoveLink: (linkId: string) => void
}

export function MobileLinksSurface({
  selectedNote,
  selectedNoteId,
  linkDraft,
  linkResults,
  linkCache,
  linkSearching,
  addingLink,
  aiBusy,
  onTouchStart,
  onTouchEnd,
  onClose,
  onAiHelp,
  onDraftChange,
  onSelectResult,
  onAddLink,
  onRemoveLink,
}: MobileLinksSurfaceProps) {
  const t = useTranslations('navigation.notes.editor')
  const typeName = (type: string) =>
    t.has(`entityTypes.${type}`) ? t(`entityTypes.${type}`) : type.replace(/_/g, ' ')
  return (
    <NotesPhoneSheet
      title={t('linkedEntities')}
      closeLabel={t('closeLinks')}
      onClose={onClose}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      <Button
        variant="neutral"
        leadingIcon="entity.aiModel"
        onClick={onAiHelp}
        disabled={aiBusy || !selectedNoteId}
      >
        {aiBusy ? t('aiBusy') : t('aiHelp')}
      </Button>
      <NoteLinkSelects
        entityType={linkDraft.entity_type}
        linkType={linkDraft.link_type}
        onEntityTypeChange={(value) =>
          onDraftChange({ entity_type: value, search_text: '', entity_id: '' })
        }
        onLinkTypeChange={(value) => onDraftChange({ link_type: value })}
      />
      <Input
        value={linkDraft.search_text}
        onChange={(event) => onDraftChange({ search_text: event.target.value, entity_id: '' })}
        placeholder={t('searchEntities')}
        aria-label={t('searchEntities')}
      />
      <div className="nc-sheet-results">
        {linkSearching && (
          <div className="nc-link-note">
            <StateNotice kind="loading" message={t('searching')} />
          </div>
        )}
        {!linkSearching && linkResults.length === 0 && (
          <div className="nc-link-note">
            <StateNotice kind="empty" message={t('noResults')} />
          </div>
        )}
        {!linkSearching &&
          linkResults.map((item) => (
            <ListRow
              key={`${item.entity_type}:${item.entity_id}`}
              title={item.label}
              meta={item.secondary || typeName(item.entity_type)}
              onClick={() => onSelectResult(item)}
            />
          ))}
      </div>
      <Button variant="secondary" loading={addingLink} onClick={onAddLink}>
        {t('addLink')}
      </Button>
      {selectedNote?.links.length ? (
        <div className="nc-chips">
          {selectedNote.links.map((link) => {
            const cached = linkCache[`${link.entity_type}:${link.entity_id}`]
            return (
              <Button
                key={link.id}
                variant="neutral"
                size="sm"
                shape="pill"
                trailingIcon="editor.unlink"
                onClick={() => onRemoveLink(link.id)}
                title={t('removeLink')}
              >
                {cached?.label || link.entity_label || typeName(link.entity_type)}
              </Button>
            )
          })}
        </div>
      ) : (
        <StateNotice kind="empty" message={t('noLinkedEntities')} />
      )}
    </NotesPhoneSheet>
  )
}
