'use client'

/**
 * Rules and decisions that apply to a Thema, also from the Themen above it. SARA keeps them; here
 * one is only linked or taken off. When SARA replaces a rule, the new wording stands here by itself.
 */

import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import {
  Accordion, AccordionContent, AccordionItem, AccordionTrigger, Badge, Button, Dialog, DialogContent, DialogFooter, Field, Input, PanelCard,
} from '@/design-system'
import { workApi, type TopicDetail, type TopicRule } from '@/lib/api/work-orders'

import { useProjectWrite } from '../data/use-project'
import { projectKeys } from '../model/project-keys'
import { ReadFailure, RowsSkeleton } from './parts'
import { useIsOwner, useProject } from './ProjectContext'
import { ProjectLink } from './ProjectLink'
import styles from './project.module.css'

const SHORT = 180
const firstLine = (text: string) => {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > SHORT ? `${line.slice(0, SHORT)}…` : line
}

/** A short rule stands there; a long one unfolds from its first line. */
export function RuleText({ text }: { text: string }) {
  const title = firstLine(text)
  if (title === text.trim()) return <p className={styles.bodyText}>{title}</p>
  return (
    <Accordion collapsible type="single" variant="plain">
      <AccordionItem value="rule">
        <AccordionTrigger>{title}</AccordionTrigger>
        <AccordionContent><p className={styles.ruleText}>{text}</p></AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}

export function RuleKind({ kind }: { kind: TopicRule['kind'] }) {
  const t = useTranslations('tasks.project')
  return <Badge icon={false} size="xs">{t(`rules.kind.${kind}`)}</Badge>
}

export function RulesCard({ detail, onAdd }: { detail: TopicDetail; onAdd: () => void }) {
  const t = useTranslations('tasks.project')
  const { href } = useProject()
  const write = useProjectWrite()
  const own = useIsOwner()
  const { items, missing } = detail.rules
  return (
    <PanelCard aside={own ? <Button aria-label={t('rules.link')} leadingIcon="action.create" onClick={onAdd} size="sm" variant="ghost">{t('add')}</Button> : null} title={t('rules.title')}>
      <ul className={styles.rows}>
        {items.map((rule) => (
          <li className={styles.ruleRow} key={rule.id}>
            <span className={styles.badges}>
              <RuleKind kind={rule.kind} />
              {rule.topic.id === detail.topic.id ? null : <ProjectLink className={styles.inlineLink} href={href({ view: 'topic', topicId: rule.topic.id })}>{t('rules.from', { topic: rule.topic.name })}</ProjectLink>}
              <span className={styles.push} />
              {own && rule.topic.id === detail.topic.id ? (
                <Button aria-label={`${t('rules.unlink')}: ${firstLine(rule.text)}`} disabled={write.isPending} icon="action.close" iconOnly onClick={() => write.mutate(() => workApi.unlinkRule(detail.topic.id, rule.id))} size="sm" variant="ghost" />
              ) : null}
            </span>
            <RuleText text={rule.text} />
          </li>
        ))}
      </ul>
      {missing > 0 ? <p className={styles.quiet}>{t('rules.missing', { count: missing })}</p> : null}
      {own ? <p className={styles.quiet}>{t('rules.hint')}</p> : null}
    </PanelCard>
  )
}

/** Finds a rule or decision SARA knows and links it with one tap. */
export function RulePicker({ detail, onClose }: { detail: TopicDetail; onClose: () => void }) {
  const t = useTranslations('tasks.project')
  const write = useProjectWrite()
  const [text, setText] = useState('')
  const words = text.trim()
  const found = useQuery({
    queryKey: projectKeys.rules(words),
    queryFn: async ({ signal }) => {
      // One question per pause in typing, not one per letter.
      await new Promise((resolve) => setTimeout(resolve, 250))
      signal.throwIfAborted()
      return workApi.rules(words, signal)
    },
    staleTime: 15_000,
  })
  const linked = new Set(detail.rules.items.map((rule) => rule.unitId))
  return (
    <Dialog onOpenChange={(open) => (open ? undefined : onClose())} open>
      <DialogContent closeLabel={t('close')} description={t('rules.pickHint')} title={t('rules.link')}>
        <Field label={t('search')}><Input autoFocus onChange={(event) => setText(event.target.value)} type="search" value={text} /></Field>
        {found.isError ? <ReadFailure error={found.error} onRetry={() => void found.refetch()} /> : !found.data ? <RowsSkeleton rows={3} /> : found.data.items.length === 0 ? <p className={styles.quiet}>{t('noMatch')}</p> : (
          <ul className={styles.rows}>
            {found.data.items.map((rule) => (
              <li className={styles.ruleRow} key={rule.id}>
                <span className={styles.badges}>
                  <RuleKind kind={rule.kind} />
                  <span className={styles.push} />
                  <Button aria-label={`${t('rules.take')}: ${firstLine(rule.text)}`} disabled={write.isPending || linked.has(rule.id)} onClick={() => write.mutate(() => workApi.linkRule(detail.topic.id, rule.id), { onSuccess: onClose })} size="sm" variant="secondary">
                    {t(linked.has(rule.id) ? 'rules.applies' : 'rules.take')}
                  </Button>
                </span>
                <RuleText text={rule.text} />
              </li>
            ))}
          </ul>
        )}
        {found.data?.more ? <p className={styles.quiet}>{t('rules.more')}</p> : null}
        <DialogFooter><Button onClick={onClose} variant="neutral">{t('close')}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
