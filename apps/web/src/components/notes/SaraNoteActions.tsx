import { Button, Card, SaraIcon, StateNotice } from '@/design-system'
import type { NoteAiAction } from '@/lib/api/notes'
import { useTranslations } from 'next-intl'

type SaraNoteActionsProps = {
  selectedNoteId: string | null
  aiBusy: boolean
  aiMenuOpen: boolean
  aiProgressLabel: string
  onToggleMenu: () => void
  onRunAction: (action: NoteAiAction) => void
}

export function SaraNoteActions({
  selectedNoteId,
  aiBusy,
  aiMenuOpen,
  aiProgressLabel,
  onToggleMenu,
  onRunAction,
}: SaraNoteActionsProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <Card size="sm" role="group" aria-label={t('saraForNote')} className="nc-stack">
      <div className="nc-sara-intro">
        <span className="nc-sara-icon">
          <SaraIcon name="entity.aiModel" size="sm" decorative />
        </span>
        <div>
          <p className="nc-strong">{t('saraForNote')}</p>
          <p className="nc-hint">{t('saraForNoteHint')}</p>
        </div>
      </div>
      <Button
        variant="neutral"
        size="sm"
        align="start"
        leadingIcon="entity.aiModel"
        onClick={onToggleMenu}
        aria-expanded={aiMenuOpen}
        disabled={aiBusy || !selectedNoteId}
      >
        {aiBusy ? t('aiBusy') : t('aiHelp')}
      </Button>
      {aiBusy && <StateNotice kind="loading" message={aiProgressLabel} />}
      {aiMenuOpen && (
        <div className="nc-rows">
          {(
            [
              ['structure', t('aiStructure')],
              ['rewrite', t('aiRewrite')],
              ['rewrite_and_structure', t('aiRewriteAndStructure')],
            ] as const
          ).map(([action, label]) => (
            <Button
              key={action}
              variant="ghost"
              size="sm"
              align="start"
              trailingIcon="navigation.chevronRight"
              onClick={() => onRunAction(action)}
              disabled={aiBusy}
            >
              {label}
            </Button>
          ))}
        </div>
      )}
    </Card>
  )
}
