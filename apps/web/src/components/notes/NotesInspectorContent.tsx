import type { Dispatch, SetStateAction } from 'react'
import { useTranslations } from 'next-intl'

import { SegmentedControl } from '@/design-system'

import type {
  LinkableEntity,
  NoteAiAction,
  NoteDetail,
  NoteStatus,
  NoteVersion,
} from '@/lib/api/notes'
import { SaraNoteActions } from './SaraNoteActions'
import { LinkedEntitiesSection } from './LinkedEntitiesSection'
import { NoteDetailsPanel } from './NoteDetailsPanel'
import { NoteVersionsPanel } from './NoteVersionsPanel'
import type { LinkDraft, LinkEntityCache } from './hooks/useNoteLinks'

export type InspectorSections = {
  links: boolean
  versions: boolean
  metadata: boolean
}

type NotesInspectorContentProps = {
  sections: InspectorSections
  onSectionsChange: (sections: InspectorSections) => void
  selectedNote: NoteDetail | null
  selectedNoteId: string | null
  aiBusy: boolean
  aiMenuOpen: boolean
  aiProgressLabel: string
  onToggleAiMenu: () => void
  onRunAiAction: (action: NoteAiAction) => void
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
  status: NoteStatus
  onStatusChange: (status: NoteStatus) => void
  currentVersion: string
  words: number
  characters: number
  charactersExcludingSpaces: number
  createdBy: string
  checkpointLabel: string
  onCheckpointLabelChange: (value: string) => void
  checkpointNote: string
  onCheckpointNoteChange: (value: string) => void
  creatingCheckpoint: boolean
  onCreateCheckpoint: () => void
  checkpointVersions: NoteVersion[]
  autoVersions: NoteVersion[]
  loadingMoreVersions: boolean
  onPreviewVersion: (version: NoteVersion) => void
  onRestoreVersion: (versionNumber: number) => void
  onLoadMoreVersions: () => void
}

export function NotesInspectorContent({
  sections,
  onSectionsChange,
  selectedNote,
  selectedNoteId,
  aiBusy,
  aiMenuOpen,
  aiProgressLabel,
  onToggleAiMenu,
  onRunAiAction,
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
  status,
  onStatusChange,
  currentVersion,
  words,
  characters,
  charactersExcludingSpaces,
  createdBy,
  checkpointLabel,
  onCheckpointLabelChange,
  checkpointNote,
  onCheckpointNoteChange,
  creatingCheckpoint,
  onCreateCheckpoint,
  checkpointVersions,
  autoVersions,
  loadingMoreVersions,
  onPreviewVersion,
  onRestoreVersion,
  onLoadMoreVersions,
}: NotesInspectorContentProps) {
  const t = useTranslations('navigation.notes.editor')
  const activeTab = sections.versions ? 'versions' : sections.metadata ? 'metadata' : 'sara'
  return (
    <>
      <div className="nc-tabbar">
        <SegmentedControl
          size="compact"
          semantics="group"
          label={t('tabs')}
          value={activeTab}
          onValueChange={(tab) =>
            onSectionsChange({
              links: tab === 'sara',
              metadata: tab === 'metadata',
              versions: tab === 'versions',
            })
          }
          options={[
            { value: 'sara', label: t('saraTab') },
            { value: 'metadata', label: t('details') },
            { value: 'versions', label: t('versions') },
          ]}
        />
      </div>
      <div className="nc-inspector-content">
        {!sections.metadata && !sections.versions && (
          <SaraNoteActions
            selectedNoteId={selectedNoteId}
            aiBusy={aiBusy}
            aiMenuOpen={aiMenuOpen}
            aiProgressLabel={aiProgressLabel}
            onToggleMenu={onToggleAiMenu}
            onRunAction={onRunAiAction}
          />
        )}
        <LinkedEntitiesSection
          selectedNote={selectedNote}
          sectionsLinks={sections.links}
          linkDraft={linkDraft}
          onLinkDraftChange={onLinkDraftChange}
          advancedLinkMode={advancedLinkMode}
          onAdvancedLinkModeChange={onAdvancedLinkModeChange}
          linkSearching={linkSearching}
          linkResults={linkResults}
          showLinkResults={showLinkResults}
          onShowLinkResultsChange={onShowLinkResultsChange}
          addingLink={addingLink}
          linkCache={linkCache}
          onSelectLinkResult={onSelectLinkResult}
          onAddLink={onAddLink}
          onRemoveLink={onRemoveLink}
          onNavigate={onNavigate}
        />
        <NoteDetailsPanel
          visible={sections.metadata}
          selectedNote={selectedNote}
          status={status}
          onStatusChange={onStatusChange}
          currentVersion={currentVersion}
          words={words}
          characters={characters}
          charactersExcludingSpaces={charactersExcludingSpaces}
          createdBy={createdBy}
        />
        <NoteVersionsPanel
          visible={sections.versions}
          selectedNote={selectedNote}
          checkpointLabel={checkpointLabel}
          onCheckpointLabelChange={onCheckpointLabelChange}
          checkpointNote={checkpointNote}
          onCheckpointNoteChange={onCheckpointNoteChange}
          creatingCheckpoint={creatingCheckpoint}
          onCreateCheckpoint={onCreateCheckpoint}
          checkpointVersions={checkpointVersions}
          autoVersions={autoVersions}
          loadingMoreVersions={loadingMoreVersions}
          onPreviewVersion={onPreviewVersion}
          onRestoreVersion={onRestoreVersion}
          onLoadMoreVersions={onLoadMoreVersions}
        />
      </div>
    </>
  )
}
