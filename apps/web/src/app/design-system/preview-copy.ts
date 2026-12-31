export type PreviewLocale = 'en' | 'de'

export const PREVIEW_PRIMITIVE_FAMILIES = [
  'SaraIcon',
  'Button',
  'Input',
  'Textarea',
  'Label',
  'Field',
  'Checkbox',
  'RadioGroup',
  'Switch',
  'Dialog',
  'AlertDialog',
  'Sheet',
  'Popover',
  'Tooltip',
  'DropdownMenu',
  'Toast',
  'Badge',
  'Card',
  'Table',
  'EmptyState',
  'Skeleton',
  'Progress',
  'SaraLogo',
  'Avatar',
  'Separator',
  'Tabs',
  'Select',
  'Combobox',
  'Command',
  'Accordion',
  'ScrollArea',
] as const

export type PreviewPrimitiveFamily = (typeof PREVIEW_PRIMITIVE_FAMILIES)[number]

type SelectSize = 'xs' | 'sm' | 'md' | 'lg'
type SelectState = 'default' | 'disabled' | 'loading' | 'invalid'
type ComboboxState = 'single' | 'multiple' | 'loading' | 'empty' | 'error' | 'disabled' | 'invalid'

export interface PreviewCopy {
  pageTitle: string
  pageDescription: string
  internalLabel: string
  controlsTitle: string
  controlsDescription: string
  languageEnglish: string
  languageGerman: string
  locale: string
  theme: string
  themeLight: string
  themeSystem: string
  themeDark: string
  themeDarkFuture: string
  resolvedTheme: string
  density: string
  comfortable: string
  compact: string
  contrast: string
  contrastNormal: string
  contrastHigh: string
  contrastNoOp: string
  textScale: string
  textNormal: string
  textLarge: string
  textXLarge: string
  readingSpacing: string
  spacingNormal: string
  spacingIncreased: string
  reducedMotion: string
  motionSystem: string
  motionAlways: string
  longText: string
  focusMode: string
  errorMode: string
  off: string
  on: string
  syntheticData: string
  tokenSection: string
  primitiveSection: string
  primitiveFamilies: Record<PreviewPrimitiveFamily, string>
  colors: string
  typography: string
  spacing: string
  radii: string
  elevation: string
  motion: string
  zIndex: string
  sectionFailed: string
  retrySection: string
  variantsAndStates: string
  loading: string
  disabled: string
  invalid: string
  required: string
  inputLabel: string
  inputPlaceholder: string
  inputError: string
  textAreaLabel: string
  textAreaPlaceholder: string
  checkboxOff: string
  checkboxOn: string
  checkboxMixed: string
  radioLegend: string
  radioInvalid: string
  radioDisabled: string
  radioLoading: string
  switchOff: string
  switchOn: string
  switchInvalid: string
  switchDisabled: string
  switchLoading: string
  optionAlpha: string
  optionBeta: string
  optionGamma: string
  openDialog: string
  dialogTitle: string
  dialogDescription: string
  dialogBody: string
  continue: string
  close: string
  delete: string
  cancel: string
  confirm: string
  alertTitle: string
  alertConsequence: string
  openSheet: string
  sheetTitle: string
  sheetDescription: string
  apply: string
  openPopover: string
  tooltipLabel: string
  tooltipContent: string
  openMenu: string
  menuLabel: string
  edit: string
  copy: string
  copyDescription: string
  thumbsUp: string
  thumbsDown: string
  toastProvider: string
  toastViewport: string
  toastTitle: string
  toastDescription: string
  undo: string
  undoAlt: string
  badge: string
  statusRunning: string
  cardTitle: string
  cardDescription: string
  sectionTitle: string
  sectionDescription: string
  tableCaption: string
  tableTitle: string
  tableStatus: string
  tableRowTitle: string
  tableRowStatus: string
  tableDangerStatus: string
  emptyTitle: string
  emptyDescription: string
  missingEvidence: string
  create: string
  progressLabel: string
  progressStatus: string
  progressIndeterminate: string
  progressWaiting: string
  avatarPlaceholder: string
  avatarName: string
  separatorRegion: string
  separatorMetadata: string
  separatorRecords: string
  tabsDisabled: string
  tabOverview: string
  tabEvidence: string
  tabActivity: string
  tabOverviewContent: string
  tabEvidenceContent: string
  tabActivityContent: string
  selectLabel: string
  selectDisabled: string
  selectLoading: string
  selectGroup: string
  selectPlaceholder: string
  selectInvalid: string
  selectGuidance: string
  selectSizeLabels: Record<SelectSize, string>
  selectStateLabels: Record<SelectState, string>
  comboboxLabel: string
  comboboxPlaceholder: string
  comboboxSearch: string
  comboboxLoading: string
  comboboxEmpty: string
  comboboxError: string
  comboboxStateLabels: Record<ComboboxState, string>
  retry: string
  commandOpen: string
  commandLabel: string
  commandTitle: string
  commandDescription: string
  commandSearch: string
  commandEmpty: string
  commandGroup: string
  commandKeyboardHelp: string
  commandResultCount: (count: number) => string
  accordionSingle: string
  accordionMultiple: string
  accordionDisabled: string
  accordionQuestionOne: string
  accordionAnswerOne: string
  accordionQuestionTwo: string
  accordionAnswerTwo: string
  scrollVertical: string
  scrollHorizontal: string
  scrollBoth: string
  noCustomerData: string
}

