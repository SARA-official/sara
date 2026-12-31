'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import type { DecisionReasonChip } from '@sara/contracts'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Button, Field, Textarea } from '@/design-system'
import styles from './decision-options.module.css'

export function DecisionComment({ text, onTextChange, onSave, onSkip, afterDiscard = false, disabled = false,
  reasons = [], onChooseReasons, maxLength }: {
  text: string; onTextChange: (value: string) => void; onSave: () => Promise<void>
  onSkip?: () => Promise<void> | void; afterDiscard?: boolean; disabled?: boolean; maxLength?: number
  reasons?: DecisionReasonChip[]; onChooseReasons?: (chips: DecisionReasonChip[], text?: string) => Promise<void>
}) {
  const t = useTranslations('common.decideOptions')
  const [open, setOpen] = useState('')
  const [more, setMore] = useState(false)
  const [selected, setSelected] = useState<DecisionReasonChip[]>([])
  const [saving, setSaving] = useState(false)
  const run = (save: () => Promise<void> | void) => {
    setSaving(true)
    void Promise.resolve().then(save).then(() => setOpen(''))
      .catch(() => undefined).finally(() => setSaving(false))
  }
  const field = <Field label={t('comment')}><Textarea rows={3} value={text} disabled={disabled || saving} maxLength={maxLength}
    onChange={event => onTextChange(event.target.value)} /></Field>
  if (afterDiscard) return <div className={styles.comment}>
    <p>{t('why')}</p>
    <div className={styles.reasons}>
      {reasons.map(chip => <Button key={`${chip.source}:${chip.key}`} size="lg"
        variant={selected.some(value => value.source === chip.source && value.key === chip.key) ? 'primary' : 'secondary'}
        aria-pressed={more ? selected.some(value => value.source === chip.source && value.key === chip.key) : undefined}
        disabled={disabled || saving} onClick={() => {
          if (!more) return run(() => onChooseReasons?.([chip], text.trim() ? text : undefined))
          setSelected(previous => previous.some(value => value.source === chip.source && value.key === chip.key)
            ? previous.filter(value => value.source !== chip.source || value.key !== chip.key) : [...previous, chip])
        }}>{chip.text}</Button>)}
    </div>
    <div className={styles.actions}>
      {!more ? <Button variant="ghost" size="lg" disabled={disabled || saving} onClick={() => setMore(true)}>{t('more')}</Button> : null}
      {onSkip ? <Button variant="ghost" size="lg" disabled={disabled || saving} onClick={() => run(onSkip)}>{t('skip')}</Button> : null}
    </div>
    {more ? <div className={styles.comment}>
      {field}
      <div className={styles.actions}><Button size="lg" disabled={disabled || saving}
        onClick={() => run(() => onChooseReasons ? onChooseReasons(selected, text || undefined) : onSave())}>{t('save')}</Button></div>
    </div> : null}
  </div>
  return <div className={styles.comment}>
    <Accordion type="single" collapsible value={open} onValueChange={setOpen}>
      <AccordionItem value="comment"><AccordionTrigger>{t('comment')}</AccordionTrigger>
        <AccordionContent>{field}
          <div className={styles.actions}><Button variant="secondary" size="lg" disabled={disabled || saving || !text.trim()}
            onClick={() => run(onSave)}>{t('saveComment')}</Button></div>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  </div>
}
