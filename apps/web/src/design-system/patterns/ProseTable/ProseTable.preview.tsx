import { proseTable, proseTableContentClass } from './proseTable'

const COPY = {
  en: { head: ['Item', 'Owner', 'Due', 'Amount', 'Comment'], row: ['Offer', 'Sales', '31.12.', '1,200', 'A longer remark that wraps inside its cell.'] },
  de: { head: ['Posten', 'Zuständig', 'Fällig', 'Betrag', 'Anmerkung'], row: ['Angebot', 'Vertrieb', '31.12.', '1.200', 'Eine längere Anmerkung, die in ihrer Zelle umbricht.'] },
} as const

export function ProseTablePreview({ locale }: { locale: 'en' | 'de' }) {
  const copy = COPY[locale]
  return (
    <div className={proseTable.tableScroller}>
      <table className={proseTable.table}>
        <thead>
          <tr>
            {copy.head.map((text) => (
              <th key={text} scope="col" className={proseTable.tableHeadCell}>
                <div className={proseTableContentClass(text)}>{text}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            {copy.row.map((text) => (
              <td key={text} className={proseTable.tableCell}>
                <div className={proseTableContentClass(text)}>{text}</div>
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  )
}