export const PREVIEW_COPY = {
  en: {
    pageTitle: 'SARA design system',
    pageDescription:
      'A deterministic preview of tokens, public primitives, states, and accessibility modes.',
    internalLabel: 'Internal preview · direct URL only',
    controlsTitle: 'Preview modes',
    controlsDescription:
      'These controls affect only this preview container and do not persist preferences.',
    languageEnglish: 'English',
    languageGerman: 'Deutsch',
    locale: 'Locale',
    theme: 'Theme preference',
    themeLight: 'Light',
    themeSystem: 'System',
    themeDark: 'Dark',
    themeDarkFuture: 'Future option — disabled',
    resolvedTheme: 'Resolved theme: light',
    density: 'Density',
    comfortable: 'Comfortable',
    compact: 'Compact',
    contrast: 'Contrast',
    contrastNormal: 'Normal',
    contrastHigh: 'High',
    contrastNoOp:
      'High contrast is intentional plumbing-only and currently has no visual effect (resolved D-01).',
    textScale: 'Text scale',
    textNormal: 'Normal',
    textLarge: 'Large',
    textXLarge: 'Extra large',
    readingSpacing: 'Reading spacing',
    spacingNormal: 'Normal',
    spacingIncreased: 'Increased',
    reducedMotion: 'Reduced motion',
    motionSystem: 'System',
    motionAlways: 'Always',
    longText: 'Long-text mode',
    focusMode: 'Focus mode',
    errorMode: 'Error mode',
    off: 'Off',
    on: 'On',
    syntheticData:
      'All examples use synthetic fixture data. No customer data or network request is used.',
    tokenSection: 'Token galleries',
    primitiveSection: 'Public primitive catalogue',
    primitiveFamilies: {
      SaraIcon: 'SaraIcon',
      Button: 'Button',
      Input: 'Input',
      Textarea: 'Textarea',
      Label: 'Label',
      Field: 'Field',
      Checkbox: 'Checkbox',
      RadioGroup: 'Radio group',
      Switch: 'Switch',
      Dialog: 'Dialog',
      AlertDialog: 'Alert dialog',
      Sheet: 'Sheet',
      Popover: 'Popover',
      Tooltip: 'Tooltip',
      DropdownMenu: 'Dropdown menu',
      Toast: 'Toast',
      Badge: 'Badge',
      Card: 'Card',
      Table: 'Table',
      EmptyState: 'Empty state',
      Skeleton: 'Skeleton',
      Progress: 'Progress',
      SaraLogo: 'SARA mark',
      Avatar: 'Avatar',
      Separator: 'Separator',
      Tabs: 'Tabs',
      Select: 'Select',
      Combobox: 'Combobox',
      Command: 'Command',
      Accordion: 'Accordion',
      ScrollArea: 'Scroll area',
    },
    colors: 'Semantic colors',
    typography: 'Typography',
    spacing: 'Spacing',
    radii: 'Radii',
    elevation: 'Elevation',
    motion: 'Motion',
    zIndex: 'Z-index',
    sectionFailed: 'This preview section failed to render.',
    retrySection: 'Retry section',
    variantsAndStates: 'Variants, sizes, and meaningful states are shown with synthetic copy.',
    loading: 'Loading',
    disabled: 'Disabled',
    invalid: 'Invalid value',
    required: 'Required',
    inputLabel: 'Search label',
    inputPlaceholder: 'Search synthetic records',
    inputError: 'Enter a complete synthetic reference.',
    textAreaLabel: 'Evidence note',
    textAreaPlaceholder: 'Write a synthetic evidence note',
    checkboxOff: 'Unchecked',
    checkboxOn: 'Checked',
    checkboxMixed: 'Indeterminate',
    radioLegend: 'Notification frequency',
    radioInvalid: 'Notification frequency with an error',
    radioDisabled: 'Disabled notification frequency',
    radioLoading: 'Loading notification frequency',
    switchOff: 'Notifications off',
    switchOn: 'Notifications on',
    switchInvalid: 'Invalid notification setting',
    switchDisabled: 'Disabled notification setting',
    switchLoading: 'Loading notification setting',
    optionAlpha: 'Immediate',
    optionBeta: 'Daily summary',
    optionGamma: 'Weekly summary',
    openDialog: 'Open dialog',
    dialogTitle: 'Review synthetic change',
    dialogDescription: 'Confirm the proposed preview action.',
    dialogBody: 'This demonstration does not change product data.',
    continue: 'Continue',
    close: 'Close',
    delete: 'Delete',
    cancel: 'Cancel',
    confirm: 'Confirm deletion',
    alertTitle: 'Delete synthetic record?',
    alertConsequence: 'This preview action is not persisted.',
    openSheet: 'Open sheet',
    sheetTitle: 'Filter synthetic evidence',
    sheetDescription: 'Choose preview-only filter values.',
    apply: 'Apply filters',
    openPopover: 'Open popover',
    tooltipLabel: 'Show keyboard help',
    tooltipContent: 'Keyboard help appears on focus and hover.',
    openMenu: 'Open actions',
    menuLabel: 'Synthetic record actions',
    edit: 'Edit record',
    copy: 'Copy reference',
    copyDescription: 'Copy the reference to this preview record to your clipboard.',
    thumbsUp: 'Thumbs up',
    thumbsDown: 'Thumbs down',
    toastProvider: 'Preview notifications',
    toastViewport: 'Notification area',
    toastTitle: 'Synthetic update saved',
    toastDescription: 'The preview state was updated locally.',
    undo: 'Undo',
    undoAlt: 'Undo the preview update',
    badge: 'Preview',
    statusRunning: 'Running',
    cardTitle: 'Synthetic evidence summary',
    cardDescription: 'A calm surface with no elevation.',
    sectionTitle: 'Semantic section',
    sectionDescription: 'Sections keep heading order without forcing card styling.',
    tableCaption: 'Synthetic review queue',
    tableTitle: 'Title',
    tableStatus: 'Status',
    tableRowTitle: 'Review accessibility notes',
    tableRowStatus: 'Ready',
    tableDangerStatus: 'No consumer, jobs waiting',
    emptyTitle: 'No synthetic records',
    emptyDescription: 'Create a preview record to exercise the empty state.',
    missingEvidence: 'One supporting reference',
    create: 'Create preview record',
    progressLabel: 'Import progress',
    progressStatus: '42 percent complete',
    progressIndeterminate: 'Indexing progress',
    progressWaiting: 'Waiting for synthetic input',
    avatarPlaceholder: 'Unknown preview user',
    avatarName: 'Alex Morgan',
    separatorRegion: 'Synthetic records',
    separatorMetadata: 'Updated five minutes ago',
    separatorRecords: 'Three preview records',
    tabsDisabled: 'Unavailable',
    tabOverview: 'Overview',
    tabEvidence: 'Evidence and sources',
    tabActivity: 'Recent activity',
    tabOverviewContent: 'A summary of the synthetic record.',
    tabEvidenceContent: 'Three synthetic sources with no customer content.',
    tabActivityContent: 'No persisted activity was generated.',
    selectLabel: 'Choose a deterministic status',
    selectDisabled: 'Status selection disabled',
    selectLoading: 'Status selection loading',
    selectGroup: 'Status values',
    selectPlaceholder: 'Choose a status',
    selectInvalid: 'Choose one of the deterministic values.',
    selectGuidance:
      'UI-002: Select is only for deterministic sets of roughly ten options or fewer. Use Combobox for searchable or high-cardinality sets; contact and company selectors always use Combobox.',
    selectSizeLabels: {
      xs: 'Extra-small Select',
      sm: 'Small Select',
      md: 'Medium Select',
      lg: 'Large Select',
    },
    selectStateLabels: {
      default: 'Default Select',
      disabled: 'Disabled Select',
      loading: 'Loading Select',
      invalid: 'Invalid Select',
    },
    comboboxLabel: 'Synthetic contact selector',
    comboboxPlaceholder: 'Choose a synthetic contact',
    comboboxSearch: 'Search synthetic contacts',
    comboboxLoading: 'Loading synthetic contacts',
    comboboxEmpty: 'No matching synthetic contacts',
    comboboxError: 'Synthetic contacts could not be loaded.',
    comboboxStateLabels: {
      single: 'Single-selection success',
      multiple: 'Multiple-selection success',
      loading: 'Persistent loading',
      empty: 'Empty results',
      error: 'Loading error with retry',
      disabled: 'Disabled Combobox',
      invalid: 'Invalid Combobox',
    },
    retry: 'Retry',
    commandOpen: 'Open command menu',
    commandLabel: 'Synthetic command menu',
    commandTitle: 'Preview command menu',
    commandDescription: 'Search the synthetic command vocabulary.',
    commandSearch: 'Search commands',
    commandEmpty: 'No matching commands',
    commandGroup: 'Preview actions',
    commandKeyboardHelp:
      'Keyboard: Alt + Shift + K opens the menu; arrows move; Enter selects; Escape closes.',
    commandResultCount: (count) => `${count} command results`,
    accordionSingle: 'Single accordion',
    accordionMultiple: 'Multiple accordion',
    accordionDisabled: 'Disabled accordion',
    accordionQuestionOne: 'What data does this preview use?',
    accordionAnswerOne: 'Only deterministic synthetic fixtures.',
    accordionQuestionTwo: 'Does this preview persist settings?',
    accordionAnswerTwo: 'No. All mode attributes are scoped to the preview container.',
    scrollVertical: 'Vertical synthetic records',
    scrollHorizontal: 'Horizontal synthetic records',
    scrollBoth: 'Two-axis synthetic records',
    noCustomerData: 'No customer data',
  },
  de: {
    pageTitle: 'SARA Designsystem',
    pageDescription:
      'Eine deterministische Vorschau für Tokens, öffentliche Primitive, Zustände und Barrierefreiheitsmodi.',
    internalLabel: 'Interne Vorschau · nur über direkte URL',
    controlsTitle: 'Vorschaumodi',
    controlsDescription:
      'Diese Einstellungen gelten nur für den Vorschau-Container und werden nicht gespeichert.',
    languageEnglish: 'English',
    languageGerman: 'Deutsch',
    locale: 'Sprache',
    theme: 'Theme-Einstellung',
    themeLight: 'Hell',
    themeSystem: 'System',
    themeDark: 'Dunkel',
    themeDarkFuture: 'Zukünftige Option — deaktiviert',
    resolvedTheme: 'Aufgelöstes Theme: hell',
    density: 'Dichte',
    comfortable: 'Komfortabel',
    compact: 'Kompakt',
    contrast: 'Kontrast',
    contrastNormal: 'Normal',
    contrastHigh: 'Hoch',
    contrastNoOp:
      'Hoher Kontrast ist bewusst nur vorbereitet und hat derzeit keinen visuellen Effekt (entschieden in D-01).',
    textScale: 'Textgröße',
    textNormal: 'Normal',
    textLarge: 'Groß',
    textXLarge: 'Sehr groß',
    readingSpacing: 'Leseabstände',
    spacingNormal: 'Normal',
    spacingIncreased: 'Erhöht',
    reducedMotion: 'Reduzierte Bewegung',
    motionSystem: 'System',
    motionAlways: 'Immer',
    longText: 'Lange Texte',
    focusMode: 'Fokusmodus',
    errorMode: 'Fehlermodus',
    off: 'Aus',
    on: 'An',
    syntheticData:
      'Alle Beispiele verwenden synthetische Testdaten. Es werden keine Kundendaten oder Netzwerkanfragen verwendet.',
    tokenSection: 'Token-Galerien',
    primitiveSection: 'Katalog öffentlicher Primitive',
    primitiveFamilies: {
      SaraIcon: 'SaraIcon',
      Button: 'Button',
      Input: 'Eingabefeld',
      Textarea: 'Textbereich',
      Label: 'Bezeichnung',
      Field: 'Formularfeld',
      Checkbox: 'Kontrollkästchen',
      RadioGroup: 'Optionsgruppe',
      Switch: 'Schalter',
      Dialog: 'Dialog',
      AlertDialog: 'Bestätigungsdialog',
      Sheet: 'Seitenpanel',
      Popover: 'Popover',
      Tooltip: 'Tooltip',
      DropdownMenu: 'Auswahlmenü',
      Toast: 'Hinweis',
      Badge: 'Kennzeichnung',
      Card: 'Karte',
      Table: 'Tabelle',
      EmptyState: 'Leerzustand',
      Skeleton: 'Ladeplatzhalter',
      Progress: 'Fortschritt',
      SaraLogo: 'SARA-Bildmarke',
      Avatar: 'Avatar',
      Separator: 'Trennlinie',
      Tabs: 'Registerkarten',
      Select: 'Auswahlliste',
      Combobox: 'Kombinationsfeld',
      Command: 'Befehlsmenü',
      Accordion: 'Akkordeon',
      ScrollArea: 'Scrollbereich',
    },
    colors: 'Semantische Farben',
    typography: 'Typografie',
    spacing: 'Abstände',
    radii: 'Radien',
    elevation: 'Erhebung',
    motion: 'Bewegung',
    zIndex: 'Z-Index',
    sectionFailed: 'Dieser Vorschaubereich konnte nicht dargestellt werden.',
    retrySection: 'Bereich erneut laden',
    variantsAndStates:
      'Varianten, Größen und sinnvolle Zustände werden mit synthetischen Texten gezeigt.',
    loading: 'Wird geladen',
    disabled: 'Deaktiviert',
    invalid: 'Ungültiger Wert',
    required: 'Erforderlich',
    inputLabel: 'Suchbezeichnung',
    inputPlaceholder: 'Synthetische Datensätze durchsuchen',
    inputError: 'Gib eine vollständige synthetische Referenz ein.',
    textAreaLabel: 'Evidenznotiz',
    textAreaPlaceholder: 'Schreibe eine synthetische Evidenznotiz',
    checkboxOff: 'Nicht ausgewählt',
    checkboxOn: 'Ausgewählt',
    checkboxMixed: 'Teilweise ausgewählt',
    radioLegend: 'Benachrichtigungshäufigkeit',
    radioInvalid: 'Benachrichtigungshäufigkeit mit Fehler',
    radioDisabled: 'Deaktivierte Benachrichtigungshäufigkeit',
    radioLoading: 'Benachrichtigungshäufigkeit wird geladen',
    switchOff: 'Benachrichtigungen aus',
    switchOn: 'Benachrichtigungen an',
    switchInvalid: 'Ungültige Benachrichtigungseinstellung',
    switchDisabled: 'Deaktivierte Benachrichtigungseinstellung',
    switchLoading: 'Benachrichtigungseinstellung wird geladen',
    optionAlpha: 'Sofort',
    optionBeta: 'Tägliche Zusammenfassung',
    optionGamma: 'Wöchentliche Zusammenfassung',
    openDialog: 'Dialog öffnen',
    dialogTitle: 'Synthetische Änderung prüfen',
    dialogDescription: 'Bestätige die vorgeschlagene Vorschauaktion.',
    dialogBody: 'Diese Demonstration verändert keine Produktdaten.',
    continue: 'Weiter',
    close: 'Schließen',
    delete: 'Löschen',
    cancel: 'Abbrechen',
    confirm: 'Löschen bestätigen',
    alertTitle: 'Synthetischen Datensatz löschen?',
    alertConsequence: 'Diese Vorschauaktion wird nicht gespeichert.',
    openSheet: 'Sheet öffnen',
    sheetTitle: 'Synthetische Evidenz filtern',
    sheetDescription: 'Wähle ausschließlich für die Vorschau bestimmte Filterwerte.',
    apply: 'Filter anwenden',
    openPopover: 'Popover öffnen',
    tooltipLabel: 'Tastaturhilfe anzeigen',
    tooltipContent: 'Die Tastaturhilfe erscheint bei Fokus und Hover.',
    openMenu: 'Aktionen öffnen',
    menuLabel: 'Aktionen für synthetische Datensätze',
    edit: 'Datensatz bearbeiten',
    copy: 'Referenz kopieren',
    copyDescription: 'Kopiere die Referenz auf diesen Vorschaudatensatz in deine Zwischenablage.',
    thumbsUp: 'Daumen hoch',
    thumbsDown: 'Daumen runter',
    toastProvider: 'Vorschau-Benachrichtigungen',
    toastViewport: 'Benachrichtigungsbereich',
    toastTitle: 'Synthetische Änderung gespeichert',
    toastDescription: 'Der Vorschauzustand wurde lokal aktualisiert.',
    undo: 'Rückgängig',
    undoAlt: 'Vorschauänderung rückgängig machen',
    badge: 'Vorschau',
    statusRunning: 'Läuft',
    cardTitle: 'Zusammenfassung synthetischer Evidenz',
    cardDescription: 'Eine ruhige Oberfläche ohne Erhebung.',
    sectionTitle: 'Semantischer Abschnitt',
    sectionDescription: 'Abschnitte behalten ihre Überschriftenfolge ohne erzwungene Kartenoptik.',
    tableCaption: 'Synthetische Prüfliste',
    tableTitle: 'Titel',
    tableStatus: 'Status',
    tableRowTitle: 'Hinweise zur Barrierefreiheit prüfen',
    tableRowStatus: 'Bereit',
    tableDangerStatus: 'Kein Verbraucher, Aufträge warten',
    emptyTitle: 'Keine synthetischen Datensätze',
    emptyDescription: 'Erstelle einen Vorschaudatensatz, um den Leerzustand zu prüfen.',
    missingEvidence: 'Eine unterstützende Referenz',
    create: 'Vorschaudatensatz erstellen',
    progressLabel: 'Importfortschritt',
    progressStatus: '42 Prozent abgeschlossen',
    progressIndeterminate: 'Indexierungsfortschritt',
    progressWaiting: 'Wartet auf synthetische Eingabe',
    avatarPlaceholder: 'Unbekannte Vorschaunutzer',
    avatarName: 'Alex Morgan',
    separatorRegion: 'Synthetische Datensätze',
    separatorMetadata: 'Vor fünf Minuten aktualisiert',
    separatorRecords: 'Drei Vorschaudatensätze',
    tabsDisabled: 'Nicht verfügbar',
    tabOverview: 'Übersicht',
    tabEvidence: 'Evidenz und Quellen',
    tabActivity: 'Letzte Aktivitäten',
    tabOverviewContent: 'Eine Zusammenfassung des synthetischen Datensatzes.',
    tabEvidenceContent: 'Drei synthetische Quellen ohne Kundeninhalte.',
    tabActivityContent: 'Es wurden keine gespeicherten Aktivitäten erzeugt.',
    selectLabel: 'Deterministischen Status auswählen',
    selectDisabled: 'Statusauswahl deaktiviert',
    selectLoading: 'Statusauswahl wird geladen',
    selectGroup: 'Statuswerte',
    selectPlaceholder: 'Status auswählen',
    selectInvalid: 'Wähle einen der deterministischen Werte aus.',
    selectGuidance:
      'UI-002: Select ist nur für deterministische Mengen mit ungefähr zehn oder weniger Optionen vorgesehen. Für durchsuchbare oder umfangreiche Mengen ist Combobox erforderlich; Kontakt- und Firmenauswahlen verwenden immer Combobox.',
    selectSizeLabels: {
      xs: 'Extra kleines Select',
      sm: 'Kleines Select',
      md: 'Mittleres Select',
      lg: 'Großes Select',
    },
    selectStateLabels: {
      default: 'Standard-Select',
      disabled: 'Deaktiviertes Select',
      loading: 'Ladendes Select',
      invalid: 'Ungültiges Select',
    },
    comboboxLabel: 'Auswahl synthetischer Kontakte',
    comboboxPlaceholder: 'Synthetischen Kontakt auswählen',
    comboboxSearch: 'Synthetische Kontakte durchsuchen',
    comboboxLoading: 'Synthetische Kontakte werden geladen',
    comboboxEmpty: 'Keine passenden synthetischen Kontakte',
    comboboxError: 'Synthetische Kontakte konnten nicht geladen werden.',
    comboboxStateLabels: {
      single: 'Erfolgreiche Einzelauswahl',
      multiple: 'Erfolgreiche Mehrfachauswahl',
      loading: 'Dauerhafter Ladezustand',
      empty: 'Leere Ergebnisse',
      error: 'Ladefehler mit erneutem Versuch',
      disabled: 'Deaktivierte Combobox',
      invalid: 'Ungültige Combobox',
    },
    retry: 'Erneut versuchen',
    commandOpen: 'Befehlsmenü öffnen',
    commandLabel: 'Synthetisches Befehlsmenü',
    commandTitle: 'Vorschau des Befehlsmenüs',
    commandDescription: 'Durchsuche die synthetischen Befehle.',
    commandSearch: 'Befehle durchsuchen',
    commandEmpty: 'Keine passenden Befehle',
    commandGroup: 'Vorschauaktionen',
    commandKeyboardHelp:
      'Tastatur: Alt + Umschalt + K öffnet das Menü; Pfeile bewegen; Eingabe wählt; Escape schließt.',
    commandResultCount: (count) => `${count} Befehlsergebnisse`,
    accordionSingle: 'Einzelnes Accordion',
    accordionMultiple: 'Mehrfaches Accordion',
    accordionDisabled: 'Deaktiviertes Accordion',
    accordionQuestionOne: 'Welche Daten nutzt diese Vorschau?',
    accordionAnswerOne: 'Nur deterministische synthetische Testdaten.',
    accordionQuestionTwo: 'Speichert diese Vorschau Einstellungen?',
    accordionAnswerTwo: 'Nein. Alle Modusattribute gelten nur für den Vorschau-Container.',
    scrollVertical: 'Vertikale synthetische Datensätze',
    scrollHorizontal: 'Horizontale synthetische Datensätze',
    scrollBoth: 'Zweiachsige synthetische Datensätze',
    noCustomerData: 'Keine Kundendaten',
  },
} satisfies Record<PreviewLocale, PreviewCopy>

