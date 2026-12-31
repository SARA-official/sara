import type { PreviewLocale } from './preview-copy'

export interface LayoutPreviewCopy {
  catalogueTitle: string
  catalogueDescription: string
  sectionDescriptions: Record<LayoutPreviewName, string>
  appFrame: {
    navigationLabel: string
    mainLabel: string
    skipLinkLabel: string
    navigationCopy: string
    commandBarCopy: string
    mobileBarCopy: string
    mobileNavigationCopy: string
    contentCopy: string
    routeAnnouncement: string
  }
  document: {
    scrollRegionLabel: string
    headerCopy: string
    titleCopy: string
    bodyCopy: string
    bottomBarCopy: string
  }
  workspace: {
    scrollRegionLabel: string
    headerCopy: string
    titleCopy: string
    bodyCopy: string
    bottomBarCopy: string
  }
  split: {
    openSecondaryLabel: string
    primaryLabel: string
    secondaryLabel: string
    closeSecondaryLabel: string
    primaryHeading: string
    primaryBody: string
    secondaryHeading: string
    secondaryBody: string
  }
  canvas: {
    canvasLabel: string
    inspectorLabel: string
    canvasHeading: string
    inspectorHeading: string
    inspectorBody: string
  }
}

export const LAYOUT_PREVIEW_NAMES = [
  'AppFrame',
  'DocumentLayout',
  'WorkspaceLayout',
  'SplitLayout',
  'CanvasLayout',
] as const

export type LayoutPreviewName = (typeof LAYOUT_PREVIEW_NAMES)[number]

