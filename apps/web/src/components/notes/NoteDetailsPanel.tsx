import {
  Card,
  Field,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/design-system'
import type { NoteDetail, NoteStatus } from '@/lib/api/notes'
import { formatDate } from './lib/note-formatting'
import { useTranslations } from 'next-intl'

type NoteDetailsPanelProps = {
  visible: boolean
  selectedNote: NoteDetail | null
  status: NoteStatus
  onStatusChange: (status: NoteStatus) => void
  currentVersion: string
  words: number
  characters: number
  charactersExcludingSpaces: number
  createdBy: string
}

export function NoteDetailsPanel({
  visible,
  selectedNote,
  status,
  onStatusChange,
  currentVersion,
  words,
  characters,
  charactersExcludingSpaces,
  createdBy,
}: NoteDetailsPanelProps) {
  const t = useTranslations('navigation.notes.editor')
  if (!visible || !selectedNote) return null
  return (
    <Card size="sm" className="nc-stack">
      <Field label={t('status')} controlId="note-status">
        <StatusSelect status={status} onStatusChange={onStatusChange} />
      </Field>
      <div className="nc-facts">
        <p>{t('createdAt', { date: formatDate(selectedNote.created_at) })}</p>
        <p>{t('updatedAt', { date: formatDate(selectedNote.updated_at) })}</p>
        <p>{t('currentVersion', { value: currentVersion })}</p>
        <p>{t('words', { value: words })}</p>
        <p>{t('characters', { value: characters })}</p>
        <p>{t('charactersExcludingSpaces', { value: charactersExcludingSpaces })}</p>
        <p>{t('createdBy', { value: createdBy })}</p>
      </div>
    </Card>
  )
}

/** `Field` wires its label to this trigger. */
function StatusSelect({
  id,
  status,
  onStatusChange,
}: {
  id?: string
  status: NoteStatus
  onStatusChange: (status: NoteStatus) => void
}) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <Select value={status} onValueChange={(value) => onStatusChange(value as NoteStatus)}>
      <SelectTrigger id={id} size="sm" fill>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="active">{t('statusActive')}</SelectItem>
        <SelectItem value="archived">{t('statusArchived')}</SelectItem>
      </SelectContent>
    </Select>
  )
}