type PreviewLongLabelCopy = Pick<
  PreviewCopy,
  | 'pageTitle'
  | 'internalLabel'
  | 'controlsTitle'
  | 'languageEnglish'
  | 'languageGerman'
  | 'locale'
  | 'theme'
  | 'themeLight'
  | 'themeSystem'
  | 'themeDark'
  | 'themeDarkFuture'
  | 'resolvedTheme'
  | 'density'
  | 'comfortable'
  | 'compact'
  | 'contrast'
  | 'contrastNormal'
  | 'contrastHigh'
  | 'textScale'
  | 'textNormal'
  | 'textLarge'
  | 'textXLarge'
  | 'readingSpacing'
  | 'spacingNormal'
  | 'spacingIncreased'
  | 'reducedMotion'
  | 'motionSystem'
  | 'motionAlways'
  | 'longText'
  | 'focusMode'
  | 'errorMode'
  | 'off'
  | 'on'
  | 'tokenSection'
  | 'primitiveSection'
  | 'primitiveFamilies'
  | 'colors'
  | 'typography'
  | 'spacing'
  | 'radii'
  | 'elevation'
  | 'motion'
  | 'zIndex'
  | 'sectionFailed'
  | 'retrySection'
  | 'loading'
  | 'disabled'
  | 'invalid'
  | 'required'
  | 'inputLabel'
  | 'inputPlaceholder'
  | 'textAreaLabel'
  | 'textAreaPlaceholder'
  | 'checkboxOff'
  | 'checkboxOn'
  | 'checkboxMixed'
  | 'radioLegend'
  | 'radioInvalid'
  | 'radioDisabled'
  | 'radioLoading'
  | 'switchOff'
  | 'switchOn'
  | 'switchInvalid'
  | 'switchDisabled'
  | 'switchLoading'
  | 'optionAlpha'
  | 'optionBeta'
  | 'optionGamma'
  | 'openDialog'
  | 'dialogTitle'
  | 'continue'
  | 'close'
  | 'delete'
  | 'cancel'
  | 'confirm'
  | 'alertTitle'
  | 'openSheet'
  | 'sheetTitle'
  | 'apply'
  | 'openPopover'
  | 'tooltipLabel'
  | 'openMenu'
  | 'menuLabel'
  | 'edit'
  | 'copy'
  | 'thumbsUp'
  | 'thumbsDown'
  | 'toastProvider'
  | 'toastViewport'
  | 'toastTitle'
  | 'undo'
  | 'undoAlt'
  | 'badge'
  | 'statusRunning'
  | 'cardTitle'
  | 'sectionTitle'
  | 'tableCaption'
  | 'tableTitle'
  | 'tableStatus'
  | 'tableRowTitle'
  | 'tableRowStatus'
  | 'tableDangerStatus'
  | 'emptyTitle'
  | 'create'
  | 'progressLabel'
  | 'progressStatus'
  | 'progressIndeterminate'
  | 'progressWaiting'
  | 'avatarPlaceholder'
  | 'avatarName'
  | 'separatorRegion'
  | 'separatorMetadata'
  | 'separatorRecords'
  | 'tabsDisabled'
  | 'tabOverview'
  | 'tabEvidence'
  | 'tabActivity'
  | 'selectLabel'
  | 'selectDisabled'
  | 'selectLoading'
  | 'selectGroup'
  | 'selectPlaceholder'
  | 'retry'
  | 'comboboxLabel'
  | 'comboboxPlaceholder'
  | 'comboboxSearch'
  | 'comboboxLoading'
  | 'comboboxEmpty'
  | 'comboboxError'
  | 'commandOpen'
  | 'commandLabel'
  | 'commandTitle'
  | 'commandSearch'
  | 'commandEmpty'
  | 'commandGroup'
  | 'commandResultCount'
  | 'accordionSingle'
  | 'accordionMultiple'
  | 'accordionDisabled'
  | 'accordionQuestionOne'
  | 'accordionQuestionTwo'
  | 'scrollVertical'
  | 'scrollHorizontal'
  | 'scrollBoth'
  | 'noCustomerData'
  | 'selectSizeLabels'
  | 'selectStateLabels'
  | 'comboboxStateLabels'
