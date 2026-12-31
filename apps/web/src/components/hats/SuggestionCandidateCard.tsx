'use client'

import { useMemo, useState } from 'react'

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Combobox,
  Field,
  Input,
  Label,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  type ComboboxOption,
} from '@/design-system'
import styles from './hats.module.css'
import type { HatSuggestionCandidate, SuggestionMappingHatOption } from '@/lib/api/hat-suggestions'

interface SuggestionCandidateCardProps {
  candidate: HatSuggestionCandidate
  hats: SuggestionMappingHatOption[]
  isBusy?: boolean
  onApply: (payload: {
    target_mode: 'existing' | 'new' | 'private'
    existing_hat_id?: string | null
    new_hat_payload?: {
      name?: string | null
      description?: string | null
      icon?: string | null
      color?: string | null
    } | null
  }) => void
  onReject: () => void
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function confidenceTone(band: 'high' | 'medium' | 'low') {
  if (band === 'high') return 'success'
  if (band === 'medium') return 'info'
  return 'neutral'
}

function sharePercent(value: number): string {
  const pct = Number.isFinite(value) ? value * 100 : 0
  return `${pct.toFixed(1)}%`
}

function statusLabel(status: HatSuggestionCandidate['status']): string {
  if (status === 'applied_existing') return 'Applied: Existing Hat'
  if (status === 'applied_new') return 'Applied: New Hat'
  if (status === 'applied_private') return 'Applied: Private Hat'
  if (status === 'applied') return 'Applied'
  if (status === 'rejected') return 'Rejected'
  return 'Proposed'
}

export function SuggestionCandidateCard({
  candidate,
  hats,
  isBusy = false,
  onApply,
  onReject,
}: SuggestionCandidateCardProps) {
  const entities = candidate.key_entities_json.slice(0, 4)
  const counterparties = candidate.key_counterparties_json.slice(0, 4)
  const anchors = candidate.key_anchor_phrases_json.slice(0, 5)
  const ambiguityNotes = candidate.ambiguity_notes_json.slice(0, 4)
  const applyNotes = asRecord(candidate.apply_notes_json)
  const onboardingMemory = asRecord(applyNotes.onboarding_memory_summary)
  const acceptedSignals = asRecord(onboardingMemory.accepted_signals)
  const effectiveFilterProfile = asRecord(applyNotes.effective_filter_profile)
  const initiativeHints = Array.isArray(onboardingMemory.initiative_hints)
    ? onboardingMemory.initiative_hints
    : []
  const [showFullRationale, setShowFullRationale] = useState(false)

  const initialMode =
    candidate.applied_mode ||
    (candidate.status === 'applied_existing'
      ? 'existing'
      : candidate.status === 'applied_private'
        ? 'private'
        : 'new')

  const [mode, setMode] = useState<'existing' | 'new' | 'private'>(initialMode)
  const [existingHatId, setExistingHatId] = useState(
    candidate.applied_hat_id || candidate.proposed_existing_hat_id || ''
  )
  const [newHatName, setNewHatName] = useState(candidate.resolved_name)
  const [newHatDescription, setNewHatDescription] = useState('')
  const [localError, setLocalError] = useState<string | null>(null)

  const hatOptions = useMemo<ComboboxOption[]>(
    () =>
      hats.map((hat) => ({
        value: hat.id,
        label: hat.name,
        searchText: `${hat.name} ${hat.id}`,
      })),
    [hats]
  )

  const canApply =
    mode === 'existing' ? existingHatId.trim().length > 0 : newHatName.trim().length > 0

  function handleApply() {
    setLocalError(null)
    if (mode === 'existing' && !existingHatId) {
      setLocalError('Select an existing hat first.')
      return
    }
    if ((mode === 'new' || mode === 'private') && newHatName.trim().length === 0) {
      setLocalError('Enter a hat name.')
      return
    }

    onApply({
      target_mode: mode,
      existing_hat_id: mode === 'existing' ? existingHatId : null,
      new_hat_payload:
        mode === 'existing'
          ? null
          : {
              name: newHatName.trim(),
              description: newHatDescription.trim() || null,
              icon: mode === 'private' ? 'Lock' : 'Briefcase',
              color: mode === 'private' ? 'slate' : 'blue',
            },
    })
  }

  return (
    <Card size="md" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1">
          <h3 className={styles.hatName}>{candidate.resolved_name}</h3>
          <div className="flex flex-wrap items-center gap-1 text-xs text-sara-color-text-secondary">
            <span>Bundles: {candidate.bundle_count}</span>
            <span>•</span>
            <span>Share: {sharePercent(candidate.bundle_share)}</span>
            <span>•</span>
            <span>Quality: {candidate.candidate_quality_score.toFixed(1)}</span>
            <span>•</span>
            <span>Community: {candidate.communication_community_score.toFixed(1)}</span>
            <span>•</span>
            <span>Owner confidence: {candidate.organizational_owner_confidence.toFixed(1)}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Badge size="xs" tone={confidenceTone(candidate.confidence_band)}>
            {candidate.confidence_band} confidence
          </Badge>
          <Badge size="xs" icon={false}>
            {candidate.name_quality} name
          </Badge>
          <Badge size="xs" icon={false}>
            {statusLabel(candidate.status)}
          </Badge>
          <Badge size="xs" icon={false}>
            contamination {candidate.automation_contamination_score.toFixed(0)}
          </Badge>
          <Badge size="xs" icon={false}>
            ambiguity {candidate.ambiguity_level}
          </Badge>
          <Badge size="xs" icon={false}>
            {candidate.seed_type.replace(/_/g, ' ')}
          </Badge>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <div className={styles.facts}>
          <p className="text-xs font-medium text-sara-color-text-secondary">Owner</p>
          <div className="mt-1 text-xs text-sara-color-text-secondary">
            {candidate.organizational_owner_candidate || 'n/a'}
          </div>
          <div className="mt-1 text-xs text-sara-color-text-secondary">
            source: {(candidate.resolved_name_source || candidate.naming_source).replace(/_/g, ' ')}
          </div>
        </div>

        <div className={styles.facts}>
          <p className="text-xs font-medium text-sara-color-text-secondary">Entities</p>
          <div className="flex flex-wrap gap-1">
            {entities.length === 0 ? (
              <span className="text-xs text-sara-color-text-secondary">n/a</span>
            ) : (
              entities.map((entry) => (
                <Badge size="xs" key={`entity-${entry.value}`} icon={false}>
                  {entry.value}
                </Badge>
              ))
            )}
          </div>
        </div>

        <div className={styles.facts}>
          <p className="text-xs font-medium text-sara-color-text-secondary">Counterparties</p>
          <div className="flex flex-wrap gap-1">
            {counterparties.length === 0 ? (
              <span className="text-xs text-sara-color-text-secondary">n/a</span>
            ) : (
              counterparties.map((entry) => (
                <Badge size="xs" key={`counterparty-${entry.value}`} icon={false}>
                  {entry.value}
                </Badge>
              ))
            )}
          </div>
        </div>

        <div className={styles.facts}>
          <p className="text-xs font-medium text-sara-color-text-secondary">Anchors</p>
          <div className="flex flex-wrap gap-1">
            {anchors.length === 0 ? (
              <span className="text-xs text-sara-color-text-secondary">n/a</span>
            ) : (
              anchors.map((entry) => (
                <Badge size="xs" key={`anchor-${entry.value}`} icon={false}>
                  {entry.value}
                </Badge>
              ))
            )}
          </div>
        </div>
      </div>

      {candidate.status.startsWith('applied') && onboardingMemory.target_hat_name ? (
        <PanelCard
          as="h4"
          tone="inset"
          icon="status.success"
          title={<>Saved to {String(onboardingMemory.target_hat_name)} and reused later</>}
          description="Accepted onboarding signals are stored for this hat and reused as future mailbox defaults."
        >
          <div className="flex flex-wrap gap-1">
            {Array.isArray(effectiveFilterProfile.sender_include) &&
            effectiveFilterProfile.sender_include.length > 0 ? (
              <Badge size="xs" icon={false}>
                senders {effectiveFilterProfile.sender_include.length}
              </Badge>
            ) : null}
            {Array.isArray(effectiveFilterProfile.subject_include) &&
            effectiveFilterProfile.subject_include.length > 0 ? (
              <Badge size="xs" icon={false}>
                subjects {effectiveFilterProfile.subject_include.length}
              </Badge>
            ) : null}
            {Array.isArray(effectiveFilterProfile.content_include) &&
            effectiveFilterProfile.content_include.length > 0 ? (
              <Badge size="xs" icon={false}>
                content hints {effectiveFilterProfile.content_include.length}
              </Badge>
            ) : null}
            {Array.isArray(initiativeHints) && initiativeHints.length > 0 ? (
              <Badge size="xs" icon={false}>
                initiative hints {initiativeHints.length}
              </Badge>
            ) : null}
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <p className="text-xs font-medium">Accepted signals</p>
              <div className="flex flex-wrap gap-1">
                {[
                  ...(Array.isArray(acceptedSignals.organizations)
                    ? acceptedSignals.organizations.map(String)
                    : []),
                  ...(Array.isArray(acceptedSignals.anchor_phrases)
                    ? acceptedSignals.anchor_phrases.map(String)
                    : []),
                ]
                  .slice(0, 8)
                  .map((value) => (
                    <Badge size="xs" key={`${candidate.id}-saved-${value}`} icon={false}>
                      {value}
                    </Badge>
                  ))}
              </div>
            </div>
            <div>
              <p className="text-xs font-medium">Possible initiative hints</p>
              <div className="flex flex-wrap gap-1">
                {initiativeHints.length === 0 ? (
                  <span className="text-xs text-sara-color-text-primary">
                    No strong hints saved yet.
                  </span>
                ) : (
                  initiativeHints.slice(0, 6).map((hint, index) => (
                    <Badge size="xs" key={`${candidate.id}-hint-${index}`} icon={false}>
                      {String(asRecord(hint).label || '')}
                    </Badge>
                  ))
                )}
              </div>
            </div>
          </div>
        </PanelCard>
      ) : null}

      <Card size="sm">
        <div className="grid gap-2 md:grid-cols-3">
          <div className="grid gap-1">
            <Label>Action</Label>
            <Select value={mode} onValueChange={(value) => setMode(value as typeof mode)}>
              <SelectTrigger fill size="sm" aria-label="Action">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="existing">Map to existing hat</SelectItem>
                <SelectItem value="new">Create new hat</SelectItem>
                <SelectItem value="private">Create private hat</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {mode === 'existing' ? (
            <Field label="Existing hat" className="md:col-span-2">
              <Combobox
                label="Existing hat"
                options={hatOptions}
                value={existingHatId || null}
                onValueChange={(next) => setExistingHatId(next ?? '')}
                placeholder="Select existing hat..."
                searchLabel="Search hats..."
                searchPlaceholder="Search hats..."
                emptyMessage="No hats found"
                disabled={isBusy}
                size="sm"
              />
            </Field>
          ) : (
            <>
              <Field label={mode === 'private' ? 'Private hat name' : 'New hat name'}>
                <Input
                  value={newHatName}
                  onChange={(event) => setNewHatName(event.target.value)}
                  placeholder={mode === 'private' ? 'Private - ...' : 'Hat name'}
                  disabled={isBusy}
                  size="sm"
                />
              </Field>
              <Field label="Description (optional)">
                <Input
                  value={newHatDescription}
                  onChange={(event) => setNewHatDescription(event.target.value)}
                  placeholder="Short description"
                  disabled={isBusy}
                  size="sm"
                />
              </Field>
            </>
          )}
        </div>
        {localError ? <Alert tone="danger" density="compact" description={localError} /> : null}
        <div className="mt-3 flex items-center justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={onReject}
            disabled={isBusy || candidate.status === 'rejected'}
          >
            Reject
          </Button>
          <Button size="sm" onClick={handleApply} loading={isBusy} disabled={isBusy || !canApply}>
            {candidate.status.startsWith('applied') ? 'Re-map candidate' : 'Apply mapping'}
          </Button>
        </div>
      </Card>

      {candidate.rationale ? (
        <PanelCard as="h4" title="Rationale:">
          {showFullRationale || candidate.rationale.length <= 280
            ? candidate.rationale
            : `${candidate.rationale.slice(0, 280)}...`}
          {candidate.rationale.length > 280 ? (
            <Button
              variant="ghost"
              appearance="link"
              onClick={() => setShowFullRationale((value) => !value)}
            >
              {showFullRationale ? 'Show less' : 'Show more'}
            </Button>
          ) : null}
        </PanelCard>
      ) : null}

      {ambiguityNotes.length > 0 ? (
        <Alert tone="warning" icon="status.warning" role="status">
          <AlertTitle>Ambiguity Notes</AlertTitle>
          <AlertDescription>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {ambiguityNotes.map((note, index) => (
                <li key={`${candidate.id}-note-${index}`}>{note}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {candidate.residual_reason_json.length > 0 ? (
        <PanelCard as="h4" title="Residual reasons">
          <div className="flex flex-wrap gap-1">
            {candidate.residual_reason_json.map((reason) => (
              <Badge size="xs" key={`${candidate.id}-${reason}`} icon={false}>
                {reason}
              </Badge>
            ))}
          </div>
        </PanelCard>
      ) : null}

      {candidate.contamination_notes_json.length > 0 ? (
        <Alert tone="warning" icon="status.warning" role="status">
          <AlertTitle>Contamination notes</AlertTitle>
          <AlertDescription>
            <div className="flex flex-wrap gap-1">
              {candidate.contamination_notes_json.map((note) => (
                <Badge size="xs" key={`${candidate.id}-${note}`} icon={false}>
                  {note}
                </Badge>
              ))}
            </div>
          </AlertDescription>
        </Alert>
      ) : null}
    </Card>
  )
}
