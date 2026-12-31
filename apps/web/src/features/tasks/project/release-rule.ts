/** "Freigabe nötig": what is set here, and what counts. Shared by the order and the Thema. */
import type { useTranslations } from 'next-intl'

import type { ReleaseRule } from '@/lib/api/work-orders'

export const RELEASE_CHOICES = ['inherit', 'yes', 'no'] as const
export type ReleaseChoice = (typeof RELEASE_CHOICES)[number]
export const releaseOf = (own: boolean | null | undefined): ReleaseChoice => (own == null ? 'inherit' : own ? 'yes' : 'no')
export const ruleOf = (choice: ReleaseChoice): boolean | null => (choice === 'inherit' ? null : choice === 'yes')

/** "Ja", or "Nein, wie im Thema Chat" when somebody above has said so; `short` stands beside the short label of the drawer. */
export function releaseRuleValue(t: ReturnType<typeof useTranslations<'tasks.project'>>, rule: ReleaseRule, form: 'answer' | 'short' = 'answer'): string {
  const answer = form === 'short' ? t(rule.required ? 'releaseRule.short_yes' : 'releaseRule.short_no') : t(rule.required ? 'releaseRule.yes' : 'releaseRule.no')
  return rule.own === null && rule.topic ? t('releaseRule.from', { answer, topic: rule.topic.name }) : answer
}