>

type PreviewLongLabelPath =
  | Exclude<
      keyof PreviewLongLabelCopy,
      'primitiveFamilies' | 'selectSizeLabels' | 'selectStateLabels' | 'comboboxStateLabels'
    >
  | `primitiveFamilies.${PreviewPrimitiveFamily}`
  | `selectSizeLabels.${SelectSize}`
  | `selectStateLabels.${SelectState}`
  | `comboboxStateLabels.${ComboboxState}`

type PreviewCopyLeafPath =
  | Exclude<
      keyof PreviewCopy,
      'primitiveFamilies' | 'selectSizeLabels' | 'selectStateLabels' | 'comboboxStateLabels'
    >
  | `primitiveFamilies.${PreviewPrimitiveFamily}`
  | `selectSizeLabels.${SelectSize}`
  | `selectStateLabels.${SelectState}`
  | `comboboxStateLabels.${ComboboxState}`

export const PREVIEW_LONG_LABEL_PATHS = {
  harness: [
    'pageTitle',
    'internalLabel',
    'controlsTitle',
    'languageEnglish',
    'languageGerman',
    'locale',
    'theme',
    'themeLight',
    'themeSystem',
    'themeDark',
    'themeDarkFuture',
    'resolvedTheme',
    'density',
    'comfortable',
    'compact',
    'contrast',
    'contrastNormal',
    'contrastHigh',
    'textScale',
    'textNormal',
    'textLarge',
    'textXLarge',
    'readingSpacing',
    'spacingNormal',
    'spacingIncreased',
    'reducedMotion',
    'motionSystem',
    'motionAlways',
    'longText',
    'focusMode',
    'errorMode',
    'off',
    'on',
  ],
  sectionHeadings: ['tokenSection', 'primitiveSection'],
  primitiveHeadings: PREVIEW_PRIMITIVE_FAMILIES.map(
    (family): `primitiveFamilies.${PreviewPrimitiveFamily}` => `primitiveFamilies.${family}`
  ),
  tokenHeadings: ['colors', 'typography', 'spacing', 'radii', 'elevation', 'motion', 'zIndex'],
  actionsAndStates: [
    'sectionFailed',
    'retrySection',
    'loading',
    'disabled',
    'invalid',
    'required',
    'openDialog',
    'continue',
    'close',
    'delete',
    'cancel',
    'confirm',
    'openSheet',
    'apply',
    'openPopover',
    'openMenu',
    'edit',
    'copy',
    'thumbsUp',
    'thumbsDown',
    'undo',
    'create',
    'retry',
    'commandOpen',
  ],
  fixtureLabels: [
    'inputLabel',
    'inputPlaceholder',
    'textAreaLabel',
    'textAreaPlaceholder',
    'checkboxOff',
    'checkboxOn',
    'checkboxMixed',
    'radioLegend',
    'radioInvalid',
    'radioDisabled',
    'radioLoading',
    'switchOff',
    'switchOn',
    'switchInvalid',
    'switchDisabled',
    'switchLoading',
    'optionAlpha',
    'optionBeta',
    'optionGamma',
    'dialogTitle',
    'alertTitle',
    'sheetTitle',
    'tooltipLabel',
    'menuLabel',
    'toastProvider',
    'toastViewport',
    'toastTitle',
    'undoAlt',
    'badge',
    'statusRunning',
    'cardTitle',
    'sectionTitle',
    'tableCaption',
    'tableTitle',
    'tableStatus',
    'tableRowTitle',
    'tableRowStatus',
    'tableDangerStatus',
    'emptyTitle',
    'progressLabel',
    'progressStatus',
    'progressIndeterminate',
    'progressWaiting',
    'avatarPlaceholder',
    'avatarName',
    'separatorRegion',
    'separatorMetadata',
    'separatorRecords',
    'tabsDisabled',
    'tabOverview',
    'tabEvidence',
    'tabActivity',
    'selectLabel',
    'selectDisabled',
    'selectLoading',
    'selectGroup',
    'selectPlaceholder',
    'comboboxLabel',
    'comboboxPlaceholder',
    'comboboxSearch',
    'comboboxLoading',
    'comboboxEmpty',
    'comboboxError',
    'commandLabel',
    'commandTitle',
    'commandSearch',
    'commandEmpty',
    'commandGroup',
    'commandResultCount',
    'accordionSingle',
    'accordionMultiple',
    'accordionDisabled',
    'accordionQuestionOne',
    'accordionQuestionTwo',
    'scrollVertical',
    'scrollHorizontal',
    'scrollBoth',
    'noCustomerData',
  ],
  selectSizes: [
    'selectSizeLabels.xs',
    'selectSizeLabels.sm',
    'selectSizeLabels.md',
    'selectSizeLabels.lg',
  ],
  selectStates: [
    'selectStateLabels.default',
    'selectStateLabels.disabled',
    'selectStateLabels.loading',
    'selectStateLabels.invalid',
  ],
  comboboxStates: [
    'comboboxStateLabels.single',
    'comboboxStateLabels.multiple',
    'comboboxStateLabels.loading',
    'comboboxStateLabels.empty',
    'comboboxStateLabels.error',
    'comboboxStateLabels.disabled',
    'comboboxStateLabels.invalid',
  ],
} as const satisfies Record<string, readonly PreviewLongLabelPath[]>

export const PREVIEW_LONG_PROSE_PATHS = [
  'copyDescription',
  'pageDescription',
  'controlsDescription',
  'contrastNoOp',
  'syntheticData',
  'variantsAndStates',
  'inputError',
  'dialogDescription',
  'dialogBody',
  'alertConsequence',
  'sheetDescription',
  'tooltipContent',
  'toastDescription',
  'cardDescription',
  'sectionDescription',
  'emptyDescription',
  'missingEvidence',
  'tabOverviewContent',
  'tabEvidenceContent',
  'tabActivityContent',
  'selectInvalid',
  'selectGuidance',
  'commandDescription',
  'commandKeyboardHelp',
  'accordionAnswerOne',
  'accordionAnswerTwo',
] as const satisfies readonly PreviewCopyLeafPath[]

