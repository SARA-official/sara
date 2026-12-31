import type { ChatThreadUsage } from '@sara/contracts'
import { Fragment } from 'react'

import { Table, TableBody, TableCell, TableFooter, TableGroup, TableHead, TableHeader, TableRow } from '@/design-system/primitives/Table'

import styles from './ChatUsage.module.css'
import { priceTotals, type PriceTier, type UsageLine, type useUsageFormat } from './usage-format'

type Format = ReturnType<typeof useUsageFormat>
type Group = ChatThreadUsage['total']
type Counts = Group['failed']

const metrics = ['total_tokens', 'input_tokens', 'cached_input_tokens', 'new_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_tokens', 'duration_ms', 'audio_input_tokens', 'audio_output_tokens'] as const
const columns = ['purpose', 'requests', ...metrics, 'counted_requests', 'counted_tokens',
  'missing_usage', 'missing_duration', 'unknown_status', 'started_at', 'ended_at', 'provider', 'reported_model', 'workload', 'protocol',
  'resolved_model', 'usage_quality'] as const
const subsets = ['failed', 'repeated', 'cancelled'] as const
const specialPurposes = new Map<string, string>([
  ['chat.tool_intent_normalizer', 'toolJudgment'], ['chat.memory_write_judgment', 'memoryJudgment'],
  ['prepared.query_embedding', 'query'], ['prepared.chunk_embedding', 'chunk'],
])

export function UsageTable({ usage, fmt }: { usage: ChatThreadUsage; fmt: Format }) {
  const { t, number, stamp, unknown } = fmt
  const { total, last_answer: last } = usage
  const name = t('breakdown')
  const ms = (label: string) => t('milliseconds', { label })
  const values = (label: string, row: Counts | Group, line?: UsageLine, subset = false) => {
    const gap = row.missing_usage > 0 && row !== total
    const origin = row === total ? t('all') : null
    return <>
      <TableRow>
        <TableCell>
          <div className={subset ? styles.subset : styles.purpose}>
            {label}
            {row.requests === 0 && <div className={styles.secondary}>{t('empty')}</div>}
          </div>
        </TableCell>
        <TableCell numeric>{number(row.requests)}</TableCell>
        {metrics.map(key => {
          const missing = key === 'duration_ms' ? row.missing_duration : row.missing[key]
          return <TableCell key={key} numeric>
            {number(row[key])}
            {key === 'duration_ms' && row === last && <div className={styles.secondary}>{t('answerTime')}</div>}
            {missing > 0 && <div className={styles.missing}>
              {t('missing', { n: number(missing), requests: number(row.requests) })}
            </div>}
          </TableCell>
        })}
        <TableCell numeric>{number(row.counted_requests)}</TableCell>
        <TableCell numeric>{number(row.counted_tokens)}</TableCell>
        <TableCell numeric>{number(row.missing_usage)}</TableCell>
        <TableCell numeric>{number(row.missing_duration)}</TableCell>
        <TableCell numeric>{'unknown_status' in row ? number(row.unknown_status) : null}</TableCell>
        <TableCell numeric>{stamp(row.started_at)}</TableCell>
        <TableCell numeric>{stamp(row.ended_at)}</TableCell>
        <TableCell>{line?.provider ?? origin}</TableCell>
        <TableCell><span className={styles.identifier}>{line ? line.reported_model ?? unknown : origin}</span></TableCell>
        <TableCell>{line?.workload}</TableCell>
        <TableCell>{line?.protocol}</TableCell>
        <TableCell><span className={styles.identifier}>{line?.resolved_model}</span></TableCell>
        <TableCell>{line && t(line.usage_quality === 'provider_reported' || line.usage_quality === 'estimated'
          ? line.usage_quality : 'qualityUnknown')}</TableCell>
      </TableRow>
      {gap && <TableRow><TableCell colSpan={columns.length}>
        <div className={styles.gap}>{t(row.missing_usage === 1 ? 'gap' : 'gaps', { n: number(row.missing_usage) })}</div>
      </TableCell></TableRow>}
    </>
  }
  const group = (label: string, row: Group, line?: UsageLine) => <>
    {values(label, row, line)}
    {subsets.filter(key => row[key].requests > 0)
      .map(key => <Fragment key={key}>{values(t(key), row[key], undefined, true)}</Fragment>)}
    {line && <TableRow><TableCell colSpan={columns.length}>
      <Prices tiers={line.price_tiers} fmt={fmt} />
    </TableCell></TableRow>}
  </>
  return (
    <Table grouped scrollLabel={name} aria-label={name} density="dense">
      <TableHeader><TableRow>
        {columns.map((key, index) => <TableHead key={key} numeric={index >= 1 && index <= 16}>
          <span className={styles.heading}>{key === 'duration_ms' ? ms(t(key)) : t(key)}</span>
        </TableHead>)}
      </TableRow></TableHeader>
      {last && <TableBody>
        {group(t('last'), last)}
        {group(t('main'), last.main)}
        {group(t('helpers'), last.helpers)}
      </TableBody>}
      {usage.breakdown.map((line, index) => {
        const purpose = specialPurposes.get(line.workload) ?? line.purpose
        const label = t.has(purpose) ? t(purpose) : t('other')
        return <TableGroup key={index} label={line.workload} columnCount={columns.length}>
          {group(label, line, line)}
        </TableGroup>
      })}
      <TableFooter>
        {group(t('total'), total)}
        <TableRow>
          <TableCell><div className={styles.purpose}>{t('missingFields')}</div></TableCell>
          <TableCell />
          {metrics.map(key => <TableCell key={key} numeric>
            {number(key === 'duration_ms' ? total.missing_duration : total.missing[key])}
          </TableCell>)}
          <TableCell colSpan={columns.length - metrics.length - 2} />
        </TableRow>
      </TableFooter>
    </Table>
  )
}

