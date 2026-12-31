'use client'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Card,
  SegmentedControl,
  StateNotice,
} from '@/design-system'
import { NotesPhoneSheet } from './NotesPhoneSheet'
import { formatDate } from './lib/note-formatting'
import type { NoteDetail } from '@/lib/api/notes'
import type { TouchEventHandler } from 'react'
import { useTranslations } from 'next-intl'

type MobileContextSurfaceProps = {
  selectedNote: NoteDetail | null
  statusDraft: NoteDetail['status']
  onStatusChange: (status: NoteDetail['status']) => void
  words: number
  characters: number
  createdBy: string
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: TouchEventHandler<HTMLElement>
  onClose: () => void
  onCreateCheckpoint: () => void
  versionsExpanded: boolean
  onToggleVersions: () => void
  loadingMoreVersions: boolean
  onPreviewVersion: (version: NoteDetail['versions'][number]) => void
  onRestoreVersion: (versionNumber: number) => void
  onLoadMoreVersions: () => void
}

export function MobileContextSurface({
  selectedNote,
  statusDraft,
  onStatusChange,
  words,
  characters,
  createdBy,
  onTouchStart,
  onTouchEnd,
  onClose,
  onCreateCheckpoint,
  versionsExpanded,
  onToggleVersions,
  loadingMoreVersions,
  onPreviewVersion,
  onRestoreVersion,
  onLoadMoreVersions,
}: MobileContextSurfaceProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <NotesPhoneSheet
      title={t('details')}
      closeLabel={t('closeDetails')}
      onClose={onClose}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      {selectedNote ? (
        <>
          <div className="nc-rows">
            <p className="nc-eyebrow">{t('status')}</p>
            <SegmentedControl
              label={t('status')}
              fullWidth
              semantics="group"
              value={statusDraft}
              onValueChange={(value) => onStatusChange(value as NoteDetail['status'])}
              options={[
                { value: 'active', label: t('statusActive') },
                { value: 'archived', label: t('statusArchived') },
              ]}
            />
          </div>

          <div className="nc-facts">
            <p>{t('createdAt', { date: formatDate(selectedNote.created_at) })}</p>
            <p>{t('updatedAt', { date: formatDate(selectedNote.updated_at) })}</p>
            <p>{t('words', { value: words })}</p>
            <p>{t('characters', { value: characters })}</p>
            <p>{t('author', { value: createdBy })}</p>
          </div>

          <Button variant="secondary" onClick={onCreateCheckpoint}>
            {t('createCheckpoint')}
          </Button>

          <Accordion
            type="single"
            collapsible
            variant="plain"
            value={versionsExpanded ? 'versions' : ''}
            onValueChange={onToggleVersions}
          >
            <AccordionItem value="versions">
              <AccordionTrigger>{t('versions')}</AccordionTrigger>
              <AccordionContent contentClassName="nc-stack">
                {selectedNote.versions.length === 0 && (
                  <StateNotice kind="empty" message={t('noVersions')} />
                )}
                {selectedNote.versions.map((version) => (
                  <Card key={version.id} size="sm" className="nc-stack">
                    <div className="nc-version-head">
                      <span className="nc-strong">
                        {version.is_checkpoint
                          ? version.checkpoint_label ||
                            t('checkpointVersion', { number: version.version_number })
                          : t('versionNumber', { number: version.version_number })}
                      </span>
                      <span className="nc-hint">{formatDate(version.created_at)}</span>
                    </div>
                    <div className="nc-button-row">
                      <Button variant="neutral" size="sm" onClick={() => onPreviewVersion(version)}>
                        {t('previewTitle')}
                      </Button>
                      <Button
                        variant="neutral"
                        size="sm"
                        onClick={() => onRestoreVersion(version.version_number)}
                      >
                        {t('restore')}
                      </Button>
                    </div>
                  </Card>
                ))}
                {(selectedNote.version_total ?? selectedNote.versions.length) >
                  selectedNote.versions.length && (
                  <Button
                    variant="ghost"
                    loading={loadingMoreVersions}
                    onClick={onLoadMoreVersions}
                  >
                    {t('loadOlderVersions')}
                  </Button>
                )}
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </>
      ) : (
        <StateNotice kind="empty" message={t('noNoteSelected')} />
      )}
    </NotesPhoneSheet>
  )
}
