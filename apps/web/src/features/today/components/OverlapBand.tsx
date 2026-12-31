'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Badge, Button, OverlapChart, SaraIcon } from '@/design-system'

import type { TodayBriefConflict } from '../contract/brief'

import styles from './OverlapBand.module.css'

/**
 * Phone: the open overlaps as an amber "Your call" band inside the day card. Each overlap folds out to its
 * chart and the choices. Choosing or ignoring is local view state only (visual MVP), with Undo.
 */
export function OverlapBand({
  conflicts,
  formatTime,
}: {
  conflicts: TodayBriefConflict[]
  formatTime: (minutes: number) => string
}) {
  const t = useTranslations('today')
  const [chosen, setChosen] = useState<Record<string, string>>({})
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(new Set())
  const shown = conflicts.filter((conflict) => !ignored.has(conflict.id))
  if (shown.length === 0) return null
  const pending = shown.filter((conflict) => !chosen[conflict.id]).length
  const title = pending === 0 ? t('band.sorted') : t('band.title', { count: pending })

  return (
    <div className={styles.root}>
      <div className={styles.head}>
        <span className={styles.badge}>
          <Badge size="xs" tone="warning">
            {t('band.badge')}
          </Badge>
        </span>
        <span className={styles.title}>{title}</span>
      </div>
      <p className={styles.hint}>{t('band.hint')}</p>
      <Accordion type="multiple" variant="card">
        {shown.map((conflict) => {
          const choice = chosen[conflict.id]
          return (
            <AccordionItem key={conflict.id} value={conflict.id}>
              <AccordionTrigger aside={choice ? <SaraIcon name="status.success" size="sm" decorative /> : undefined}>
                <span>{conflict.day}</span>
                <span className={styles.over}>{conflict.overlapLabel}</span>
              </AccordionTrigger>
              <AccordionContent>
                <div className={styles.panel}>
                  <OverlapChart
                    day={conflict.day}
                    overlapLabel={conflict.overlapLabel}
                    from={conflict.from}
                    to={conflict.to}
                    overlap={conflict.overlap}
                    bars={conflict.bars}
                    formatTime={formatTime}
                  />
                  {choice ? (
                    <div className={styles.result}>
                      <span>{t('band.result', { day: conflict.day, choice })}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          setChosen((current) => {
                            const next = { ...current }
                            delete next[conflict.id]
                            return next
                          })
                        }
                      >
                        {t('band.undo')}
                      </Button>
                    </div>
                  ) : (
                    <div className={styles.choices}>
                      {conflict.choices.map((label) => (
                        <Button
                          key={label}
                          size="lg"
                          variant="secondary"
                          onClick={() => setChosen((current) => ({ ...current, [conflict.id]: label }))}
                        >
                          {label}
                        </Button>
                      ))}
                      <Button size="lg" variant="ghost" onClick={() => setIgnored((current) => new Set(current).add(conflict.id))}>
                        {t('band.ignore')}
                      </Button>
                    </div>
                  )}
                </div>
              </AccordionContent>
            </AccordionItem>
          )
        })}
      </Accordion>
    </div>
  )
}
