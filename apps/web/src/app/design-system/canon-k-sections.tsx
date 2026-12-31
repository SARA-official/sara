'use client'

import * as React from 'react'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  ActionRow,
  ActionRowList,
  Avatar,
  Badge,
  Button,
  Card,
  CodeBlock,
  ColorChoice,
  ColorSwatch,
  EditableValue,
  FilterMenu,
  FilterMenuGroup,
  FilterMenuSection,
  LABEL_COLORS,
  ListRail,
  ListRailGroup,
  ListRailHint,
  ListRailItem,
  ListRow,
  OptionSelect,
  PanelCard,
  PhoneFooterAction,
  SegmentedControl,
  SortMenu,
  Spinner,
  StatTile,
  StatusDot,
  TabNav,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  type SortDirection,
} from '@/design-system'

import { ImageGalleryPreview } from '@/design-system/patterns/ImageGallery/ImageGallery.preview'

import styles from './design-system-preview.module.css'
import type { PreviewLocale } from './preview-copy'

const COPY = {
  en: {
    title: 'Lists, filters and cards',
    description: 'Parts added when every route moved to the design system.',
    filter: 'Filter',
    sort: 'Sort',
    sortBy: 'Sort by',
    structure: 'Structure',
    grouped: 'Favourites first',
    flat: 'One list',
    close: 'Close',
    reset: 'Reset filters',
    show: 'Show results',
    results: (count: number) => `${count} results`,
    status: 'Status',
    open: 'Open',
    waiting: 'Waiting',
    done: 'Done',
    size: 'Size',
    all: 'All',
    small: 'Small',
    large: 'Large',
    period: 'Period',
    week: 'This week',
    month: 'This month',
    name: 'Name',
    lastContact: 'Last contact',
    az: 'A to Z',
    za: 'Z to A',
    newest: 'Newest first',
    oldest: 'Oldest first',
    contacts: 'Contacts',
    favourites: 'Favourites',
    labels: 'Labels',
    unknownCount: 'The count is not available',
    hint: 'Counts follow the current search.',
    overview: 'Overview',
    rules: 'Rules',
    expert: 'Expert settings',
    noteTitle: 'Notes of the quarterly review',
    noteText: 'Budget approved, two open questions about the timeline.',
    noteMeta: 'Yesterday, 16:20',
    rename: 'Rename',
    renameHint: 'The old name stays searchable',
    move: 'Move to folder',
    remove: 'Delete',
    tasks: 'Open tasks',
    tasksHint: '4 due this week',
    failed: 'Failed runs',
    cost: 'Cost this month',
    section: 'Connected accounts',
    sectionText: 'SARA reads mail and calendar from these accounts.',
    add: 'Add account',
    connected: 'Connected',
    attention: 'Sign in again',
    error: 'Not reachable',
    running: 'Synchronising',
    models: 'Language models',
    modelsText: 'Which model SARA uses for which step.',
    advanced: 'Technical details',
    color: 'Colour',
    log: 'Last answer of the interface',
    value: 'Set a due date',
    amount: 'Amount',
    news: 'New',
    note: 'The field grows with its text and has no grip.',
    pictures: 'Pictures',
    picture: (index: number) => `Picture ${index + 1}`,
    morePictures: (count: number) => `View ${count} more pictures`,
    viewer: { title: 'Picture, full screen', close: 'Close', download: 'Download', previous: 'Previous picture', next: 'Next picture', loading: 'Loading picture', failed: 'The picture cannot be shown.', position: (current: number, count: number) => `${current} of ${count}` },
  },
  de: {
    title: 'Listen, Filter und Karten',
    description: 'Teile, die beim Umzug aller Seiten auf das Design-System dazukamen.',
    filter: 'Filter',
    sort: 'Sortieren',
    sortBy: 'Sortieren nach',
    structure: 'Struktur',
    grouped: 'Favoriten zuerst',
    flat: 'Eine Liste',
    close: 'Schließen',
    reset: 'Filter zurücksetzen',
    show: 'Ergebnisse zeigen',
    results: (count: number) => `${count} Ergebnisse`,
    status: 'Status',
    open: 'Offen',
    waiting: 'Wartet',
    done: 'Erledigt',
    size: 'Größe',
    all: 'Alle',
    small: 'Klein',
    large: 'Groß',
    period: 'Zeitraum',
    week: 'Diese Woche',
    month: 'Dieser Monat',
    name: 'Name',
    lastContact: 'Letzter Kontakt',
    az: 'A bis Z',
    za: 'Z bis A',
    newest: 'Neueste zuerst',
    oldest: 'Älteste zuerst',
    contacts: 'Kontakte',
    favourites: 'Favoriten',
    labels: 'Labels',
    unknownCount: 'Die Anzahl ist nicht verfügbar',
    hint: 'Die Zahlen folgen der aktuellen Suche.',
    overview: 'Übersicht',
    rules: 'Regeln',
    expert: 'Experteneinstellungen',
    noteTitle: 'Notizen zum Quartalsreview',
    noteText: 'Budget freigegeben, zwei offene Fragen zum Zeitplan.',
    noteMeta: 'Gestern, 16:20',
    rename: 'Umbenennen',
    renameHint: 'Der alte Name bleibt auffindbar',
    move: 'In Ordner verschieben',
    remove: 'Löschen',
    tasks: 'Offene Aufgaben',
    tasksHint: '4 diese Woche fällig',
    failed: 'Fehlgeschlagene Läufe',
    cost: 'Kosten in diesem Monat',
    section: 'Verbundene Konten',
    sectionText: 'Aus diesen Konten liest SARA Mail und Kalender.',
    add: 'Konto hinzufügen',
    connected: 'Verbunden',
    attention: 'Neu anmelden',
    error: 'Nicht erreichbar',
    running: 'Wird synchronisiert',
    models: 'Sprachmodelle',
    modelsText: 'Welches Modell SARA für welchen Schritt nutzt.',
    advanced: 'Technische Details',
    color: 'Farbe',
    log: 'Letzte Antwort der Schnittstelle',
    value: 'Fälligkeit setzen',
    amount: 'Betrag',
    news: 'Neu',
    note: 'Das Feld wächst mit dem Text und hat keinen Anfasser.',
    pictures: 'Bilder',
    picture: (index: number) => `Bild ${index + 1}`,
    morePictures: (count: number) => `${count} weitere Bilder ansehen`,
    viewer: { title: 'Bild im Vollbild', close: 'Schließen', download: 'Herunterladen', previous: 'Vorheriges Bild', next: 'Nächstes Bild', loading: 'Bild wird geladen', failed: 'Das Bild kann nicht angezeigt werden.', position: (current: number, count: number) => `${current} von ${count}` },
  },
} as const