const NORMAL_LAYOUT_COPY = {
  en: {
    catalogueTitle: 'Application frame and route layouts',
    catalogueDescription:
      'Five deterministic layout previews use synthetic data and the current preview modes.',
    sectionDescriptions: {
      AppFrame: 'Responsive application frame with navigation and command slots.',
      DocumentLayout: 'Document flow with one page scroll owner.',
      WorkspaceLayout: 'Fixed workspace with one feature scroll owner.',
      SplitLayout: 'Primary content and an independently scrolling sources rail.',
      CanvasLayout: 'Pan-and-zoom canvas with an optional inspector.',
    },
    appFrame: {
      navigationLabel: 'Preview navigation',
      mainLabel: 'Preview application content',
      skipLinkLabel: 'Skip to preview content',
      navigationCopy: 'Navigation and history',
      commandBarCopy: 'Command bar',
      mobileBarCopy: 'Mobile command bar',
      mobileNavigationCopy: 'Four mobile destinations',
      contentCopy: 'Synthetic application content',
      routeAnnouncement: 'Preview layout loaded',
    },
    document: {
      scrollRegionLabel: 'Document preview',
      headerCopy: 'Sticky document header',
      titleCopy: 'Synthetic document',
      bodyCopy: 'A focused reading surface with one explicit page scroll owner.',
      bottomBarCopy: 'Document action',
    },
    workspace: {
      scrollRegionLabel: 'Workspace preview',
      headerCopy: 'Workspace tools',
      titleCopy: 'Synthetic workspace',
      bodyCopy: 'Feature content remains reachable inside one owned scroll region.',
      bottomBarCopy: 'Workspace action',
    },
    split: {
      openSecondaryLabel: 'Open preview sources',
      primaryLabel: 'Primary preview content',
      secondaryLabel: 'Preview sources',
      closeSecondaryLabel: 'Close preview sources',
      primaryHeading: 'Synthetic record',
      primaryBody: 'The primary pane keeps its own reachable content.',
      secondaryHeading: 'Synthetic sources',
      secondaryBody: 'The sources rail scrolls independently without customer data.',
    },
    canvas: {
      canvasLabel: 'Preview canvas',
      inspectorLabel: 'Preview inspector',
      canvasHeading: 'Synthetic canvas surface',
      inspectorHeading: 'Synthetic inspector',
      inspectorBody: 'Inspector details remain independently reachable.',
    },
  },
  de: {
    catalogueTitle: 'Anwendungsrahmen und Routenlayouts',
    catalogueDescription:
      'Fünf deterministische Layoutvorschauen verwenden synthetische Daten und die aktuellen Vorschaumodi.',
    sectionDescriptions: {
      AppFrame: 'Responsiver Anwendungsrahmen mit Navigation und Befehlsleiste.',
      DocumentLayout: 'Dokumentfluss mit genau einem Scrollbereich für die Seite.',
      WorkspaceLayout: 'Fester Arbeitsbereich mit genau einem Feature-Scrollbereich.',
      SplitLayout: 'Primärinhalt und unabhängig scrollende Quellenleiste.',
      CanvasLayout: 'Schwenk- und zoombare Arbeitsfläche mit optionalem Inspektor.',
    },
    appFrame: {
      navigationLabel: 'Vorschaunavigation',
      mainLabel: 'Vorschau des Anwendungsinhalts',
      skipLinkLabel: 'Zum Vorschauinhalt springen',
      navigationCopy: 'Navigation und Verlauf',
      commandBarCopy: 'Befehlsleiste',
      mobileBarCopy: 'Mobile Befehlsleiste',
      mobileNavigationCopy: 'Vier mobile Ziele',
      contentCopy: 'Synthetischer Anwendungsinhalt',
      routeAnnouncement: 'Layoutvorschau geladen',
    },
    document: {
      scrollRegionLabel: 'Dokumentvorschau',
      headerCopy: 'Fixierte Dokumentkopfzeile',
      titleCopy: 'Synthetisches Dokument',
      bodyCopy: 'Eine ruhige Lesefläche mit genau einem festgelegten Scrollbereich.',
      bottomBarCopy: 'Dokumentaktion',
    },
    workspace: {
      scrollRegionLabel: 'Arbeitsbereichsvorschau',
      headerCopy: 'Werkzeuge des Arbeitsbereichs',
      titleCopy: 'Synthetischer Arbeitsbereich',
      bodyCopy: 'Feature-Inhalte bleiben in einem eigenen Scrollbereich vollständig erreichbar.',
      bottomBarCopy: 'Arbeitsbereichsaktion',
    },
    split: {
      openSecondaryLabel: 'Vorschauquellen öffnen',
      primaryLabel: 'Primärer Vorschauinhalt',
      secondaryLabel: 'Vorschauquellen',
      closeSecondaryLabel: 'Vorschauquellen schließen',
      primaryHeading: 'Synthetischer Datensatz',
      primaryBody: 'Der Primärbereich behält seine eigenen erreichbaren Inhalte.',
      secondaryHeading: 'Synthetische Quellen',
      secondaryBody: 'Die Quellenleiste scrollt unabhängig und enthält keine Kundendaten.',
    },
    canvas: {
      canvasLabel: 'Vorschauarbeitsfläche',
      inspectorLabel: 'Vorschauinspektor',
      canvasHeading: 'Synthetische Arbeitsfläche',
      inspectorHeading: 'Synthetischer Inspektor',
      inspectorBody: 'Details im Inspektor bleiben unabhängig erreichbar.',
    },
  },
} satisfies Record<PreviewLocale, LayoutPreviewCopy>

