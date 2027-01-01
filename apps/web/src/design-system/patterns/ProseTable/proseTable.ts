import styles from './ProseTable.module.css'

const name = (key: string): string => styles[key] ?? ''

/**
 * The class names of a table in written text. A chat answer draws it with React, a note with HTML from
 * Markdown; both take these, so there is one style.
 */
export const proseTable = {
  /** The box around the table: the only part that is swiped sideways. */
  tableScroller: name('tableScroller'),
  table: name('table'),
  tableHeadCell: name('tableHeadCell'),
  tableCell: name('tableCell'),
  tableRowAttention: name('tableRowAttention'),
  alignCenter: name('alignCenter'),
  alignRight: name('alignRight'),
  /** Added to the scroller on a page with 16 px edges: on the phone it runs to the right screen edge. */
  bleedEnd: name('bleedEnd'),
}

/**
 * The box inside a cell: short labels keep their natural width, longer values share the room left, and
 * running text gets a wider column in a table that is swiped anyway. A link counts by its label.
 */
export function proseTableContentClass(value: string): string {
  const classes = [name('cellContent')]
  if (value.length > 12) classes.push(name('longContent'))
  if (value.replace(/\]\([^)]*\)/g, ']').length > 40) classes.push(name('runningText'))
  return classes.join(' ')
}