const prices = ['sku', 'quantity', 'rate_micros', 'amount_micros', 'currency', 'event_type', 'unit', 'unit_quantity',
  'prompt_tokens_min', 'prompt_tokens_max', 'price_version_id'] as const

function Prices({ tiers, fmt }: { tiers: PriceTier[]; fmt: Format }) {
  const { t, decimal, unknown } = fmt
  const eventName = (event: string) => {
    switch (event) {
      case 'estimated': return t('estimate')
      case 'provider_reported': return t('reported')
      case 'reconciled': return t('reconciled')
      case 'adjustment': return t('adjustment')
      default: return unknown
    }
  }
  const cell = (tier: PriceTier, key: typeof prices[number]) => {
    switch (key) {
      case 'sku':
        if (tier.sku === 'cached_input_tokens') return t('cacheHit')
        if (tier.sku === 'input_tokens' || tier.sku === 'output_tokens') return t(tier.sku)
        return tier.sku
      case 'event_type': return eventName(tier.event_type)
      case 'unit': case 'price_version_id': case 'currency': return tier[key] ?? unknown
      case 'prompt_tokens_min': case 'prompt_tokens_max':
        if (tier.price_version_id && tier.prompt_tokens_min === null && tier.prompt_tokens_max === null) return t('flat')
        return decimal(tier[key])
      default: return decimal(tier[key])
    }
  }
  return <div className={styles.prices}>
    <strong>{t('price_tiers')}</strong>
    {tiers.length === 0 ? unknown : <>
      {priceTotals(tiers).map(({ event, amount, currency }, i) => <div key={i}>
        {eventName(event)} · {decimal(amount)} {currency ?? unknown}
      </div>)}
      <Table density="dense" aria-label={t('price_tiers')}>
        <TableHeader><TableRow>
          {prices.map(key => <TableHead key={key} numeric={key !== 'sku'}>{t(key)}</TableHead>)}
        </TableRow></TableHeader>
        <TableBody>{tiers.map((tier, i) => <TableRow key={i}>
          {prices.map(key => <TableCell key={key} numeric={key !== 'sku'}>{cell(tier, key)}</TableCell>)}
        </TableRow>)}</TableBody>
      </Table>
    </>}
  </div>
}
