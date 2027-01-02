'use client'

import { useEffect, useState } from 'react'

import type { Hat } from '@/types/hats'

import {
  getHatFilterProfile,
  listHatSuggestionCandidates,
  updateHatFilterProfile,
  type AccountScope,
  type HatFilterProfile,
  type HatSuggestionCandidate,
  type SuggestionWindow,
} from '@/lib/api/hat-suggestions'
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Label,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  useToast,
} from '@/design-system'
import styles from './hats.module.css'
import { FilterChipBuilder } from './FilterChipBuilder'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type ChipKey =
  | 'sender_include'
  | 'sender_exclude'
  | 'receiver_include'
  | 'receiver_exclude'
  | 'subject_include'
  | 'subject_exclude'
  | 'content_include'
  | 'content_exclude'

function normalizeProfile(value: HatFilterProfile): HatFilterProfile {
  return {
    window_default: value.window_default,
    account_scope_default: value.account_scope_default,
    sender_include: value.sender_include || [],
    sender_exclude: value.sender_exclude || [],
    receiver_include: value.receiver_include || [],
    receiver_exclude: value.receiver_exclude || [],
    subject_include: value.subject_include || [],
    subject_exclude: value.subject_exclude || [],
    content_include: value.content_include || [],
    content_exclude: value.content_exclude || [],
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(String).filter(Boolean)
}

export function HatSuggestionPanel({ hatId, hat }: { hatId: string; hat: Hat | null }) {
  const { toast } = useToast()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [profile, setProfile] = useState<HatFilterProfile | null>(null)
  const [suggestions, setSuggestions] = useState<HatSuggestionCandidate[]>([])

  async function loadData() {
    setLoading(true)
    try {
      const [profileRow, suggestionRows] = await Promise.all([
        getHatFilterProfile(hatId),
        listHatSuggestionCandidates({ hatId, status: 'proposed', limit: 12 }),
      ])
      setProfile(normalizeProfile(profileRow))
      setSuggestions(suggestionRows)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load suggestion defaults')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadData()
  }, [hatId])

  if (loading || !profile) {
    return (
      <PanelCard as="h4" icon="entity.aiModel" title="Suggested filters from mailbox">
        {error ? (
          <Alert tone="danger" icon="status.error" description={error} />
        ) : (
          <div className="space-y-3" aria-busy="true">
            <Skeleton size="xs" className="w-2/3" />
            <Skeleton size="md" />
            <Skeleton size="md" />
          </div>
        )}
      </PanelCard>
    )
  }

  const chipValues: Record<ChipKey, string[]> = {
    sender_include: profile.sender_include,
    sender_exclude: profile.sender_exclude,
    receiver_include: profile.receiver_include,
    receiver_exclude: profile.receiver_exclude,
    subject_include: profile.subject_include,
    subject_exclude: profile.subject_exclude,
    content_include: profile.content_include,
    content_exclude: profile.content_exclude,
  }
  const onboardingMemory = asRecord(hat?.onboarding_memory)
  const acceptedSignals = asRecord(onboardingMemory.accepted_signals)
  const initiativeHints = Array.isArray(onboardingMemory.initiative_hints)
    ? onboardingMemory.initiative_hints
    : []
  const reuseSummary = asRecord(onboardingMemory.reuse_summary)
  const signalGroups = [
    {
      label: 'Organizations',
      values: asStringArray(acceptedSignals.organizations),
    },
    {
      label: 'Entities',
      values: asStringArray(acceptedSignals.entities),
    },
    {
      label: 'Counterparties',
      values: asStringArray(acceptedSignals.counterparties),
    },
    {
      label: 'Anchor phrases',
      values: asStringArray(acceptedSignals.anchor_phrases),
    },
  ].filter((group) => group.values.length > 0)

  return (
    <PanelCard
      as="h4"
      icon="entity.aiModel"
      title="Suggested filters from mailbox"
      description="These defaults are reused automatically by Sent-Mail Onboarding when trigger context is empty."
    >
      {error ? (
        <Alert tone="danger" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {Object.keys(onboardingMemory).length > 0 ? (
        <PanelCard
          as="h4"
          tone="inset"
          icon="status.success"
          title="What this Hat learned from onboarding"
          description="Accepted onboarding signals are stored on this Hat and reused for future mailbox analysis."
          actions={
            typeof onboardingMemory.applied_candidate_count === 'number' ? (
              <Badge size="xs" tone="success">
                {onboardingMemory.applied_candidate_count} applied
              </Badge>
            ) : undefined
          }
        >
          {signalGroups.length > 0 ? (
            <div className="space-y-2">
              {signalGroups.map((group) => (
                <div key={group.label} className="space-y-1">
                  <p className="text-xs font-semibold text-sara-color-text-secondary">
                    {group.label}
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {group.values.map((value) => (
                      <Badge size="xs" key={`${group.label}-${value}`} icon={false}>
                        {value}
                      </Badge>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {initiativeHints.length > 0 ? (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-sara-color-text-secondary">
                Initiative hints
              </p>
              <div className="space-y-2">
                {initiativeHints.slice(0, 4).map((item, index) => {
                  const row = asRecord(item)
                  const label = typeof row.label === 'string' ? row.label : `Hint ${index + 1}`
                  const explanation = typeof row.explanation === 'string' ? row.explanation : null
                  return (
                    <div key={`${label}-${index}`} className={styles.facts}>
                      <p className={styles.factsTitle}>{label}</p>
                      {explanation ? (
                        <p className="mt-1 text-xs text-sara-color-text-secondary">{explanation}</p>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}

          <div className="grid gap-2 text-xs text-sara-color-text-primary sm:grid-cols-2">
            {typeof onboardingMemory.updated_at === 'string' ? (
              <div>
                <span className="font-medium">Last accepted run update:</span>{' '}
                {formatDisplayStamp(null, onboardingMemory.updated_at, undefined, { style: STAMP.full })}
              </div>
            ) : null}
            {typeof reuseSummary.explanation === 'string' ? (
              <div>
                <span className="font-medium">Reuse:</span> {reuseSummary.explanation}
              </div>
            ) : null}
          </div>
        </PanelCard>
      ) : null}

      <div className="grid gap-2 sm:grid-cols-2">
        <div className="grid gap-1">
          <Label>Default window</Label>
          <Select
            value={profile.window_default}
            onValueChange={(value) =>
              setProfile((prev) =>
                prev
                  ? {
                      ...prev,
                      window_default: value as SuggestionWindow,
                    }
                  : prev
              )
            }
          >
            <SelectTrigger fill size="sm" aria-label="Default window">
              <SelectValue placeholder="Window" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="6m">6 months</SelectItem>
              <SelectItem value="1y">1 year</SelectItem>
              <SelectItem value="2y">2 years</SelectItem>
              <SelectItem value="3y">3 years</SelectItem>
              <SelectItem value="all">All</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1">
          <Label>Default account scope</Label>
          <Select
            value={profile.account_scope_default}
            onValueChange={(value) =>
              setProfile((prev) =>
                prev
                  ? {
                      ...prev,
                      account_scope_default: value as AccountScope,
                    }
                  : prev
              )
            }
          >
            <SelectTrigger fill size="sm" aria-label="Default account scope">
              <SelectValue placeholder="Scope" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="primary">Primary account only</SelectItem>
              <SelectItem value="all">All connected accounts</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="grid gap-2 lg:grid-cols-2">
        <FilterChipBuilder
          title="Senders"
          includeKey="sender_include"
          excludeKey="sender_exclude"
          values={chipValues}
          onChange={(next) =>
            setProfile((prev) =>
              prev
                ? {
                    ...prev,
                    sender_include: next.sender_include,
                    sender_exclude: next.sender_exclude,
                  }
                : prev
            )
          }
        />
        <FilterChipBuilder
          title="Receivers"
          includeKey="receiver_include"
          excludeKey="receiver_exclude"
          values={chipValues}
          onChange={(next) =>
            setProfile((prev) =>
              prev
                ? {
                    ...prev,
                    receiver_include: next.receiver_include,
                    receiver_exclude: next.receiver_exclude,
                  }
                : prev
            )
          }
        />
        <FilterChipBuilder
          title="Subject"
          includeKey="subject_include"
          excludeKey="subject_exclude"
          values={chipValues}
          onChange={(next) =>
            setProfile((prev) =>
              prev
                ? {
                    ...prev,
                    subject_include: next.subject_include,
                    subject_exclude: next.subject_exclude,
                  }
                : prev
            )
          }
        />
        <FilterChipBuilder
          title="Content"
          includeKey="content_include"
          excludeKey="content_exclude"
          values={chipValues}
          onChange={(next) =>
            setProfile((prev) =>
              prev
                ? {
                    ...prev,
                    content_include: next.content_include,
                    content_exclude: next.content_exclude,
                  }
                : prev
            )
          }
        />
      </div>

      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="neutral" size="sm" onClick={() => void loadData()}>
          Refresh
        </Button>
        <Button
          size="sm"
          disabled={saving}
          onClick={async () => {
            if (!profile) return
            setSaving(true)
            try {
              const updated = await updateHatFilterProfile(hatId, profile)
              setProfile(normalizeProfile(updated))
              toast({ title: 'Defaults saved', description: 'Hat filter profile updated.' })
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Failed to save profile')
            } finally {
              setSaving(false)
            }
          }}
          loading={saving}
        >
          Save defaults
        </Button>
      </div>

      <PanelCard
        as="h4"
        title="Discovery candidates related to this hat"
        actions={
          <Badge size="xs" icon={false}>
            {suggestions.length}
          </Badge>
        }
      >
        {suggestions.length === 0 ? (
          <p className="text-xs text-sara-color-text-secondary">
            No discovery candidates matched to this hat yet.
          </p>
        ) : (
          <div className="space-y-2">
            {suggestions.map((row) => (
              <div key={row.id} className={styles.facts}>
                <div className="min-w-0 space-y-1">
                  <p className="truncate text-sm font-medium text-sara-color-text-primary">
                    {row.resolved_name}
                  </p>
                  <p className="text-xs text-sara-color-text-secondary">
                    {row.confidence_band} confidence • Bundles {row.bundle_count} • Share{' '}
                    {(row.bundle_share * 100).toFixed(1)}%
                  </p>
                </div>
                <div className="flex flex-wrap gap-1 text-xs">
                  {row.key_entities_json.slice(0, 4).map((item) => (
                    <Badge size="xs" key={`${row.id}-entity-${item.value}`} icon={false}>
                      {item.value}
                    </Badge>
                  ))}
                  {row.key_anchor_phrases_json.slice(0, 3).map((item) => (
                    <Badge size="xs" key={`${row.id}-anchor-${item.value}`} icon={false}>
                      {item.value}
                    </Badge>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </PanelCard>
    </PanelCard>
  )
}