const stack: React.CSSProperties = { display: 'grid', gap: 'var(--sara-space-3)', minInlineSize: 0 }
const row: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--sara-space-3)' }
const tiles: React.CSSProperties = {
  display: 'grid',
  gap: 'var(--sara-space-3)',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, var(--sara-measure-popover-2xs)), 1fr))',
}
const pane: React.CSSProperties = {
  maxInlineSize: 'var(--sara-measure-sidebar)',
  background: 'hsl(var(--sara-color-bg-recessed))',
}

type Copy = (typeof COPY)[PreviewLocale]

function MenusPreview({ copy }: { copy: Copy }) {
  const [status, setStatus] = React.useState<string[]>(['open'])
  const [size, setSize] = React.useState<string[]>(['all'])
  const [period, setPeriod] = React.useState('')
  const [sort, setSort] = React.useState('name')
  const [direction, setDirection] = React.useState<SortDirection>('asc')
  const [structure, setStructure] = React.useState('grouped')
  const active = status.length + (size[0] === 'all' ? 0 : 1) + (period === '' ? 0 : 1)
  return (
    <div style={row}>
      <FilterMenu
        label={copy.filter}
        title={copy.filter}
        closeLabel={copy.close}
        activeCount={active}
        resetLabel={copy.reset}
        onReset={() => {
          setStatus([])
          setSize(['all'])
          setPeriod('')
        }}
        summary={copy.results(12)}
        doneLabel={copy.show}
        data-testid="preview-filter-menu"
      >
        <FilterMenuGroup
          label={copy.status}
          value={status}
          onValueChange={setStatus}
          options={[
            { value: 'open', label: copy.open, count: 12 },
            { value: 'waiting', label: copy.waiting, count: 3 },
            { value: 'done', label: copy.done, count: '?', countTitle: copy.unknownCount },
          ]}
        />
        <FilterMenuGroup
          label={copy.size}
          mode="single"
          value={size}
          onValueChange={setSize}
          options={[
            { value: 'all', label: copy.all },
            { value: 'small', label: copy.small },
            { value: 'large', label: copy.large },
          ]}
        />
        <FilterMenuSection label={copy.period}>
          <OptionSelect
            aria-label={copy.period}
            size="sm"
            value={period}
            onValueChange={setPeriod}
            options={[
              { value: '', label: copy.all },
              { value: 'week', label: copy.week },
              { value: 'month', label: copy.month },
            ]}
          />
        </FilterMenuSection>
      </FilterMenu>
      <SortMenu
        label={sort === 'name' ? (direction === 'asc' ? copy.az : copy.za) : copy.lastContact}
        title={copy.sort}
        closeLabel={copy.close}
        sortLabel={copy.sortBy}
        value={sort}
        direction={direction}
        onSortChange={(next, nextDirection) => {
          setSort(next)
          setDirection(nextDirection)
        }}
        options={[
          { value: 'name', label: copy.name, icon: 'entity.contact', directionLabels: { asc: copy.az, desc: copy.za } },
          {
            value: 'last',
            label: copy.lastContact,
            icon: 'status.pending',
            naturalDirection: 'desc',
            directionLabels: { asc: copy.oldest, desc: copy.newest },
          },
        ]}
        sections={[
          {
            id: 'structure',
            label: copy.structure,
            value: structure,
            onValueChange: setStructure,
            options: [
              { value: 'grouped', label: copy.grouped, icon: 'action.structureGrouped' },
              { value: 'flat', label: copy.flat, icon: 'action.structureFlat' },
            ],
          },
        ]}
        data-testid="preview-sort-menu"
      />
    </div>
  )
}

