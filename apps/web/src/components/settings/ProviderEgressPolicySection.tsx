'use client'

import { useQuery } from '@tanstack/react-query'
import { useLocale, useTimeZone, useTranslations } from 'next-intl'
import {
  getProviderEgressPolicy,
  ProviderEgressPolicyRequestError,
  type ProviderEgressException,
} from '@/lib/api/provider-egress-policy'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  PanelCard,
  SaraIcon,
  Skeleton,
  cn,
} from '@/design-system'
import styles from './AiSettings.module.css'

const KNOWN_FIXED_RULES = new Set([
  'private_and_reserved_addresses_blocked',
  'metadata_endpoints_blocked',
  'https_required',
  'standard_port_required',
  'url_credentials_rejected',
])

function endpointLabel(row: ProviderEgressException): string {
  return `${row.scheme}//${row.hostname}:${row.port}${row.path_prefix}`
}

/**
 * Read-only view of the provider egress policy on Settings -> Integrations -> AI.
 *
 * It shows two things that must not be confused: the fixed protection every provider request gets
 * (not a setting), and this workspace's exception rows, each of which loosens that protection for
 * one exact endpoint. There are no edit controls on purpose -- the app has no write path yet and
 * only the platform operator may change the policy.
 */
export function ProviderEgressPolicySection() {
  const t = useTranslations('settings.providerEgressPolicy')
  const locale = useLocale()
  const timeZone = useTimeZone()
  const query = useQuery({
    queryKey: ['provider-egress-policy'],
    queryFn: getProviderEgressPolicy,
    retry: false,
  })

  const formatTimestamp = (value: string | null | undefined): string => {
    if (!value) return t('unknown')
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return t('unknown')
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(timeZone ? { timeZone } : {}),
    }).format(date)
  }

  const forbidden =
    query.error instanceof ProviderEgressPolicyRequestError && query.error.status === 403
  const data = query.data

  return (
    <PanelCard
      size="lg"
      id="egress-policy"
      className={styles.anchor}
      title={t('title')}
      description={t('description')}
    >
      <div className={cn(styles.rows, styles.rowsToEdge)}>
        <p className={cn(styles.help, styles.iconLine)}>
          <SaraIcon name="action.lock" size="sm" decorative />
          <span>{t('readOnlyNote')}</span>
        </p>

        {query.isPending ? (
          <div className={styles.stack}>
            <Skeleton size="sm" />
            <Skeleton size="sm" />
            <Skeleton size="sm" />
          </div>
        ) : query.isError || !data ? (
          <div>
            <Alert
              tone="danger"
              icon="status.error"
              description={forbidden ? t('forbidden') : t('loadError')}
            />
          </div>
        ) : (
          <>
            <section aria-label={t('fixed.title')} className={styles.stackTight}>
              <h3 className={cn(styles.strong, styles.iconLine)}>
                <SaraIcon name="navigation.approvals" size="sm" decorative />
                {t('fixed.title')}
              </h3>
              <ul className={cn(styles.text, styles.list)}>
                {data.fixed_protection.map((rule) => (
                  <li key={rule}>
                    {/* A rule this client has no sentence for is shown by its key, never dropped. */}
                    {KNOWN_FIXED_RULES.has(rule)
                      ? t(`fixed.rules.${rule}` as Parameters<typeof t>[0])
                      : rule}
                  </li>
                ))}
              </ul>
              <p className={styles.help}>{t('fixed.footnote')}</p>
            </section>

            <section aria-label={t('exceptions.title')} className={styles.stackTight}>
              <h3 className={cn(styles.strong, styles.inline)}>
                {t('exceptions.title')}
                {data.exceptions.length > 0 ? (
                  <span className={styles.help}>
                    {t('exceptions.count', { count: data.exceptions.length })}
                  </span>
                ) : null}
              </h3>
              {data.exceptions.length === 0 ? (
                <p className={styles.text}>{t('exceptions.none')}</p>
              ) : (
                <ul className={cn(styles.plainList, styles.rows)}>
                  {data.exceptions.map((row) => (
                    <li key={row.id} className={styles.stack}>
                      <div className={styles.inline}>
                        <span className={cn(styles.strong, styles.code)}>{endpointLabel(row)}</span>
                        <Badge
                          size="xs"
                          tone={
                            row.allow_private_network && row.status === 'active'
                              ? 'warning'
                              : 'neutral'
                          }
                          icon={
                            row.allow_private_network && row.status === 'active' ? undefined : false
                          }
                        >
                          {t(`exceptions.status.${row.status}` as Parameters<typeof t>[0])}
                        </Badge>
                      </div>
                      <Accordion type="single" collapsible variant="plain">
                        <AccordionItem value="details">
                          <AccordionTrigger>{t('details')}</AccordionTrigger>
                          <AccordionContent>
                            <dl className={styles.facts}>
                              <div>
                                <dt>{t('exceptions.host')}</dt>
                                <dd>{row.hostname}</dd>
                              </div>
                              <div>
                                <dt>{t('exceptions.port')}</dt>
                                <dd>{row.port}</dd>
                              </div>
                              <div>
                                <dt>{t('exceptions.pathPrefix')}</dt>
                                <dd>{row.path_prefix}</dd>
                              </div>
                              <div>
                                <dt>{t('exceptions.expiresAt')}</dt>
                                <dd>{formatTimestamp(row.expires_at)}</dd>
                              </div>
                              <div>
                                <dt>{t('exceptions.createdBy')}</dt>
                                <dd>{row.created_by?.name ?? t('unknown')}</dd>
                              </div>
                              <div>
                                <dt>{t('exceptions.createdAt')}</dt>
                                <dd>{formatTimestamp(row.created_at)}</dd>
                              </div>
                            </dl>
                          </AccordionContent>
                        </AccordionItem>
                      </Accordion>
                      <ul className={cn(styles.text, styles.plainList)}>
                        {row.allow_private_network ? (
                          <li className={cn(styles.iconLine, styles.warning)}>
                            <SaraIcon name="status.warning" size="sm" decorative />
                            <span>{t('exceptions.privateNetwork.on')}</span>
                          </li>
                        ) : (
                          <li>{t('exceptions.privateNetwork.off')}</li>
                        )}
                        <li>
                          {row.forward_credentials
                            ? t('exceptions.credentials.on')
                            : t('exceptions.credentials.off')}
                        </li>
                        {row.pinned_addresses.length > 0 ? (
                          <li>
                            {t('exceptions.pinned', {
                              addresses: row.pinned_addresses.join(', '),
                            })}
                          </li>
                        ) : null}
                      </ul>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    </PanelCard>
  )
}
