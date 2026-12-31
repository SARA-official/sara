'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Alert, Badge, Button, PanelCard, SaraIcon, StateNotice } from '@/design-system'
import type { CompanyCanonicalPlan, CompanyCanonicalPlanInitiative } from '@/lib/api/companies'
import { PlanSections } from './PanelParts'
import panelStyles from './detail-panels.module.css'
import styles from './company-workspace.module.css'

function readableValue(value: string) {
  return value.split('_').join(' ').split('-').join(' ')
}

function InitiativeCard({ initiative }: { initiative: CompanyCanonicalPlanInitiative }) {
  const t = useTranslations('crm.companiesWorkspace')
  return (
    <PanelCard
      as="h3"
      title={initiative.name}
      icon="entity.initiative"
      description={initiative.definition || undefined}
      actions={
        <>
          {initiative.code ? (
            <Badge size="xs" icon={false}>
              {initiative.code}
            </Badge>
          ) : null}
          <Badge size="xs" icon={false}>
            {readableValue(initiative.status)}
          </Badge>
        </>
      }
      footer={
        <Button asChild variant="ghost" size="sm" trailingIcon="navigation.forward">
          <Link
            href={`/hats/${encodeURIComponent(initiative.hat_id)}/initiatives/${encodeURIComponent(initiative.id)}`}
          >
            {t('plan.openInitiative')}
          </Link>
        </Button>
      }
    >
      {initiative.mission_statement ? (
        <div className={styles.missionBlock}>
          <strong>{initiative.mission_title || t('plan.initiative')}</strong>
          <p>{initiative.mission_statement}</p>
        </div>
      ) : null}

      <div className={styles.planColumns}>
        <section>
          <h4>
            <SaraIcon name="entity.goal" size="sm" decorative /> {t('plan.goals')}
          </h4>
          {initiative.goals.length ? (
            initiative.goals.map((goal) => (
              <div className={styles.planItem} key={goal.id}>
                <strong>{goal.title}</strong>
                <span>{readableValue(goal.status)}</span>
                <small>
                  {t('plan.currentTarget')}: {goal.current_value ?? '—'} /{' '}
                  {goal.target_value ?? '—'} {goal.metric_unit || ''}
                </small>
                {goal.mission_next_move ? <p>{goal.mission_next_move}</p> : null}
              </div>
            ))
          ) : (
            <StateNotice kind="empty" message={t('plan.noGoals')} />
          )}
        </section>

        <section>
          <h4>
            <SaraIcon name="status.success" size="sm" decorative /> {t('plan.deliverables')}
          </h4>
          {initiative.deliverables.length ? (
            initiative.deliverables.map((deliverable) => (
              <div className={styles.planItem} key={deliverable.id}>
                <strong>{deliverable.title}</strong>
                <span>{readableValue(deliverable.status)}</span>
                <small>
                  {t('plan.due')}:{' '}
                  {deliverable.due_date ? new Date(deliverable.due_date).toLocaleDateString() : '—'}
                </small>
                {deliverable.description ? <p>{deliverable.description}</p> : null}
              </div>
            ))
          ) : (
            <StateNotice kind="empty" message={t('plan.noDeliverables')} />
          )}
        </section>
      </div>
    </PanelCard>
  )
}

export function CompanyCanonicalPlanView({
  plan,
  projectId,
}: {
  plan: CompanyCanonicalPlan
  projectId?: string
}) {
  const t = useTranslations('crm.companiesWorkspace')
  const projectInitiativeIds = projectId
    ? new Set(
        plan.project_initiatives.find((entry) => entry.project_id === projectId)?.initiative_ids ??
          []
      )
    : null
  const initiatives = projectInitiativeIds
    ? plan.initiatives.filter((initiative) => projectInitiativeIds.has(initiative.id))
    : plan.initiatives
  const initiativeIds = new Set(initiatives.map((initiative) => initiative.id))
  const initiativeNames = new Map(initiatives.map((initiative) => [initiative.id, initiative.name]))
  const dependencies = plan.dependencies.filter(
    (dependency) =>
      initiativeIds.has(dependency.initiative_id) &&
      initiativeIds.has(dependency.depends_on_initiative_id)
  )

  return (
    <div className={styles.planStack}>
      <PanelCard
        title={t('plan.nativeHeading')}
        icon="entity.article"
        description={t('plan.nativeDescription')}
      >
        <PlanSections
          label={t('plan.nativeHeading')}
          titles={(
            [
              'ourGoals',
              'theirGoals',
              'together',
              'agreements',
              'openQuestions',
              'history',
            ] as const
          ).map((key) => t(`plan.${key}`))}
        />
        <Alert tone="amber" density="compact" description={t('plan.nativeUnavailable')} />
      </PanelCard>

      <PanelCard
        title={t('plan.canonical')}
        icon="entity.initiative"
        aside={String(initiatives.length)}
        description={t('plan.canonicalHint')}
      >
        {initiatives.length ? null : <StateNotice kind="empty" message={t('plan.noInitiatives')} />}
      </PanelCard>

      {initiatives.map((initiative) => (
        <InitiativeCard initiative={initiative} key={initiative.id} />
      ))}

      {dependencies.length ? (
        <PanelCard title={t('plan.dependencies')} icon="action.branch" aside={dependencies.length}>
          <ul className={panelStyles.rows}>
            {dependencies.map((dependency) => (
              <li
                className={panelStyles.linkRow}
                key={`${dependency.initiative_id}:${dependency.depends_on_initiative_id}`}
              >
                <span className={panelStyles.copy}>
                  <strong className={styles.dependency}>
                    {initiativeNames.get(dependency.initiative_id) || dependency.initiative_id}
                    <SaraIcon name="navigation.forward" size="xs" decorative />
                    {initiativeNames.get(dependency.depends_on_initiative_id) ||
                      dependency.depends_on_initiative_id}
                  </strong>
                  <span className={panelStyles.rowText}>
                    {readableValue(dependency.dependency_type)}
                    {dependency.note ? ` · ${dependency.note}` : ''}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </PanelCard>
      ) : null}

      <PanelCard title={t('acceptance.heading')} icon="status.success">
        <PlanSections
          label={t('acceptance.heading')}
          titles={[t('acceptance.heading'), t('acceptance.evidenceHeading')]}
        />
        <Alert tone="amber" density="compact" description={t('plan.acceptanceUnavailable')} />
      </PanelCard>
    </div>
  )
}