const LONG_LAYOUT_COPY = {
  en: {
    catalogueTitle: 'Complete application frame and route layout catalogue',
    catalogueDescription:
      'Five carefully authored deterministic layout demonstrations use synthetic fixture information and respond to every current preview mode.',
    sectionDescriptions: {
      AppFrame:
        'Responsive application frame demonstration with navigation, command, mobile bar, and destination slots.',
      DocumentLayout:
        'Extended document reading flow with exactly one explicitly designated page scroll owner.',
      WorkspaceLayout:
        'Fixed-height feature workspace with exactly one independently owned internal scrolling region.',
      SplitLayout:
        'Extended primary content area beside an independently scrolling synthetic sources and evidence rail.',
      CanvasLayout:
        'Keyboard-reachable pan-and-zoom canvas surface accompanied by an optional detailed inspector panel.',
    },
    appFrame: {
      navigationLabel: 'Extended synthetic preview navigation',
      mainLabel: 'Extended synthetic preview application content',
      skipLinkLabel: 'Skip directly to the extended synthetic preview content',
      navigationCopy: 'Extended navigation destinations and recent synthetic history',
      commandBarCopy: 'Extended keyboard-first application command bar',
      mobileBarCopy: 'Extended mobile application command bar',
      mobileNavigationCopy: 'Four clearly labelled mobile application destinations',
      contentCopy: 'Extended synthetic application content without any customer information',
      routeAnnouncement: 'Extended application layout preview has finished loading',
    },
    document: {
      scrollRegionLabel: 'Extended synthetic document preview region',
      headerCopy: 'Extended sticky document navigation and action header',
      titleCopy: 'Extended synthetic evidence and decision document',
      bodyCopy:
        'A deliberately expanded and focused reading surface demonstrates one explicit page scroll owner with reachable authored content.',
      bottomBarCopy: 'Continue with the synthetic document action',
    },
    workspace: {
      scrollRegionLabel: 'Extended synthetic workspace preview region',
      headerCopy: 'Extended workspace tools and contextual actions',
      titleCopy: 'Extended synthetic operational workspace',
      bodyCopy:
        'Deliberately expanded feature content remains completely reachable inside one independently owned internal scroll region.',
      bottomBarCopy: 'Continue with the synthetic workspace action',
    },
    split: {
      openSecondaryLabel: 'Open the extended synthetic preview sources panel',
      primaryLabel: 'Extended primary synthetic preview content',
      secondaryLabel: 'Extended synthetic preview sources and evidence',
      closeSecondaryLabel: 'Close the extended synthetic preview sources panel',
      primaryHeading: 'Extended synthetic operational record',
      primaryBody:
        'The deliberately expanded primary pane keeps its independently reachable synthetic record content.',
      secondaryHeading: 'Extended synthetic evidence sources',
      secondaryBody:
        'The deliberately expanded sources rail scrolls independently and contains no real customer information.',
    },
    canvas: {
      canvasLabel: 'Extended keyboard-reachable synthetic canvas',
      inspectorLabel: 'Extended synthetic canvas inspector panel',
      canvasHeading: 'Extended synthetic pan-and-zoom canvas surface',
      inspectorHeading: 'Extended synthetic canvas details inspector',
      inspectorBody:
        'Deliberately expanded inspector details remain independently reachable beside the canvas surface.',
    },
  },
  de: {
    catalogueTitle: 'Vollständiger Katalog für Anwendungsrahmen und Routenlayouts',
    catalogueDescription:
      'Fünf sorgfältig formulierte deterministische Layoutdemonstrationen verwenden synthetische Testinformationen und reagieren auf alle aktuellen Vorschaumodi.',
    sectionDescriptions: {
      AppFrame:
        'Responsive Demonstration des Anwendungsrahmens mit Navigation, Befehlsleiste, mobiler Leiste und Zielbereichen.',
      DocumentLayout:
        'Erweiterter Dokumentlesefluss mit genau einem ausdrücklich festgelegten Scrollbereich für die gesamte Seite.',
      WorkspaceLayout:
        'Arbeitsbereich mit fester Höhe und genau einem unabhängig verwalteten internen Scrollbereich.',
      SplitLayout:
        'Erweiterter Primärinhalt neben einer unabhängig scrollenden Leiste für synthetische Quellen und Evidenz.',
      CanvasLayout:
        'Per Tastatur erreichbare schwenk- und zoombare Arbeitsfläche mit einem optionalen ausführlichen Inspektor.',
    },
    appFrame: {
      navigationLabel: 'Erweiterte synthetische Vorschaunavigation',
      mainLabel: 'Erweiterter synthetischer Anwendungsinhalt der Vorschau',
      skipLinkLabel: 'Direkt zum erweiterten synthetischen Vorschauinhalt springen',
      navigationCopy: 'Erweiterte Navigationsziele und letzter synthetischer Verlauf',
      commandBarCopy: 'Erweiterte tastaturorientierte Befehlsleiste der Anwendung',
      mobileBarCopy: 'Erweiterte mobile Befehlsleiste der Anwendung',
      mobileNavigationCopy: 'Vier eindeutig bezeichnete mobile Anwendungsziele',
      contentCopy: 'Erweiterter synthetischer Anwendungsinhalt ohne echte Kundendaten',
      routeAnnouncement: 'Erweiterte Vorschau des Anwendungsrahmens wurde geladen',
    },
    document: {
      scrollRegionLabel: 'Erweiterter synthetischer Bereich der Dokumentvorschau',
      headerCopy: 'Erweiterte fixierte Dokumentnavigation mit kontextbezogenen Aktionen',
      titleCopy: 'Erweitertes synthetisches Evidenz- und Entscheidungsdokument',
      bodyCopy:
        'Eine bewusst verlängerte ruhige Lesefläche zeigt genau einen festgelegten Seitenscrollbereich mit erreichbaren Inhalten.',
      bottomBarCopy: 'Mit der synthetischen Dokumentaktion fortfahren',
    },
    workspace: {
      scrollRegionLabel: 'Erweiterter synthetischer Bereich der Arbeitsbereichsvorschau',
      headerCopy: 'Erweiterte Werkzeuge und kontextbezogene Aktionen des Arbeitsbereichs',
      titleCopy: 'Erweiterter synthetischer operativer Arbeitsbereich',
      bodyCopy:
        'Bewusst verlängerte Feature-Inhalte bleiben in genau einem unabhängig verwalteten internen Scrollbereich vollständig erreichbar.',
      bottomBarCopy: 'Mit der synthetischen Arbeitsbereichsaktion fortfahren',
    },
    split: {
      openSecondaryLabel: 'Das erweiterte Panel mit synthetischen Vorschauquellen öffnen',
      primaryLabel: 'Erweiterter primärer synthetischer Vorschauinhalt',
      secondaryLabel: 'Erweiterte synthetische Vorschauquellen und Evidenz',
      closeSecondaryLabel: 'Das erweiterte Panel mit synthetischen Vorschauquellen schließen',
      primaryHeading: 'Erweiterter synthetischer operativer Datensatz',
      primaryBody:
        'Der bewusst verlängerte Primärbereich behält seine unabhängig erreichbaren synthetischen Datensatzinhalte.',
      secondaryHeading: 'Erweiterte synthetische Evidenzquellen',
      secondaryBody:
        'Die bewusst verlängerte Quellenleiste scrollt unabhängig und enthält keinerlei echte Kundendaten.',
    },
    canvas: {
      canvasLabel: 'Erweiterte per Tastatur erreichbare synthetische Arbeitsfläche',
      inspectorLabel: 'Erweitertes synthetisches Inspektorpanel der Arbeitsfläche',
      canvasHeading: 'Erweiterte synthetische schwenk- und zoombare Arbeitsfläche',
      inspectorHeading: 'Erweiterter synthetischer Detailinspektor der Arbeitsfläche',
      inspectorBody:
        'Bewusst verlängerte Details im Inspektor bleiben neben der Arbeitsfläche unabhängig erreichbar.',
    },
  },
} satisfies Record<PreviewLocale, LayoutPreviewCopy>

export function getLayoutPreviewCopy(locale: PreviewLocale, longText: boolean): LayoutPreviewCopy {
  return longText ? LONG_LAYOUT_COPY[locale] : NORMAL_LAYOUT_COPY[locale]
}