const PREVIEW_LONG_LABEL_OVERRIDES = {
  en: {
    pageTitle: 'SARA product design system',
    controlsTitle: 'Preview modes set',
    languageEnglish: 'English UI',
    languageGerman: 'German UI',
    locale: 'Language',
    theme: 'Theme selection mode',
    themeLight: 'Light UI',
    themeSystem: 'System UI',
    themeDark: 'Dark UI',
    themeDarkFuture: 'Future theme option — disabled',
    density: 'UI density',
    comfortable: 'Comfortable UI',
    compact: 'Compact UI',
    contrast: 'UI contrast',
    contrastNormal: 'Standard',
    contrastHigh: 'Higher',
    textScale: 'UI text scale',
    textNormal: 'Standard',
    textLarge: 'Larger',
    textXLarge: 'Extra-large UI',
    readingSpacing: 'Reading text spacing',
    spacingNormal: 'Standard',
    spacingIncreased: 'Increased UI',
    reducedMotion: 'Reduced page motion',
    motionSystem: 'System UI',
    motionAlways: 'Ongoing',
    longText: 'Long-copy stress mode',
    focusMode: 'Focus test mode',
    errorMode: 'Error test mode',
    off: 'None',
    on: 'Yes',
    tokenSection: 'Design token galleries',
    primitiveSection: 'Complete public primitive catalogue',
    primitiveFamilies: {
      SaraIcon: 'SaraIcon set',
      Button: 'Button UI',
      Input: 'Input UI',
      Textarea: 'Textarea UI',
      Label: 'Label UI',
      Field: 'Field UI',
      Checkbox: 'Checkbox UI',
      RadioGroup: 'Radio group UI',
      Switch: 'Switch UI',
      Dialog: 'Dialog UI',
      AlertDialog: 'Alert dialog UI',
      Sheet: 'Sheet UI',
      Popover: 'Popover UI',
      Tooltip: 'Tooltip UI',
      DropdownMenu: 'Dropdown menu demo',
      Toast: 'Toast UI',
      Badge: 'Badge UI',
      Card: 'Card UI',
      Table: 'Table UI',
      EmptyState: 'Empty state UI',
      Skeleton: 'Skeleton UI',
      Progress: 'Progress UI',
      SaraLogo: 'SARA brand',
      Avatar: 'Avatar UI',
      Separator: 'Separator UI',
      Tabs: 'Tabs UI',
      Select: 'Select UI',
      Combobox: 'Combobox UI',
      Command: 'Command UI',
      Accordion: 'Accordion UI',
      ScrollArea: 'Scroll area UI',
    },
    colors: 'Semantic color tokens',
    typography: 'UI typography',
    spacing: 'UI spacing',
    radii: 'UI radii',
    elevation: 'UI elevation',
    motion: 'UI motion',
    zIndex: 'UI z-index',
    sectionFailed: 'This expanded UI preview section failed to render.',
    retrySection: 'Retry this section',
    loading: 'Loading UI',
    disabled: 'Disabled UI',
    invalid: 'Invalid field value',
    required: 'Required UI',
    inputLabel: 'Search field label',
    textAreaLabel: 'Evidence note label',
    checkboxOff: 'Unchecked box',
    checkboxOn: 'Checked UI',
    checkboxMixed: 'Partly checked box',
    radioLegend: 'Synthetic notification frequency',
    switchOff: 'Preview notifications off',
    switchOn: 'Preview notifications on',
    optionAlpha: 'Immediate UI',
    optionBeta: 'Daily test summary',
    optionGamma: 'Weekly test summary',
    openDialog: 'Open test dialog',
    continue: 'Continue now',
    close: 'Dismiss',
    delete: 'Delete it',
    cancel: 'Cancel it',
    confirm: 'Confirm preview delete',
    openSheet: 'Open test sheet',
    apply: 'Apply test filters',
    openPopover: 'Open test popover',
    openMenu: 'Open preview menu',
    edit: 'Edit test record',
    copy: 'Copy test reference',
    undo: 'Revert',
    create: 'Create a new preview record',
    retry: 'Retry it',
    commandOpen: 'Open preview command menu',
    dialogTitle: 'Review proposed synthetic change',
    alertTitle: 'Delete synthetic preview record?',
    tooltipLabel: 'Show expanded keyboard help',
    toastProvider: 'Synthetic preview notifications',
    toastViewport: 'Preview notification area',
    toastTitle: 'Synthetic preview update saved',
    undoAlt: 'Undo the synthetic preview update',
    badge: 'Preview UI',
    statusRunning: 'Now running',
    sectionTitle: 'Preview semantic section',
    tableCaption: 'Expanded synthetic review queue',
    tableTitle: 'UI title',
    tableStatus: 'Statuses',
    tableRowStatus: 'Queued',
    emptyTitle: 'No matching synthetic records',
    progressLabel: 'Import task progress',
    progressStatus: 'Import 42 percent complete',
    progressIndeterminate: 'Preview indexing progress',
    avatarPlaceholder: 'Unknown synthetic preview user',
    avatarName: 'Alex Morgan UI',
    separatorRegion: 'Synthetic preview records',
    separatorRecords: 'Three synthetic preview records',
    tabsDisabled: 'Unavailable UI',
    tabOverview: 'Overview UI',
    tabEvidence: 'Synthetic evidence and sources',
    tabActivity: 'Recent record activity',
    selectGroup: 'Status list values',
    selectPlaceholder: 'Choose a test status',
    comboboxPlaceholder: 'Choose a preview synthetic contact',
    comboboxSearch: 'Search available synthetic contacts',
    comboboxLoading: 'Loading available synthetic contacts',
    comboboxEmpty: 'No matching preview synthetic contacts',
    commandLabel: 'Synthetic preview command menu',
    commandTitle: 'Expanded preview command menu',
    commandSearch: 'Search test commands',
    commandEmpty: 'No matching preview commands',
    commandGroup: 'Preview action choices',
    commandResultCount: (count) => `${count} command result matches`,
    accordionSingle: 'Single-select accordion',
    accordionMultiple: 'Multiple-choice accordion',
    accordionDisabled: 'Disabled preview accordion',
    noCustomerData: 'No customer data present',
    selectSizeLabels: {
      xs: 'Extra-small Select sample',
      sm: 'Small Select UI',
      md: 'Medium Select demo',
      lg: 'Large Select UI',
    },
    selectStateLabels: {
      default: 'Default Select state',
      disabled: 'Disabled Select state',
      loading: 'Loading Select state',
      invalid: 'Invalid Select state',
    },
    comboboxStateLabels: {
      single: 'Single-selection success state',
      multiple: 'Confirmed multiple-selection success',
      loading: 'Persistent loading state',
      empty: 'Empty result state',
      error: 'Loading error with retry state',
      disabled: 'Disabled Combobox state',
      invalid: 'Invalid Combobox state',
    },
  },
  de: {
    pageTitle: 'SARA Produkt-Designsystem',
    controlsTitle: 'Vorschaumodus-Set',
    languageEnglish: 'English UI',
    languageGerman: 'Deutsch UI',
    locale: 'UI-Sprache',
    theme: 'Theme-Einstellung im UI',
    themeLight: 'Helles',
    themeSystem: 'System-UI',
    themeDark: 'Dunkles',
    themeDarkFuture: 'Zukünftige Theme-Option — noch deaktiviert',
    resolvedTheme: 'Aufgelöstes Theme im UI: hell',
    density: 'UI-Dichte',
    comfortable: 'Komfortabel UI',
    compact: 'Kompaktes',
    contrast: 'UI-Kontrast',
    contrastNormal: 'Standard',
    contrastHigh: 'Höher',
    textScale: 'UI-Textgröße',
    textNormal: 'Standard',
    textLarge: 'Größer',
    textXLarge: 'Sehr groß UI',
    readingSpacing: 'Text-Leseabstände',
    spacingNormal: 'Standard',
    spacingIncreased: 'Mehr Raum',
    reducedMotion: 'Reduzierte Seitenbewegung',
    motionSystem: 'System-UI',
    motionAlways: 'Ständig',
    longText: 'Lange UI-Texte',
    focusMode: 'UI-Fokusmodus',
    errorMode: 'UI-Fehlermodus',
    off: 'Nein',
    on: 'Ein',
    tokenSection: 'Design-Token-Galerien',
    primitiveSection: 'Vollständiger Katalog öffentlicher Primitive',
    primitiveFamilies: {
      SaraIcon: 'SaraIcon-Set',
      Button: 'Button-UI',
      Input: 'Eingabefeld-UI',
      Textarea: 'Textbereich-UI',
      Label: 'Bezeichnung-UI',
      Field: 'Formularfeld-UI',
      Checkbox: 'Kontrollkästchen im UI',
      RadioGroup: 'Optionsgruppe im UI',
      Switch: 'Schalter-UI',
      Dialog: 'Dialog-UI',
      AlertDialog: 'Bestätigungsdialog im UI',
      Sheet: 'Seitenpanel-UI',
      Popover: 'Popover-UI',
      Tooltip: 'Tooltip-UI',
      DropdownMenu: 'Auswahlmenü-UI',
      Toast: 'UI-Hinweis',
      Badge: 'Statuskennzeichnung',
      Card: 'UI-Karte',
      Table: 'Tabellen-UI',
      EmptyState: 'Leerzustand-UI',
      Skeleton: 'Ladeplatzhalter im UI',
      Progress: 'Fortschritts-UI',
      SaraLogo: 'SARA-Marke',
      Avatar: 'Avatar-UI',
      Separator: 'Trennlinien-UI',
      Tabs: 'Registerkarten-UI',
      Select: 'Auswahllisten-UI',
      Combobox: 'Kombinationsfeld-Test',
      Command: 'Befehlsmenü-UI',
      Accordion: 'Akkordeon-UI',
      ScrollArea: 'Scrollbereich-Test',
    },
    colors: 'Semantische Farb-Tokens',
    typography: 'UI-Typografie',
    spacing: 'UI-Abstände',
    radii: 'UI-Radien',
    elevation: 'UI-Erhebung',
    motion: 'UI-Bewegung',
    zIndex: 'UI-Z-Index',
    retrySection: 'Vorschaubereich erneut laden',
    loading: 'Wird nun geladen',
    disabled: 'Ist deaktiviert',
    invalid: 'Ungültiger Feldwert',
    required: 'Ist erforderlich',
    inputLabel: 'Suchfeldbezeichnung',
    textAreaLabel: 'Evidenznotiz im UI',
    textAreaPlaceholder: 'Ausführliche synthetische Evidenznotiz jetzt schreiben',
    checkboxOff: 'Nicht ausgewähltes Feld',
    checkboxOn: 'Ist ausgewählt',
    checkboxMixed: 'Teilweise ausgewähltes Feld',
    radioLoading: 'Synthetische Benachrichtigungshäufigkeit wird geladen',
    switchOff: 'Vorschau-Benachrichtigungen aus',
    switchOn: 'Vorschau-Benachrichtigungen an',
    optionAlpha: 'Direkt UI',
    openDialog: 'Test-Dialog öffnen',
    continue: 'Fortfahren',
    close: 'Nun schließen',
    delete: 'Entfernen',
    cancel: 'Abbruch wählen',
    confirm: 'Diese Löschung bestätigen',
    openSheet: 'Test-Sheet öffnen',
    apply: 'Filter jetzt anwenden',
    openPopover: 'Test-Popover öffnen',
    openMenu: 'UI-Aktionsmenü öffnen',
    edit: 'Vorschaudatensatz bearbeiten',
    copy: 'Vorschaureferenz kopieren',
    undo: 'Bitte zurück',
    create: 'Einen neuen Vorschaudatensatz erstellen',
    retry: 'Versuch wiederholen',
    commandOpen: 'Vorschau-Befehlsmenü öffnen',
    tooltipLabel: 'Tastaturhilfe im UI anzeigen',
    menuLabel: 'UI-Aktionen für synthetische Vorschaudatensätze',
    undoAlt: 'Synthetische Vorschauänderung rückgängig machen',
    badge: 'UI-Vorschau',
    statusRunning: 'Laufend',
    sectionTitle: 'Semantischer Vorschauabschnitt',
    tableCaption: 'Synthetische Vorschauprüfliste',
    tableTitle: 'UI-Titel',
    tableStatus: 'UI-Status',
    tableRowTitle: 'Synthetische Hinweise zur Barrierefreiheit prüfen',
    tableRowStatus: 'Geprüft',
    progressLabel: 'Fortschritt des Imports',
    progressIndeterminate: 'Fortschritt der UI-Indexierung',
    avatarPlaceholder: 'Unbekannte synthetische UI-Nutzer',
    avatarName: 'Alex Morgan UI',
    separatorRegion: 'Synthetische Vorschaudatensätze',
    separatorRecords: 'Drei synthetische Testdatensätze',
    tabsDisabled: 'Im UI nicht verfügbar',
    tabOverview: 'UI-Übersicht',
    tabEvidence: 'Evidenz und UI-Testquellen',
    tabActivity: 'Letzte Vorschauaktivitäten',
    selectGroup: 'Statuswerteliste',
    selectPlaceholder: 'Einen Status auswählen',
    comboboxSearch: 'Verfügbare synthetische Kontakte durchsuchen',
    comboboxEmpty: 'Keine passenden synthetischen Vorschaukontakte gefunden',
    comboboxError: 'Synthetische Kontakte konnten in der Vorschau nicht geladen werden.',
    commandLabel: 'Synthetisches Vorschau-Befehlsmenü',
    commandSearch: 'Vorschaubefehle durchsuchen',
    commandEmpty: 'Keine passenden Vorschaubefehle',
    commandGroup: 'Vorschau-Aktionsliste',
    commandResultCount: (count) => `${count} passende Befehlsergebnisse`,
    accordionSingle: 'Einzelnes Test-Accordion',
    accordionMultiple: 'Mehrfaches UI-Test-Accordion',
    accordionDisabled: 'Deaktiviertes Vorschau-Accordion',
    noCustomerData: 'Keine echten Kundendaten',
    selectSizeLabels: {
      xs: 'Extra kleines Select-Beispiel',
      sm: 'Kleines Select im UI',
      md: 'Mittleres Select im UI',
      lg: 'Großes Select im UI',
    },
    selectStateLabels: {
      default: 'Standard-Select-Status',
      disabled: 'Deaktivierter Select-Zustand',
      loading: 'Ladender Select-Status',
      invalid: 'Ungültiger Select-Zustand',
    },
    comboboxStateLabels: {
      single: 'Erfolgreiche Einzelauswahl bestätigt',
      multiple: 'Erfolgreiche Mehrfachauswahl bestätigt',
      loading: 'Dauerhafter Combobox-Ladezustand',
      empty: 'Leerer Ergebniszustand',
      error: 'UI-Ladefehlerzustand mit erneutem Versuch',
      disabled: 'Deaktivierter Combobox-Zustand',
      invalid: 'Ungültiger Combobox-Zustand',
    },
  },
} satisfies Record<PreviewLocale, Partial<PreviewLongLabelCopy>>

