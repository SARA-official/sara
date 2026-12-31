'use client'
import { useLocale, useTranslations } from 'next-intl'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'
import type { ChartTable } from './source'
import styles from '../ChartViewer.module.css'
export function ChartDataTable({
  table,
  title,
}: {
  table: ChartTable
  title: string
}) {
  const t = useTranslations('chat')
  const locale = useLocale()
  const caption = t('artifact.chart.sourceDataCaption', {
    title,
    count: table.rows.length,
  })
  return (
    <div
      className={styles.tableScroll}
      role="region"
      aria-label={caption}
      tabIndex={0}
    >
      <Table containerClassName={styles.sourceDataContainer}>
        <TableCaption>{caption}</TableCaption>
        <TableHeader>
          <TableRow>
            {table.columns.map((c) => (
              <TableHead
                scope="col"
                key={c.key}
                numeric={c.type === 'number'}
              >
                {c.label}
                {c.unit ? ` · ${c.unit}` : ''}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody
          emptyColumnCount={Math.max(1, table.columns.length)}
          emptyState={{
            state: 'empty',
            title: t('artifact.chart.emptyData'),
            description: null,
          }}
        >
          {table.rows.map((row, i) => (
            <TableRow key={i}>
              {table.columns.map((c) => (
                <TableCell
                  key={c.key}
                  numeric={c.type === 'number'}
                >
                  {row[c.key] === null || row[c.key] === undefined
                    ? '?'
                    : typeof row[c.key] === 'number'
                      ? new Intl.NumberFormat(locale, {
                          maximumFractionDigits: 20,
                        }).format(row[c.key] as number)
                      : String(row[c.key])}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}
