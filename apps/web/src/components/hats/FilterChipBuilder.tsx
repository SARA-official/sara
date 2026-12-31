'use client'

import { Badge, Button, Input, Label, PanelCard } from '@/design-system'
import styles from './hats.module.css'
import { useId, useMemo, useState } from 'react'

type ChipKey =
  | 'sender_include'
  | 'sender_exclude'
  | 'receiver_include'
  | 'receiver_exclude'
  | 'subject_include'
  | 'subject_exclude'
  | 'content_include'
  | 'content_exclude'

interface FilterChipBuilderProps {
  title: string
  includeKey: ChipKey
  excludeKey: ChipKey
  values: Record<ChipKey, string[]>
  onChange: (next: Record<ChipKey, string[]>) => void
  includePlaceholder?: string
  excludePlaceholder?: string
}

function parseTokens(value: string): string[] {
  return Array.from(
    new Set(
      value
        .split(/[\n,;]+/g)
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    )
  )
}

export function FilterChipBuilder({
  title,
  includeKey,
  excludeKey,
  values,
  onChange,
  includePlaceholder,
  excludePlaceholder,
}: FilterChipBuilderProps) {
  const id = useId()
  const [includeInput, setIncludeInput] = useState('')
  const [excludeInput, setExcludeInput] = useState('')

  const includeValues = useMemo(() => values[includeKey] || [], [values, includeKey])
  const excludeValues = useMemo(() => values[excludeKey] || [], [values, excludeKey])

  const upsert = (key: ChipKey, newValues: string[]) => {
    onChange({
      ...values,
      [key]: Array.from(new Set(newValues)).slice(0, 20),
    })
  }

  return (
    <PanelCard as="h4" title={title}>
      <div className={styles.chipSides}>
        <div className="space-y-1">
          <Label htmlFor={`${id}-include`}>Include</Label>
          <div className="flex flex-wrap gap-1">
            {includeValues.map((entry) => (
              <Badge key={`inc-${entry}`} size="xs" icon={false}>
                <span className="inline-flex items-center gap-1">
                  {entry}
                  <Button
                    variant="ghost"
                    size="3xs"
                    shape="pill"
                    iconOnly
                    icon="action.close"
                    aria-label={`Remove ${entry}`}
                    onClick={() =>
                      upsert(
                        includeKey,
                        includeValues.filter((value) => value !== entry)
                      )
                    }
                  />
                </span>
              </Badge>
            ))}
          </div>
          <div className={styles.chipEntry}>
            <Input
              id={`${id}-include`}
              value={includeInput}
              onChange={(event) => setIncludeInput(event.target.value)}
              placeholder={includePlaceholder || 'Add include filters'}
              size="sm"
            />
            <Button
              variant="neutral"
              size="sm"
              onClick={() => {
                const next = parseTokens(includeInput)
                if (next.length === 0) return
                upsert(includeKey, [...includeValues, ...next])
                setIncludeInput('')
              }}
            >
              Add
            </Button>
          </div>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${id}-exclude`}>Exclude</Label>
          <div className="flex flex-wrap gap-1">
            {excludeValues.map((entry) => (
              <Badge key={`exc-${entry}`} size="xs" icon={false}>
                <span className="inline-flex items-center gap-1">
                  {entry}
                  <Button
                    variant="ghost"
                    size="3xs"
                    shape="pill"
                    iconOnly
                    icon="action.close"
                    aria-label={`Remove ${entry}`}
                    onClick={() =>
                      upsert(
                        excludeKey,
                        excludeValues.filter((value) => value !== entry)
                      )
                    }
                  />
                </span>
              </Badge>
            ))}
          </div>
          <div className={styles.chipEntry}>
            <Input
              id={`${id}-exclude`}
              value={excludeInput}
              onChange={(event) => setExcludeInput(event.target.value)}
              placeholder={excludePlaceholder || 'Add exclude filters'}
              size="sm"
            />
            <Button
              variant="neutral"
              size="sm"
              onClick={() => {
                const next = parseTokens(excludeInput)
                if (next.length === 0) return
                upsert(excludeKey, [...excludeValues, ...next])
                setExcludeInput('')
              }}
            >
              Add
            </Button>
          </div>
        </div>
      </div>
    </PanelCard>
  )
}
