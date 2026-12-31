'use client'

import * as React from 'react'

import { FilePicker } from './FilePicker'
import type { FilePickerFilter, FilePickerItem, FilePickerLabels, FilePickerSection } from './FilePicker'
import styles from './FilePicker.preview.module.css'

type Locale = 'de' | 'en'

const MB = 1024 * 1024
const DAY = 86_400_000
const EXTS = ['pdf', 'docx', 'xlsx', 'png', 'jpg', 'zip', 'txt'] as const
const TYPE_OF: Record<string, string> = {
  pdf: 'pdf',
  docx: 'documents',
  xlsx: 'documents',
  txt: 'documents',
  png: 'images',
  jpg: 'images',
  zip: 'other',
}

const COPY = {
  de: {
    title: 'Dateien anhängen',
    back: 'Zurück zur E-Mail',
    clear: 'Suche löschen',
    filtersName: 'Dateityp',
    list: 'Dateien',
    upload: 'Datei hochladen oder hierher ziehen',
    uploaded: 'Gerade hochgeladen',
    related: 'Kontakt',
    done: 'Fertig',
    trayEmpty: 'Nichts ausgewählt, Limit 25 MB pro Mail',
    empty: 'Es gibt noch keine Dateien',
    filteredEmpty: 'Keine Dateien passen zu deiner Suche',
    filters: ['Alle', 'Bilder', 'PDF', 'Dokumente', 'Andere'],
    sections: ['Für diesen Kontakt', 'Zuletzt benutzt', 'Alle Dateien'],
    names: ['Angebot', 'Mietvertrag', 'Grundriss', 'Energieausweis', 'Rechnung', 'Protokoll', 'Foto Wohnzimmer', 'Exposé'],
    placeholder: (n: number) => `${n.toLocaleString('de-AT')} Dateien durchsuchen`,
    tray: (c: number, b: number) => `${c} ausgewählt, ${(b / MB).toFixed(1).replace('.', ',')} MB von 25 MB`,
    meta: (ext: string, b: number, days: number) =>
      `${ext.toUpperCase()}, ${(b / MB).toFixed(1).replace('.', ',')} MB, ${days === 0 ? 'heute' : `vor ${days} Tagen`}`,
    cap: ['Ebene im Drawer, 3 Abschnitte, Auswahl, Upload', 'Spalte, flache Liste, endloses Laden', 'Laden', 'Leer', 'Telefon, 390 px'],
  },
  en: {
    title: 'Attach files',
    back: 'Back to the email',
    clear: 'Clear search',
    filtersName: 'File type',
    list: 'Files',
    upload: 'Upload a file or drop it here',
    uploaded: 'Just uploaded',
    related: 'Contact',
    done: 'Done',
    trayEmpty: 'Nothing selected, limit 25 MB per mail',
    empty: 'There are no files yet',
    filteredEmpty: 'No files match your search',
    filters: ['All', 'Images', 'PDF', 'Documents', 'Other'],
    sections: ['For this contact', 'Recently used', 'All files'],
    names: ['Offer', 'Lease', 'Floor plan', 'Energy certificate', 'Invoice', 'Minutes', 'Living room photo', 'Brochure'],
    placeholder: (n: number) => `Search ${n.toLocaleString('en')} files`,
    tray: (c: number, b: number) => `${c} selected, ${(b / MB).toFixed(1)} MB of 25 MB`,
    meta: (ext: string, b: number, days: number) =>
      `${ext.toUpperCase()}, ${(b / MB).toFixed(1)} MB, ${days === 0 ? 'today' : `${days} days ago`}`,
    cap: ['Drawer layer, 3 sections, selection, upload', 'Column, flat list, infinite loading', 'Loading', 'Empty', 'Phone, 390 px'],
  },
} as const

const NOW = Date.UTC(2026, 10, 11)

function makeItems(names: readonly string[], count: number): FilePickerItem[] {
  return Array.from({ length: count }, (_, i) => {
    const ext = EXTS[i % EXTS.length]
    return {
      id: `f${i}`,
      title: `${names[i % names.length]} ${i + 1}.${ext}`,
      ext,
      type: TYPE_OF[ext],
      sizeBytes: Math.round((0.2 + ((i * 37) % 90) / 20) * MB),
      createdAt: NOW - ((i * 3) % 400) * DAY,
      contactRelated: i < 5,
    }
  })
}

function useCopyKit(locale: Locale) {
  const c = COPY[locale]
  const labels: FilePickerLabels = {
    title: c.title,
    back: c.back,
    clearSearch: c.clear,
    filters: c.filtersName,
    list: c.list,
    upload: c.upload,
    uploaded: c.uploaded,
    contactRelated: c.related,
    done: c.done,
    trayEmpty: c.trayEmpty,
    tray: (count, bytes) => c.tray(count, bytes),
    empty: c.empty,
    filteredEmpty: c.filteredEmpty,
  }
  const formatMeta = (item: FilePickerItem) =>
    c.meta(item.ext, item.sizeBytes, Math.round((NOW - Number(item.createdAt)) / DAY))
  const filters: FilePickerFilter[] = ['all', 'images', 'pdf', 'documents', 'other'].map((value, i) => ({
    value,
    label: c.filters[i],
  }))
  return { c, labels, formatMeta, filters }
}