const PREVIEW_LONG_PROSE_COPY = {
  en: {
    pageTitle: 'Expanded SARA design system preview',
    pageDescription:
      'A deterministic preview of tokens, public primitives, states, accessibility modes, and expanded-copy behaviour for careful review.',
    internalLabel: 'Internal preview · available by direct URL only',
    controlsTitle: 'Comprehensive preview modes',
    controlsDescription:
      'These accessibility controls affect only this isolated preview container and never persist user preferences.',
    languageEnglish: 'English preview language',
    languageGerman: 'German preview language',
    locale: 'Preview language selection',
    theme: 'Preview theme preference',
    themeLight: 'Light interface theme',
    themeSystem: 'System interface theme',
    themeDark: 'Dark interface theme',
    themeDarkFuture: 'Future theme — currently disabled',
    resolvedTheme: 'Resolved interface theme: light',
    density: 'Interface control density',
    comfortable: 'Comfortable control density',
    compact: 'Compact control density',
    contrast: 'Interface contrast preference',
    contrastNormal: 'Normal interface contrast',
    contrastHigh: 'High interface contrast',
    contrastNoOp:
      'High contrast remains intentional plumbing-only and currently has no visual effect under resolved design decision D-01.',
    textScale: 'Interface text-size scale',
    textNormal: 'Normal interface text size',
    textLarge: 'Large interface text size',
    textXLarge: 'Extra-large interface text size',
    readingSpacing: 'Reading and text spacing',
    spacingNormal: 'Normal reading spacing',
    spacingIncreased: 'Increased reading spacing',
    reducedMotion: 'Reduced interface motion',
    motionSystem: 'Use system motion preference',
    motionAlways: 'Always reduce interface motion',
    longText: 'Expanded long-text stress mode',
    focusMode: 'Persistent visible-focus mode',
    errorMode: 'Representative semantic error mode',
    off: 'Mode switched off',
    on: 'Mode switched on',
    syntheticData:
      'Every expanded example uses deterministic synthetic fixture data; no customer data or network request is ever used.',
    tokenSection: 'Comprehensive design-token galleries',
    primitiveSection: 'Complete public primitive catalogue',
    primitiveFamilies: {
      SaraIcon: 'SaraIcon semantic icon examples',
      Button: 'Button interaction examples',
      Input: 'Input field examples',
      Textarea: 'Textarea field examples',
      Label: 'Label association examples',
      Field: 'Field composition examples',
      Checkbox: 'Checkbox state examples',
      RadioGroup: 'Radio-group state examples',
      Switch: 'Switch state examples',
      Dialog: 'Dialog interaction examples',
      AlertDialog: 'Alert-dialog interaction examples',
      Sheet: 'Sheet panel interaction examples',
      Popover: 'Popover interaction examples',
      Tooltip: 'Tooltip interaction examples',
      DropdownMenu: 'Dropdown-menu interaction examples',
      Toast: 'Toast notification examples',
      Badge: 'Badge status examples',
      Card: 'Card composition examples',
      Table: 'Table presentation examples',
      EmptyState: 'Empty-state presentation examples',
      Skeleton: 'Skeleton loading examples',
      Progress: 'Progress status examples',
      SaraLogo: 'SARA mark sizes',
      Avatar: 'Avatar identity examples',
      Separator: 'Separator structure examples',
      Tabs: 'Tabs navigation examples',
      Select: 'Select control examples',
      Combobox: 'Combobox search examples',
      Command: 'Command-menu examples',
      Accordion: 'Accordion disclosure examples',
      ScrollArea: 'Scroll-area behaviour examples',
    },
    colors: 'Expanded semantic colour tokens',
    typography: 'Expanded typography tokens',
    spacing: 'Expanded spacing tokens',
    radii: 'Expanded corner-radius tokens',
    elevation: 'Expanded surface-elevation tokens',
    motion: 'Expanded interface-motion tokens',
    zIndex: 'Expanded stacking-order tokens',
    sectionFailed: 'This expanded preview section failed to render.',
    retrySection: 'Retry this expanded preview section',
    variantsAndStates:
      'Variants, sizes, meaningful states, and expanded labels appear with deterministic synthetic copy.',
    loading: 'Loading synthetic preview content',
    disabled: 'Disabled synthetic preview control',
    invalid: 'Invalid synthetic preview value',
    required: 'Required synthetic preview value',
    inputLabel: 'Search synthetic preview records',
    inputPlaceholder: 'Search all synthetic preview records',
    inputError: 'Enter a complete and valid synthetic preview reference.',
    textAreaLabel: 'Detailed synthetic evidence note',
    textAreaPlaceholder: 'Write a detailed synthetic evidence note',
    checkboxOff: 'Unchecked notification preference',
    checkboxOn: 'Checked notification preference',
    checkboxMixed: 'Partially checked notification preference',
    radioLegend: 'Preferred synthetic notification frequency',
    radioInvalid: 'Synthetic notification frequency containing an error',
    radioDisabled: 'Disabled synthetic notification frequency',
    radioLoading: 'Loading synthetic notification frequency',
    switchOff: 'Synthetic notifications currently switched off',
    switchOn: 'Synthetic notifications currently switched on',
    switchInvalid: 'Invalid synthetic notification preference',
    switchDisabled: 'Disabled synthetic notification preference',
    switchLoading: 'Loading synthetic notification preference',
    optionAlpha: 'Immediate synthetic notification',
    optionBeta: 'Daily synthetic notification summary',
    optionGamma: 'Weekly synthetic notification summary',
    openDialog: 'Open the synthetic review dialog',
    dialogTitle: 'Review the proposed synthetic preview change',
    dialogDescription: 'Confirm the proposed synthetic preview action.',
    dialogBody: 'This expanded demonstration never changes or persists real product data.',
    continue: 'Continue with the synthetic preview',
    close: 'Close the expanded preview surface',
    delete: 'Delete the synthetic preview record',
    cancel: 'Cancel the synthetic preview action',
    confirm: 'Confirm synthetic preview deletion',
    alertTitle: 'Delete this synthetic preview record?',
    alertConsequence: 'This expanded preview action is never persisted.',
    openSheet: 'Open the synthetic filter sheet',
    sheetTitle: 'Filter expanded synthetic evidence',
    sheetDescription: 'Choose filter values used only by this preview.',
    apply: 'Apply the synthetic preview filters',
    openPopover: 'Open the synthetic options popover',
    tooltipLabel: 'Show expanded keyboard interaction help',
    tooltipContent: 'Expanded keyboard help appears on focus and hover.',
    openMenu: 'Open the synthetic record actions',
    menuLabel: 'Synthetic preview record actions',
    edit: 'Edit the synthetic preview record',
    copy: 'Copy the synthetic preview reference',
    copyDescription: 'Copy the reference to this synthetic preview record and paste it into another app.',
    thumbsUp: 'Vote in favor',
    thumbsDown: 'Vote against it',
    toastProvider: 'Expanded synthetic preview notifications',
    toastViewport: 'Synthetic preview notification region',
    toastTitle: 'Synthetic preview update saved locally',
    toastDescription: 'The expanded preview state was updated locally.',
    undo: 'Undo the local preview update',
    undoAlt: 'Undo the most recent synthetic preview update',
    badge: 'Synthetic preview status',
    statusRunning: 'Synthetic preview currently running',
    cardTitle: 'Expanded synthetic evidence summary',
    cardDescription: 'A calm synthetic surface without elevation.',
    sectionTitle: 'Expanded semantic content section',
    sectionDescription:
      'Sections preserve heading order without forced card styling in the expanded preview.',
    tableCaption: 'Expanded synthetic accessibility review queue',
    tableTitle: 'Synthetic review item title',
    tableStatus: 'Synthetic review item status',
    tableRowTitle: 'Review expanded accessibility notes',
    tableRowStatus: 'Ready for synthetic accessibility review',
    tableDangerStatus: 'No active consumer, jobs are waiting',
    emptyTitle: 'No matching synthetic preview records',
    emptyDescription: 'Create one synthetic preview record to exercise this complete empty state.',
    missingEvidence: 'One extra supporting reference',
    create: 'Create a new synthetic preview record',
    progressLabel: 'Synthetic evidence import progress',
    progressStatus: 'Synthetic import is 42 percent complete',
    progressIndeterminate: 'Synthetic evidence indexing progress',
    progressWaiting: 'Waiting for complete synthetic input',
    avatarPlaceholder: 'Unknown user in the synthetic preview',
    avatarName: 'Alex Morgan, synthetic preview user',
    separatorRegion: 'Expanded synthetic preview records',
    separatorMetadata: 'Synthetic update five minutes ago',
    separatorRecords: 'Three deterministic synthetic preview records',
    tabsDisabled: 'Unavailable synthetic preview section',
    tabOverview: 'Synthetic record overview',
    tabEvidence: 'Synthetic evidence and source references',
    tabActivity: 'Recent synthetic record activity',
    tabOverviewContent: 'An expanded summary of the synthetic record.',
    tabEvidenceContent: 'Three deterministic synthetic sources containing no customer content.',
    tabActivityContent: 'No persisted activity was generated by this preview.',
    selectLabel: 'Choose a deterministic synthetic status',
    selectDisabled: 'Synthetic status selection disabled',
    selectLoading: 'Synthetic status selection loading',
    selectGroup: 'Deterministic synthetic workflow-status values',
    selectPlaceholder: 'Choose one synthetic workflow status',
    selectInvalid: 'Choose one valid deterministic synthetic value.',
    selectGuidance:
      'UI-002: Select is reserved for deterministic sets of roughly ten options or fewer. Use Combobox for searchable or high-cardinality sets; contact and company selectors must always use Combobox. This expanded guidance verifies resilient explanatory copy.',
    selectSizeLabels: {
      xs: 'Extra-small synthetic Select control',
      sm: 'Small synthetic Select control',
      md: 'Medium synthetic Select control',
      lg: 'Large synthetic Select control',
    },
    selectStateLabels: {
      default: 'Default synthetic Select state',
      disabled: 'Disabled synthetic Select state',
      loading: 'Loading synthetic Select state',
      invalid: 'Invalid synthetic Select state',
    },
    comboboxLabel: 'Choose a searchable synthetic contact',
    comboboxPlaceholder: 'Choose a known synthetic contact',
    comboboxSearch: 'Search all synthetic contacts',
    comboboxLoading: 'Loading all synthetic contacts',
    comboboxEmpty: 'No matching deterministic contacts',
    comboboxError: 'Synthetic contacts could not be loaded successfully.',
    comboboxStateLabels: {
      single: 'Successful single-contact selection',
      multiple: 'Successful multiple-contact selection',
      loading: 'Persistent synthetic contact loading',
      empty: 'Empty synthetic contact results',
      error: 'Contact loading error with retry',
      disabled: 'Disabled synthetic Combobox state',
      invalid: 'Invalid synthetic Combobox state',
    },
    retry: 'Retry loading synthetic preview data',
    commandOpen: 'Open the expanded synthetic command menu',
    commandLabel: 'Searchable synthetic preview command menu',
    commandTitle: 'Expanded synthetic preview command menu',
    commandDescription: 'Search the expanded synthetic command vocabulary.',
    commandSearch: 'Search all synthetic preview commands',
    commandEmpty: 'No matching synthetic preview commands',
    commandGroup: 'Available synthetic preview actions',
    commandKeyboardHelp:
      'Keyboard help: Alt + Shift + K opens the command menu; arrow keys move; Enter selects; Escape closes the surface.',
    commandResultCount: (count) => `${count} matching synthetic command results available`,
    accordionSingle: 'Single-selection synthetic accordion',
    accordionMultiple: 'Multiple-selection synthetic accordion',
    accordionDisabled: 'Disabled synthetic accordion example',
    accordionQuestionOne: 'Which synthetic data does this preview use?',
    accordionAnswerOne: 'Only deterministic synthetic preview fixtures are used.',
    accordionQuestionTwo: 'Does this expanded preview persist settings?',
    accordionAnswerTwo: 'No. All mode attributes remain scoped to this isolated preview container.',
    scrollVertical: 'Vertical expanded synthetic records',
    scrollHorizontal: 'Horizontal expanded synthetic records',
    scrollBoth: 'Two-axis expanded synthetic records',
    noCustomerData: 'No customer data is present in this preview',
  },
  de: {
    pageTitle: 'Erweiterte Vorschau des SARA Designsystems',
    pageDescription:
      'Eine deterministische Vorschau für Tokens, öffentliche Primitive, aussagekräftige Zustände, Barrierefreiheitsmodi und erweiterte Texte zur Prüfung.',
    internalLabel: 'Interne Designsystem-Vorschau · nur über direkte URL',
    controlsTitle: 'Umfassende Modi der Vorschau',
    controlsDescription:
      'Diese Einstellungen für Barrierefreiheit gelten nur im isolierten Vorschau-Container und speichern keine Benutzereinstellungen.',
    languageEnglish: 'Englische Sprache der Vorschau',
    languageGerman: 'Deutsche Sprache der Vorschau',
    locale: 'Sprachauswahl für die Vorschau',
    theme: 'Theme-Einstellung der Vorschau',
    themeLight: 'Helles Theme der Oberfläche',
    themeSystem: 'System-Theme der Oberfläche',
    themeDark: 'Dunkles Theme der Oberfläche',
    themeDarkFuture: 'Zukünftige Theme-Option — derzeit deaktiviert',
    resolvedTheme: 'Aufgelöstes Theme der Oberfläche: hell',
    density: 'Dichte der Bedienelemente',
    comfortable: 'Komfortable Dichte der Bedienelemente',
    compact: 'Kompakte Dichte der Bedienelemente',
    contrast: 'Kontrasteinstellung der Oberfläche',
    contrastNormal: 'Normaler Kontrast der Oberfläche',
    contrastHigh: 'Hoher Kontrast der Oberfläche',
    contrastNoOp:
      'Hoher Kontrast bleibt bewusst nur vorbereitet und hat gemäß der entschiedenen Designvorgabe D-01 derzeit keinen sichtbaren visuellen Effekt.',
    textScale: 'Skalierung der Oberflächentexte',
    textNormal: 'Normale Größe der Oberflächentexte',
    textLarge: 'Große Darstellung der Oberflächentexte',
    textXLarge: 'Sehr große Darstellung der Oberflächentexte',
    readingSpacing: 'Abstände für Texte und Lesen',
    spacingNormal: 'Normale Abstände beim Lesen',
    spacingIncreased: 'Erhöhte Abstände beim Lesen',
    reducedMotion: 'Reduzierte Bewegung der Oberfläche',
    motionSystem: 'Bewegungseinstellung des Systems verwenden',
    motionAlways: 'Bewegung der Oberfläche immer reduzieren',
    longText: 'Erweiterter Belastungsmodus für lange Texte',
    focusMode: 'Dauerhaft sichtbarer Fokusmodus',
    errorMode: 'Repräsentativer semantischer Fehlermodus',
    off: 'Modus ist ausgeschaltet',
    on: 'Modus ist eingeschaltet',
    syntheticData:
      'Alle erweiterten Beispiele verwenden deterministische synthetische Testdaten; Kundendaten oder Netzwerkanfragen werden niemals verwendet.',
    tokenSection: 'Umfassende Galerien der Design-Tokens',
    primitiveSection: 'Vollständiger Katalog öffentlicher Primitive',
    primitiveFamilies: {
      SaraIcon: 'Beispiele für semantische SaraIcon-Symbole',
      Button: 'Beispiele für Button-Interaktionen',
      Input: 'Beispiele für Eingabefelder',
      Textarea: 'Beispiele für mehrzeilige Textbereiche',
      Label: 'Beispiele für zugeordnete Bezeichnungen',
      Field: 'Beispiele für zusammengesetzte Formularfelder',
      Checkbox: 'Beispiele für Kontrollkästchen-Zustände',
      RadioGroup: 'Beispiele für Zustände einer Optionsgruppe',
      Switch: 'Beispiele für Schalter-Zustände',
      Dialog: 'Beispiele für Dialog-Interaktionen',
      AlertDialog: 'Beispiele für Interaktionen im Bestätigungsdialog',
      Sheet: 'Beispiele für Interaktionen im Seitenpanel',
      Popover: 'Beispiele für Popover-Interaktionen',
      Tooltip: 'Beispiele für Tooltip-Interaktionen',
      DropdownMenu: 'Beispiele für Interaktionen im Auswahlmenü',
      Toast: 'Beispiele für Hinweis-Benachrichtigungen',
      Badge: 'Beispiele für Status-Kennzeichnungen',
      Card: 'Beispiele für zusammengesetzte Karten',
      Table: 'Beispiele für Tabellen-Darstellungen',
      EmptyState: 'Beispiele für Leerzustands-Darstellungen',
      Skeleton: 'Beispiele für Ladeplatzhalter',
      Progress: 'Beispiele für Fortschrittszustände',
      SaraLogo: 'Größen der SARA-Bildmarke',
      Avatar: 'Beispiele für Identitäts-Avatare',
      Separator: 'Beispiele für strukturierende Trennlinien',
      Tabs: 'Beispiele für Registerkarten-Navigation',
      Select: 'Beispiele für Auswahllisten',
      Combobox: 'Beispiele für durchsuchbare Kombinationsfelder',
      Command: 'Beispiele für durchsuchbare Befehlsmenüs',
      Accordion: 'Beispiele für aufklappbare Akkordeons',
      ScrollArea: 'Beispiele für das Verhalten von Scrollbereichen',
    },
    colors: 'Erweiterte Tokens für semantische Farben',
    typography: 'Erweiterte Tokens für Typografie',
    spacing: 'Erweiterte Tokens für Abstände',
    radii: 'Erweiterte Tokens für Eckenradien',
    elevation: 'Erweiterte Tokens für Flächenerhebung',
    motion: 'Erweiterte Tokens für Oberflächenbewegung',
    zIndex: 'Erweiterte Tokens für die Stapelreihenfolge',
    sectionFailed: 'Dieser erweiterte Vorschaubereich konnte unerwartet nicht dargestellt werden.',
    retrySection: 'Diesen erweiterten Vorschaubereich erneut laden',
    variantsAndStates:
      'Varianten, Größen, Zustände und erweiterte Bezeichnungen erscheinen mit deterministischen synthetischen Texten.',
    loading: 'Synthetische Vorschauinhalte werden geladen',
    disabled: 'Deaktiviertes Bedienelement der synthetischen Vorschau',
    invalid: 'Ungültiger Wert der synthetischen Vorschau',
    required: 'Erforderlicher Wert der synthetischen Vorschau',
    inputLabel: 'Synthetische Vorschaudatensätze durchsuchen',
    inputPlaceholder: 'Alle synthetischen Vorschaudatensätze durchsuchen',
    inputError: 'Gib eine vollständige und gültige synthetische Vorschaureferenz ein.',
    textAreaLabel: 'Ausführliche synthetische Evidenznotiz',
    textAreaPlaceholder: 'Ausführliche synthetische Evidenznotiz schreiben',
    checkboxOff: 'Nicht ausgewählte Benachrichtigungseinstellung',
    checkboxOn: 'Ausgewählte Benachrichtigungseinstellung',
    checkboxMixed: 'Teilweise ausgewählte Benachrichtigungseinstellung',
    radioLegend: 'Bevorzugte Benachrichtigungshäufigkeit',
    radioInvalid: 'Synthetische Benachrichtigungshäufigkeit mit einem Fehler',
    radioDisabled: 'Deaktivierte synthetische Benachrichtigungshäufigkeit',
    radioLoading: 'Synthetische Benachrichtigungshäufigkeit wird aktuell geladen',
    switchOff: 'Synthetische Benachrichtigungen sind derzeit ausgeschaltet',
    switchOn: 'Synthetische Benachrichtigungen sind derzeit eingeschaltet',
    switchInvalid: 'Ungültige synthetische Benachrichtigungseinstellung',
    switchDisabled: 'Deaktivierte synthetische Benachrichtigungseinstellung',
    switchLoading: 'Synthetische Benachrichtigungseinstellung wird geladen',
    optionAlpha: 'Sofortige synthetische Benachrichtigung',
    optionBeta: 'Tägliche synthetische Übersicht',
    optionGamma: 'Wöchentliche synthetische Übersicht',
    openDialog: 'Dialog zur synthetischen Prüfung öffnen',
    dialogTitle: 'Synthetische Vorschauänderung prüfen',
    dialogDescription: 'Vorgeschlagene synthetische Vorschauaktion bestätigen.',
    dialogBody: 'Diese erweiterte Demo verändert keine echten Produktdaten.',
    continue: 'Mit der synthetischen Vorschau fortfahren',
    close: 'Erweiterte Vorschauoberfläche schließen',
    delete: 'Synthetischen Vorschaudatensatz löschen',
    cancel: 'Synthetische Vorschauaktion abbrechen',
    confirm: 'Löschen des synthetischen Vorschaudatensatzes bestätigen',
    alertTitle: 'Synthetischen Vorschaudatensatz löschen?',
    alertConsequence: 'Diese erweiterte Vorschauaktion wird nicht gespeichert.',
    openSheet: 'Seitenpanel für synthetische Filter öffnen',
    sheetTitle: 'Erweiterte synthetische Evidenz filtern',
    sheetDescription:
      'Wähle deterministische Filterwerte ausschließlich für diese isolierte Vorschau.',
    apply: 'Filter der synthetischen Vorschau anwenden',
    openPopover: 'Popover mit synthetischen Optionen öffnen',
    tooltipLabel: 'Erweiterte Hilfe zur Tastaturinteraktion anzeigen',
    tooltipContent: 'Erweiterte Tastaturhilfe erscheint zuverlässig bei Fokus und Hover.',
    openMenu: 'Aktionen des synthetischen Datensatzes öffnen',
    menuLabel: 'Aktionen für synthetische Vorschaudaten',
    edit: 'Synthetischen Vorschaudatensatz bearbeiten',
    copy: 'Synthetische Vorschaureferenz kopieren',
    copyDescription: 'Kopiere die Referenz auf diesen synthetischen Vorschaudatensatz, um sie in einer anderen Anwendung einzufügen.',
    thumbsUp: 'Positiv werten',
    thumbsDown: 'Negativ beurteilen',
    toastProvider: 'Erweiterte Vorschau-Benachrichtigungen',
    toastViewport: 'Erweiterter Benachrichtigungsbereich',
    toastTitle: 'Synthetische Vorschauänderung lokal gespeichert',
    toastDescription: 'Erweiterter Vorschauzustand wurde lokal aktualisiert.',
    undo: 'Lokale Vorschauänderung rückgängig machen',
    undoAlt: 'Letzte Vorschauänderung rückgängig machen',
    badge: 'Status der synthetischen Vorschau',
    statusRunning: 'Synthetische Vorschau wird derzeit ausgeführt',
    cardTitle: 'Erweiterte Zusammenfassung synthetischer Evidenz',
    cardDescription: 'Ruhige synthetische Oberfläche ohne Erhebung.',
    sectionTitle: 'Erweiterter semantischer Inhaltsabschnitt',
    sectionDescription:
      'Semantische Abschnitte bewahren die Überschriftenfolge des Dokuments ohne erzwungene dekorative Kartenoptik.',
    tableCaption: 'Erweiterte synthetische Prüfliste zur Barrierefreiheit',
    tableTitle: 'Titel des synthetischen Prüfeintrags',
    tableStatus: 'Status des synthetischen Prüfeintrags',
    tableRowTitle: 'Erweiterte Barrierefreiheitshinweise prüfen',
    tableRowStatus: 'Bereit für die synthetische Barrierefreiheitsprüfung',
    tableDangerStatus: 'Kein aktiver Verbraucher, Aufträge stehen aus',
    emptyTitle: 'Keine synthetischen Vorschaudatensätze',
    emptyDescription:
      'Erstelle einen synthetischen Vorschaudatensatz für diesen vollständigen Leerzustand.',
    missingEvidence: 'Eine weitere unterstützende Referenz',
    create: 'Synthetischen Vorschaudatensatz anlegen',
    progressLabel: 'Fortschritt des synthetischen Evidenzimports',
    progressStatus: 'Synthetischer Import: 42 Prozent',
    progressIndeterminate: 'Fortschritt der synthetischen Evidenzindexierung',
    progressWaiting: 'Wartet auf vollständige synthetische Eingabe',
    avatarPlaceholder: 'Unbekannte synthetische Vorschaunutzer',
    avatarName: 'Alex Morgan, synthetische Vorschaunutzer',
    separatorRegion: 'Erweiterte synthetische Vorschaudatensätze',
    separatorMetadata: 'Synthetisch vor fünf Minuten aktualisiert',
    separatorRecords: 'Drei deterministische synthetische Vorschaudatensätze',
    tabsDisabled: 'Nicht verfügbarer Abschnitt der synthetischen Vorschau',
    tabOverview: 'Übersicht des synthetischen Datensatzes',
    tabEvidence: 'Synthetische Evidenz und Quellenreferenzen',
    tabActivity: 'Letzte Aktivitäten des synthetischen Datensatzes',
    tabOverviewContent: 'Erweiterte Zusammenfassung des synthetischen Datensatzes.',
    tabEvidenceContent: 'Drei deterministische synthetische Quellen ohne Kundeninhalte.',
    tabActivityContent: 'Keine Produktaktivität wurde durch diese Vorschau gespeichert.',
    selectLabel: 'Deterministischen synthetischen Status auswählen',
    selectDisabled: 'Statusauswahl synthetisch deaktiviert',
    selectLoading: 'Statusauswahl wird synthetisch geladen',
    selectGroup: 'Deterministische synthetische Werte des Workflow-Status',
    selectPlaceholder: 'Einen synthetischen Workflow-Status auswählen',
    selectInvalid: 'Gültigen deterministischen synthetischen Wert auswählen.',
    selectGuidance:
      'UI-002: Select bleibt deterministischen Mengen mit ungefähr zehn oder weniger Optionen vorbehalten. Für durchsuchbare oder umfangreiche Mengen ist Combobox erforderlich; Kontakt- und Firmenauswahlen müssen immer Combobox verwenden. Dieser erweiterte Hinweis prüft robuste erklärende Texte.',
    selectSizeLabels: {
      xs: 'Extra kleine synthetische Auswahlliste',
      sm: 'Kleine synthetische Auswahlliste',
      md: 'Mittlere synthetische Auswahlliste',
      lg: 'Große synthetische Auswahlliste',
    },
    selectStateLabels: {
      default: 'Standardzustand der synthetischen Auswahlliste',
      disabled: 'Deaktivierter Zustand der synthetischen Auswahlliste',
      loading: 'Ladezustand der synthetischen Auswahlliste',
      invalid: 'Ungültiger Zustand der synthetischen Auswahlliste',
    },
    comboboxLabel: 'Synthetischen Kontakt suchen und wählen',
    comboboxPlaceholder: 'Bekannten synthetischen Kontakt auswählen',
    comboboxSearch: 'Alle synthetischen Kontakte durchsuchen',
    comboboxLoading: 'Synthetische Kontakte werden vollständig geladen',
    comboboxEmpty: 'Keine passenden synthetischen Kontakte gefunden',
    comboboxError: 'Synthetische Kontakte konnten erneut nicht geladen werden.',
    comboboxStateLabels: {
      single: 'Erfolgreiche synthetische Einzelauswahl',
      multiple: 'Erfolgreiche Auswahl mehrerer Kontakte',
      loading: 'Dauerhaftes Laden synthetischer Kontakte',
      empty: 'Leere Ergebnisse für synthetische Kontakte',
      error: 'Kontakt-Ladefehler mit erneutem Versuch',
      disabled: 'Deaktivierter Zustand des synthetischen Kombinationsfelds',
      invalid: 'Ungültiger Zustand des synthetischen Kombinationsfelds',
    },
    retry: 'Laden der synthetischen Vorschaudaten erneut versuchen',
    commandOpen: 'Erweitertes synthetisches Befehlsmenü öffnen',
    commandLabel: 'Synthetisches durchsuchbares Befehlsmenü',
    commandTitle: 'Erweitertes synthetisches Befehlsmenü',
    commandDescription: 'Synthetischen Befehlswortschatz vollständig durchsuchen.',
    commandSearch: 'Alle synthetischen Vorschaubefehle durchsuchen',
    commandEmpty: 'Keine passenden synthetischen Vorschaubefehle vorhanden',
    commandGroup: 'Verfügbare synthetische Vorschauaktionen',
    commandKeyboardHelp:
      'Tastaturhilfe: Alt + Umschalt + K öffnet das Befehlsmenü; Pfeiltasten bewegen; Eingabe wählt; Escape schließt die Oberfläche.',
    commandResultCount: (count) => `${count} passende synthetische Befehlsergebnisse verfügbar`,
    accordionSingle: 'Synthetisches Akkordeon mit Einzelauswahl',
    accordionMultiple: 'Synthetisches Akkordeon mit Mehrfachauswahl',
    accordionDisabled: 'Deaktiviertes Beispiel eines synthetischen Akkordeons',
    accordionQuestionOne: 'Welche synthetischen Daten nutzt diese Vorschau?',
    accordionAnswerOne: 'Nur deterministische synthetische Vorschaudaten werden verwendet.',
    accordionQuestionTwo: 'Speichert diese erweiterte Vorschau Einstellungen?',
    accordionAnswerTwo:
      'Nein. Alle Modusattribute bleiben auf diesen isolierten Vorschau-Container begrenzt.',
    scrollVertical: 'Vertikale erweiterte synthetische Datensätze',
    scrollHorizontal: 'Horizontale erweiterte synthetische Datensätze',
    scrollBoth: 'Zweiachsige erweiterte synthetische Datensätze',
    noCustomerData: 'Diese Vorschau enthält keinerlei Kundendaten',
  },
} satisfies Record<PreviewLocale, PreviewCopy>

export const PREVIEW_LONG_COPY = {
  en: { ...PREVIEW_LONG_PROSE_COPY.en, ...PREVIEW_LONG_LABEL_OVERRIDES.en },
  de: { ...PREVIEW_LONG_PROSE_COPY.de, ...PREVIEW_LONG_LABEL_OVERRIDES.de },
} satisfies Record<PreviewLocale, PreviewCopy>