function ListsPreview({ copy }: { copy: Copy }) {
  const [current, setCurrent] = React.useState('all')
  const [note, setNote] = React.useState(0)
  return (
    <div style={tiles}>
      <div style={pane}>
        <ListRail label={copy.contacts}>
          <ListRailGroup>
            <ListRailItem icon="navigation.contacts" label={copy.all} count="1.204" current={current === 'all'} onClick={() => setCurrent('all')} />
            <ListRailItem icon="action.favourite" label={copy.favourites} count={18} current={current === 'fav'} onClick={() => setCurrent('fav')} />
            <ListRailItem icon="status.pending" label={copy.waiting} count={3} countTone="attention" current={current === 'wait'} onClick={() => setCurrent('wait')} />
          </ListRailGroup>
          <ListRailGroup heading={copy.labels} collapsible>
            {LABEL_COLORS.slice(0, 3).map((color, index) => (
              <ListRailItem
                key={color}
                leading={<ColorSwatch color={color} />}
                label={`${copy.labels} ${index + 1}`}
                countUnknown={index === 2}
                countTitle={index === 2 ? copy.unknownCount : undefined}
                count={index === 2 ? undefined : 4 + index}
                depth={index === 1 ? 1 : 0}
                current={current === color}
                onClick={() => setCurrent(color)}
              />
            ))}
          </ListRailGroup>
          <ListRailHint>{copy.hint}</ListRailHint>
        </ListRail>
      </div>
      <Card flush>
        {[0, 1].map((index) => (
          <ListRow
            key={index}
            selected={note === index}
            title={copy.noteTitle}
            preview={copy.noteText}
            meta={copy.noteMeta}
            onClick={() => setNote(index)}
          />
        ))}
        <ListRow density="compact" leading={<ColorSwatch color="green" />} title={copy.noteTitle} divider="none" />
      </Card>
      <Card flush>
        <ActionRowList label={copy.noteTitle}>
          <ActionRow icon="action.edit" label={copy.rename} description={copy.renameHint} />
          <ActionRow icon="action.moveToFolder" iconFrame label={copy.move} trailing={copy.all} />
          <ActionRow icon="action.delete" label={copy.remove} tone="danger" />
        </ActionRowList>
        <ActionRowList divider="none">
          <ActionRow density="compact" icon="action.moveToFolder" label={copy.move} trailing={4} />
          <ActionRow density="compact" icon="action.delete" label={copy.remove} tone="danger" />
        </ActionRowList>
      </Card>
    </div>
  )
}

function CardsPreview({ copy }: { copy: Copy }) {
  const [pressed, setPressed] = React.useState(true)
  return (
    <div style={stack}>
      <div style={tiles}>
        <StatTile label={copy.tasks} value="31" hint={copy.tasksHint} icon="entity.task" />
        <StatTile label={copy.failed} value="2" tone="danger" onSelect={() => setPressed((on) => !on)} pressed={pressed} />
        <StatTile label={copy.cost} value="4,20 €" size="sm" />
      </div>
      <PanelCard
        size="lg"
        icon="entity.integration"
        title={copy.section}
        description={copy.sectionText}
        actions={
          <Button size="sm" variant="secondary" leadingIcon="action.create">
            {copy.add}
          </Button>
        }
      >
        <div style={row}>
          <StatusDot tone="success">{copy.connected}</StatusDot>
          <StatusDot tone="warning">{copy.attention}</StatusDot>
          <StatusDot tone="danger">{copy.error}</StatusDot>
          <span style={{ ...row, gap: 'var(--sara-space-1)' }}>
            <Spinner decorative />
            {copy.running}
          </span>
        </div>
      </PanelCard>
      <Accordion type="multiple" variant="card" defaultValue={['models']}>
        <AccordionItem value="models">
          <AccordionTrigger description={copy.modelsText} aside={<Badge size="xs" icon={false}>{3}</Badge>}>
            {copy.models}
          </AccordionTrigger>
          <AccordionContent>
            <Accordion type="multiple" variant="plain">
              <AccordionItem value="details">
                <AccordionTrigger>{copy.advanced}</AccordionTrigger>
                <AccordionContent>{copy.modelsText}</AccordionContent>
              </AccordionItem>
            </Accordion>
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="section">
          <AccordionTrigger>{copy.section}</AccordionTrigger>
          <AccordionContent>{copy.sectionText}</AccordionContent>
        </AccordionItem>
      </Accordion>
      <CodeBlock label={copy.log} maxHeight="sm">
        {JSON.stringify({ status: 'ok', items: [{ id: 1, state: 'open' }, { id: 2, state: 'done' }] }, null, 2)}
      </CodeBlock>
    </div>
  )
}