/** A fake "server": filters by query and type, pages 30 at a time with a delay. */
function useFakeServer(all: FilePickerItem[]) {
  const [query, setQuery] = React.useState('')
  const [filter, setFilter] = React.useState('all')
  const [shown, setShown] = React.useState(30)
  const [loading, setLoading] = React.useState(false)
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  React.useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  const matches = React.useMemo(
    () =>
      all.filter(
        (item) =>
          (filter === 'all' || item.type === filter) &&
          item.title.toLowerCase().includes(query.trim().toLowerCase())
      ),
    [all, query, filter]
  )
  const reset = (fn: () => void) => {
    fn()
    setShown(30)
  }
  return {
    query,
    filter,
    matches,
    items: matches.slice(0, shown),
    hasMore: shown < matches.length,
    loading,
    setQuery: (q: string) => reset(() => setQuery(q)),
    setFilter: (f: string) => reset(() => setFilter(f)),
    loadMore: () => {
      setLoading(true)
      timer.current = setTimeout(() => {
        setShown((n) => n + 30)
        setLoading(false)
      }, 700)
    },
  }
}

function useSelection() {
  const [ids, setIds] = React.useState<string[]>([])
  return {
    ids,
    toggle: (id: string) =>
      setIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id])),
  }
}

function Layer({ locale, layout, archive = false }: { locale: Locale; layout: 'layer' | 'column'; archive?: boolean }) {
  const { c, labels, formatMeta, filters } = useCopyKit(locale)
  if (archive) {
    labels.title = locale === 'de' ? 'Outlook-Export importieren' : 'Import Outlook export'
    labels.upload = locale === 'de' ? 'Eine OLM- oder PST-Datei auswählen' : 'Choose one OLM or PST file'
  }
  const all = React.useMemo(() => makeItems(c.names, 120), [c.names])
  const server = useFakeServer(all)
  const selection = useSelection()
  const uploadCount = React.useRef(0)

  const sections: FilePickerSection[] | undefined =
    layout === 'layer' && !server.query && server.filter === 'all'
      ? [
          { id: 'contact', label: c.sections[0], items: server.items.slice(0, 5) },
          { id: 'recent', label: c.sections[1], items: server.items.slice(5, 9) },
          { id: 'all', label: c.sections[2], items: server.items.slice(9) },
        ]
      : undefined

  return (
    <FilePicker
      layout={layout}
      items={server.items}
      sections={sections}
      selectedIds={selection.ids}
      onToggle={selection.toggle}
      query={server.query}
      onQueryChange={server.setQuery}
      placeholder={c.placeholder(all.length)}
      filters={filters}
      filter={server.filter}
      onFilterChange={server.setFilter}
      hasMore={server.hasMore}
      loading={server.loading}
      onLoadMore={server.loadMore}
      onUpload={(files) =>
        new Promise((resolve) =>
          setTimeout(() => {
            uploadCount.current += 1
            resolve(
              files.map((file, i) => ({
                id: `up${uploadCount.current}-${i}`,
                title: file.name,
                ext: file.name.split('.').pop() ?? 'file',
                sizeBytes: file.size,
                createdAt: NOW,
              }))
            )
          }, 600)
        )
      }
      accept={archive ? '.olm,.pst' : undefined}
      multiple={!archive}
      doneDisabled={archive && selection.ids.length === 0}
      maxTotalBytes={25 * MB}
      onDone={() => undefined}
      onBack={() => undefined}
      formatMeta={formatMeta}
      labels={labels}
    />
  )
}

function Static({ locale, kind }: { locale: Locale; kind: 'loading' | 'empty' }) {
  const { c, labels, formatMeta } = useCopyKit(locale)
  return (
    <FilePicker
      layout="layer"
      items={[]}
      selectedIds={[]}
      onToggle={() => undefined}
      query=""
      onQueryChange={() => undefined}
      placeholder={c.placeholder(0)}
      loading={kind === 'loading'}
      maxTotalBytes={25 * MB}
      onDone={() => undefined}
      onBack={() => undefined}
      formatMeta={formatMeta}
      labels={labels}
    />
  )
}

export function FilePickerPreview({ locale }: { locale: Locale }) {
  const cap = COPY[locale].cap
  const cells: Array<[string, React.ReactNode, boolean?]> = [
    [cap[0], <Layer key="a" locale={locale} layout="layer" />],
    [cap[1], <Layer key="b" locale={locale} layout="column" />],
    [cap[2], <Static key="c" locale={locale} kind="loading" />],
    [cap[3], <Static key="d" locale={locale} kind="empty" />],
    [cap[4], <Layer key="e" locale={locale} layout="layer" />, true],
    [locale === 'de' ? 'Outlook-Export, eine Datei' : 'Outlook export, one file', <Layer key="f" locale={locale} layout="layer" archive />],
  ]
  return (
    <div className={styles.grid}>
      {cells.map(([caption, node, phone]) => (
        <div key={caption} className={styles.cell}>
          <p className={styles.caption}>{caption}</p>
          <div className={phone ? `${styles.frame} ${styles.phone}` : styles.frame}>{node}</div>
        </div>
      ))}
    </div>
  )
}
