import { useState, type Dispatch, type SetStateAction } from 'react'

import { Badge, Button, Card, Input, ListRow, StateNotice } from '@/design-system'
import type { LinkableEntity, NoteDetail } from '@/lib/api/notes'
import { buildEntityHref } from './lib/note-links'
import type { LinkDraft, LinkEntityCache } from './hooks/useNoteLinks'
import { useTranslations } from 'next-intl'
import { NoteLinkSelects } from './NoteLinkSelects'

type LinkedEntitiesSectionProps = {
  selectedNote: NoteDetail | null
  sectionsLinks: boolean
  linkDraft: LinkDraft
  onLinkDraftChange: Dispatch<SetStateAction<LinkDraft>>
  advancedLinkMode: boolean
  onAdvancedLinkModeChange: (value: boolean) => void
  linkSearching: boolean
  linkResults: LinkableEntity[]
  showLinkResults: boolean
  onShowLinkResultsChange: (value: boolean) => void
  addingLink: boolean
  linkCache: LinkEntityCache
  onSelectLinkResult: (item: LinkableEntity) => void
  onAddLink: () => void
  onRemoveLink: (linkId: string) => void
  onNavigate: (href: string) => void
}

export function LinkedEntitiesSection({
  selectedNote,
  sectionsLinks,
  linkDraft,
  onLinkDraftChange,
  advancedLinkMode,
  onAdvancedLinkModeChange,
  linkSearching,
  linkResults,
  showLinkResults,
  onShowLinkResultsChange,
  addingLink,
  linkCache,
  onSelectLinkResult,
  onAddLink,
  onRemoveLink,
  onNavigate,
}: LinkedEntitiesSectionProps) {
  const t = useTranslations('navigation.notes.editor')
  const [composerOpen, setComposerOpen] = useState(false)
  const setLinkDraft = onLinkDraftChange
  const setAdvancedLinkMode = (value: boolean | ((previous: boolean) => boolean)) =>
    onAdvancedLinkModeChange(typeof value === 'function' ? value(advancedLinkMode) : value)
  const setShowLinkResults = (value: boolean | ((previous: boolean) => boolean)) =>
    onShowLinkResultsChange(typeof value === 'function' ? value(showLinkResults) : value)
  const handleSelectLinkResult = onSelectLinkResult
  const handleAddLink = onAddLink
  const handleRemoveLink = onRemoveLink

  if (!sectionsLinks) return null

  const typeName = (type: string) =>
    t.has(`entityTypes.${type}`) ? t(`entityTypes.${type}`) : type.replace(/_/g, ' ')

  return (
    <section className="nc-stack">
      <div>
        <h3 className="nc-eyebrow">{t('linkedEntities')}</h3>
        <div className="nc-link-toggle">
          <Button
            variant="ghost"
            size="sm"
            align="start"
            leadingIcon={composerOpen ? 'action.close' : 'action.create'}
            onClick={() => setComposerOpen((open) => !open)}
            aria-expanded={composerOpen}
          >
            {composerOpen ? t('close') : t('addLink')}
          </Button>
        </div>
      </div>

      {composerOpen && selectedNote && (
        <Card size="sm" className="nc-stack">
          <NoteLinkSelects
            entityType={linkDraft.entity_type}
            linkType={linkDraft.link_type}
            onEntityTypeChange={(value) =>
              setLinkDraft((prev) => ({
                ...prev,
                entity_type: value,
                search_text: '',
                entity_id: '',
              }))
            }
            onLinkTypeChange={(value) => setLinkDraft((prev) => ({ ...prev, link_type: value }))}
          />

          <div className="nc-link-search">
            <Input
              size="sm"
              value={linkDraft.search_text}
              onFocus={() => setShowLinkResults(true)}
              onBlur={() => {
                setTimeout(() => setShowLinkResults(false), 120)
              }}
              onChange={(event) =>
                setLinkDraft((prev) => ({
                  ...prev,
                  search_text: event.target.value,
                  entity_id: '',
                }))
              }
              placeholder={t('searchEntities')}
              aria-label={t('searchEntities')}
            />
            {showLinkResults && !advancedLinkMode && (
              <div className="nc-link-results">
                {linkSearching && (
                  <div className="nc-link-note">
                    <StateNotice kind="loading" message={t('searching')} />
                  </div>
                )}
                {!linkSearching && linkDraft.search_text.trim().length === 0 && (
                  <div className="nc-link-note">
                    <StateNotice
                      kind="empty"
                      message={t('typeToSearch', { type: typeName(linkDraft.entity_type) })}
                    />
                  </div>
                )}
                {!linkSearching &&
                  linkDraft.search_text.trim().length > 0 &&
                  linkResults.length === 0 && (
                    <div className="nc-link-note">
                      <StateNotice kind="filteredEmpty" message={t('noMatches')} />
                    </div>
                  )}
                {!linkSearching &&
                  linkResults.map((item) => (
                    <ListRow
                      key={`${item.entity_type}:${item.entity_id}`}
                      title={item.label}
                      meta={item.secondary || typeName(item.entity_type)}
                      onMouseDown={(event) => {
                        event.preventDefault()
                        handleSelectLinkResult(item)
                      }}
                      // On touch, blur fires before click and the 120ms close timer
                      // drops the dropdown before the tap lands. Preventing the default
                      // on touchstart stops the focus shift (and the synthesised mouse
                      // events), so the selection survives on mobile.
                      onTouchStart={(event) => {
                        event.preventDefault()
                        handleSelectLinkResult(item)
                      }}
                    />
                  ))}
              </div>
            )}
          </div>

          <div>
            <Button
              variant="ghost"
              appearance="link"
              size="xs"
              flush
              onClick={() => setAdvancedLinkMode((value) => !value)}
            >
              {advancedLinkMode ? t('hideAdvanced') : t('advanced')}
            </Button>
          </div>

          {advancedLinkMode && (
            <Input
              size="sm"
              value={linkDraft.entity_id}
              onChange={(event) =>
                setLinkDraft((prev) => ({
                  ...prev,
                  entity_id: event.target.value,
                }))
              }
              placeholder={t('manualUuid')}
              aria-label={t('manualUuid')}
            />
          )}

          <Button
            size="sm"
            variant="secondary"
            loading={addingLink}
            onClick={() => void handleAddLink()}
          >
            {t('addLink')}
          </Button>
        </Card>
      )}

      {selectedNote && selectedNote.links.length === 0 && (
        <StateNotice kind="empty" message={t('noLinksYet')} />
      )}
      {selectedNote?.links.map((link) => {
        const cached = linkCache[`${link.entity_type}:${link.entity_id}`]
        const label = cached?.label || link.entity_label || typeName(link.entity_type)
        const href = buildEntityHref(link.entity_type, link.entity_id)

        return (
          <Card key={link.id} size="xs" className="nc-entity">
            <Button
              variant="ghost"
              size="xs"
              align="start"
              onClick={() => {
                if (href) onNavigate(href)
              }}
              title={href ? t('openLinked') : t('noDirectRoute')}
            >
              {label}
            </Button>
            <Badge size="xs" icon={false}>
              {typeName(link.entity_type)}
            </Badge>
            <Button
              variant="ghost"
              size="xs"
              iconOnly
              icon="editor.unlink"
              onClick={() => void handleRemoveLink(link.id)}
              aria-label={t('removeLink')}
              title={t('removeLink')}
            />
          </Card>
        )
      })}
    </section>
  )
}