function ControlsPreview({ copy }: { copy: Copy }) {
  const [color, setColor] = React.useState<string>('green')
  const [direction, setDirection] = React.useState<'ascending' | 'descending'>('descending')
  const [view, setView] = React.useState('overview')
  return (
    <div style={stack}>
      <TabNav
        label={copy.section}
        items={[
          { href: '#canon-k-catalogue-title', label: copy.overview, current: true },
          { href: '#canon-k-rules', label: copy.rules, aside: 6 },
          { href: '#canon-k-expert', label: copy.expert },
        ]}
      />
      <SegmentedControl
        label={copy.section}
        narrow="wrap"
        value={view}
        onValueChange={setView}
        options={[
          { value: 'overview', label: copy.overview, count: 12, countLabel: copy.results(12) },
          { value: 'rules', label: copy.rules },
          { value: 'expert', label: copy.expert },
        ]}
      />
      <div style={row}>
        <Button variant="ghost" appearance="link" tone="accent" flush>
          {copy.all}
        </Button>
        <Button variant="neutral" size="sm" aria-current="page">
          {copy.overview}
        </Button>
        <Button variant="ghost" layout="stacked" leadingIcon="action.moveToFolder">
          {copy.move}
        </Button>
        <Button variant="ghost" layout="tile" leadingIcon="action.moveToFolder">
          {copy.move}
        </Button>
        <Button variant="ghost" size="xs" iconOnly avatar={<Avatar size="xs" name="Sara" decorative />} aria-label="SARA" />
        <Avatar shape="square" size="md" name={copy.name} />
      </div>
      <ColorChoice
        label={copy.color}
        value={color}
        onValueChange={setColor}
        options={LABEL_COLORS.map((key) => ({ value: key, label: key, swatch: `hsl(var(--sara-color-label-${key}))` }))}
      />
      <div style={row}>
        <PhoneFooterAction icon="navigation.views" label={copy.overview} aria-current="page" />
        <PhoneFooterAction icon="action.create" label={copy.news} emphasis="primary" />
        <PhoneFooterAction icon="action.filterList" label={copy.filter} badge={2} />
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{copy.name}</TableHead>
            <TableHead>{copy.lastContact}</TableHead>
            <TableHead
              numeric
              sortDirection={direction}
              onSort={() => setDirection((now) => (now === 'ascending' ? 'descending' : 'ascending'))}
            >
              {copy.amount}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>{copy.contacts}</TableCell>
            <TableCell>
              <EditableValue>{copy.value}</EditableValue>
            </TableCell>
            <TableCell numeric>1.204,00</TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <Textarea autoGrow rows={2} aria-label={copy.noteTitle} defaultValue={copy.note} />
    </div>
  )
}

export function CanonKSections({ locale }: { locale: PreviewLocale }) {
  const copy = COPY[locale]
  const sections: Array<[string, React.ReactNode]> = [
    ['FilterMenu, SortMenu, OptionSelect', <MenusPreview key="menus" copy={copy} />],
    ['ListRail, ListRow, ActionRow', <ListsPreview key="lists" copy={copy} />],
    ['StatTile, PanelCard, StatusDot, Spinner, Accordion, CodeBlock', <CardsPreview key="cards" copy={copy} />],
    ['ImageRows, ImageViewer', <ImageGalleryPreview key="pictures" label={copy.pictures} name={copy.picture} more={copy.morePictures} labels={copy.viewer} />],
    ['TabNav, Button, ColorChoice, PhoneFooterAction, Table, EditableValue', <ControlsPreview key="controls" copy={copy} />],
  ]
  return (
    <>
      <div className={styles.catalogueHeading}>
        <h2 id="canon-k-catalogue-title">{copy.title}</h2>
        <p>{copy.description}</p>
      </div>
      <div className={styles.layoutList}>
        {sections.map(([name, node]) => (
          <div key={name} className={styles.layoutSection} data-canon-k-section={name.split(',')[0]}>
            <div className={styles.sectionHeading}>
              <h3>{name}</h3>
            </div>
            {node}
          </div>
        ))}
      </div>
    </>
  )
}
