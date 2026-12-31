import type {
  GlobalNavigationContextItem,
  GlobalNavigationCopy,
} from '@/design-system/layout/GlobalNavigation'
import type { MobileBarCopy, MobileNavigationCopy } from '@/design-system/layout/MobileNavigation'
import type { TopHeaderCopy } from '@/design-system/layout/TopHeader'

import deNavigation from '../../../messages/de/navigation.json'
import enNavigation from '../../../messages/en/navigation.json'
import type { PreviewLocale } from './preview-copy'

export const NAVIGATION_PREVIEW_NAMES = [
  'GlobalNavigation',
  'TopHeader',
  'MobileNavigation',
  'MobileDrawer',
] as const

export type NavigationPreviewName = (typeof NAVIGATION_PREVIEW_NAMES)[number]

interface SyntheticNavigationPreviewCopy {
  catalogueTitle: string
  catalogueDescription: string
  sectionDescriptions: Record<NavigationPreviewName, string>
  globalNavigation: {
    fullVariantLabel: string
    subsetVariantLabel: string
    subsetNavigationLabel: string
    workspaceName: string
    hatContextLabel: string
    contextItems: readonly GlobalNavigationContextItem[]
  }
  topHeader: {
    documentTitle: string
    documentMeta: string
    clockText: string
    meetingLabel: string
    activityLabel: string
    portraitLabel: string
  }
  drawerExample: {
    openLabel: string
    description: string
    closeLabel: string
    inputLabel: string
    inputPlaceholder: string
    routeChangeLabel: string
    routeFocusLabel: string
    openSecondLabel: string
    secondTitle: string
    secondDescription: string
    secondCloseLabel: string
    secondItemLabel: string
  }
  mobileSelectSheet: SyntheticSelectSheetCopy
}

interface SyntheticSelectSheetCopy {
  openLabel: string
  title: string
  groups: readonly { id: string; label: string; options: readonly { id: string; label: string; meta: number }[] }[]
  actionLabels: { all: string; create: string }
  searchLabel: string
  searchPlaceholder: string
  emptyLabel: string
}

const EN_SELECT_SHEET: SyntheticSelectSheetCopy = {
  openLabel: 'Open synthetic project picker',
  title: 'Switch synthetic project',
  groups: [
    {
      id: 'tasks',
      label: 'Synthetic projects',
      options: [
        { id: 'p1', label: 'Quarter launch', meta: 12 },
        { id: 'p2', label: 'Website refresh', meta: 7 },
        { id: 'p3', label: 'Partner onboarding', meta: 0 },
      ],
    },
    { id: 'records', label: 'Synthetic record boards', options: [{ id: 'r1', label: 'Synthetic leads', meta: 4 }] },
  ],
  actionLabels: { all: 'All synthetic projects', create: 'New synthetic project' },
  searchLabel: 'Find a synthetic project',
  searchPlaceholder: 'Find a synthetic project',
  emptyLabel: 'No synthetic project matches',
}

const DE_SELECT_SHEET: SyntheticSelectSheetCopy = {
  openLabel: 'Synthetische Projektauswahl öffnen',
  title: 'Synthetisches Projekt wechseln',
  groups: [
    {
      id: 'tasks',
      label: 'Synthetische Projekte',
      options: [
        { id: 'p1', label: 'Quartalsstart', meta: 12 },
        { id: 'p2', label: 'Website-Erneuerung', meta: 7 },
        { id: 'p3', label: 'Partner-Onboarding', meta: 0 },
      ],
    },
    { id: 'records', label: 'Synthetische Datensatz-Boards', options: [{ id: 'r1', label: 'Synthetische Leads', meta: 4 }] },
  ],
  actionLabels: { all: 'Alle synthetischen Projekte', create: 'Neues synthetisches Projekt' },
  searchLabel: 'Synthetisches Projekt suchen',
  searchPlaceholder: 'Synthetisches Projekt suchen',
  emptyLabel: 'Kein synthetisches Projekt passt',
}

export interface NavigationPreviewCopy {
  catalogueTitle: string
  catalogueDescription: string
  sectionDescriptions: Record<NavigationPreviewName, string>
  globalNavigation: SyntheticNavigationPreviewCopy['globalNavigation'] & {
    copy: GlobalNavigationCopy
  }
  topHeader: SyntheticNavigationPreviewCopy['topHeader'] & {
    copy: TopHeaderCopy
    areaLabel: string
  }
  mobileNavigation: {
    title: string
    barCopy: MobileBarCopy
    navigationCopy: MobileNavigationCopy
    notificationLabel: string
  }
  drawerExample: SyntheticNavigationPreviewCopy['drawerExample'] & {
    title: string
  }
  mobileDrawer: {
    resizeLabel: string
    pointLabels: { compact: string; half: string; full: string }
  }
  mobileSelectSheet: SyntheticSelectSheetCopy & { clearLabel: string }
}

const SYNTHETIC_COPY = {
  en: {
    normal: {
      catalogueTitle: 'Global and mobile navigation',
      catalogueDescription:
        'Four deterministic navigation previews use synthetic workspace and document data.',
      sectionDescriptions: {
        GlobalNavigation:
          'Five fixed areas, prop-driven visibility, workspace context, and recent items.',
        TopHeader: 'Complete command bar with optional meeting, activity, and notification states.',
        MobileNavigation: 'Current-area bar and four fixed mobile destinations.',
        MobileDrawer: 'Coordinated bottom sheets with route-aware focus management.',
      },
      globalNavigation: {
        fullVariantLabel: 'All fixed areas',
        subsetVariantLabel: 'Visible-area subset',
        subsetNavigationLabel: 'Filtered primary navigation',
        workspaceName: 'Northwind Operations',
        hatContextLabel: 'Operations lead',
        contextItems: [
          {
            id: 'launch-board',
            href: '#launch-board',
            title: 'Quarterly launch board',
            meta: '09:42',
            active: true,
          },
          {
            id: 'follow-up',
            href: '#follow-up',
            title: 'Customer follow-up',
            meta: 'Yesterday',
          },
        ],
      },
      topHeader: {
        documentTitle: 'Quarterly launch',
        documentMeta: 'Updated 4 minutes ago',
        clockText: '09:42',
        meetingLabel: 'Next meeting at 10:30',
        activityLabel: 'SARA is checking three sources',
        portraitLabel: 'SARA portrait',
      },
      drawerExample: {
        openLabel: 'Open recent items',
        description: 'Choose a synthetic recent item or continue typing.',
        closeLabel: 'Close recent items',
        inputLabel: 'Recent-item note',
        inputPlaceholder: 'Add a synthetic note',
        routeChangeLabel: 'Continue to synthetic record',
        routeFocusLabel: 'Synthetic route content',
        openSecondLabel: 'Open synthetic filters',
        secondTitle: 'Synthetic filters',
        secondDescription: 'The first sheet closes before this sheet opens.',
        secondCloseLabel: 'Close synthetic filters',
        secondItemLabel: 'Apply synthetic filter',
      },
      mobileSelectSheet: EN_SELECT_SHEET,
    },
    long: {
      catalogueTitle: 'Complete global and mobile navigation demonstration catalogue',
      catalogueDescription:
        'Four deterministic navigation demonstrations use deliberately expanded synthetic workspace, document, activity, meeting, and sheet fixture data.',
      sectionDescriptions: {
        GlobalNavigation:
          'Five fixed application areas, an explicit prop-driven visibility subset, separated synthetic workspace and hat context, and expanded recent items.',
        TopHeader:
          'Complete command bar demonstration with expanded optional meeting, SARA activity, document metadata, and notification states.',
        MobileNavigation:
          'Current-area mobile application bar accompanied by all four fixed mobile destination tabs.',
        MobileDrawer:
          'Coordinated bottom-sheet demonstration with route-aware focus management, an active input, and serialized secondary-sheet opening.',
      },
      globalNavigation: {
        fullVariantLabel: 'Complete five-area navigation demonstration',
        subsetVariantLabel: 'Permission-informed visible-area subset demonstration',
        subsetNavigationLabel: 'Filtered synthetic primary navigation demonstration',
        workspaceName: 'Northwind International Operations and Programme Delivery',
        hatContextLabel: 'International operations programme lead',
        contextItems: [
          {
            id: 'launch-board',
            href: '#launch-board',
            title: 'Quarterly international launch readiness and operational evidence board',
            meta: 'Updated at 09:42',
            active: true,
          },
          {
            id: 'follow-up',
            href: '#follow-up',
            title: 'Customer implementation follow-up and outstanding decision review',
            meta: 'Updated yesterday',
          },
        ],
      },
      topHeader: {
        documentTitle: 'Quarterly international launch readiness and operational evidence review',
        documentMeta: 'Updated with synthetic evidence four minutes ago',
        clockText: '09:42 Central European Time',
        meetingLabel: 'Next synthetic programme readiness meeting begins at 10:30',
        activityLabel:
          'SARA is checking three synthetic evidence sources for the operational readiness review',
        portraitLabel: 'SARA assistant activity portrait',
      },
      drawerExample: {
        openLabel: 'Open the expanded synthetic recent-items sheet',
        description:
          'Choose an expanded synthetic recent item, continue typing a fixture note, or demonstrate route-aware focus movement.',
        closeLabel: 'Close the expanded synthetic recent-items sheet',
        inputLabel: 'Expanded synthetic recent-item evidence note',
        inputPlaceholder: 'Add a deliberately expanded synthetic evidence note',
        routeChangeLabel: 'Continue to the expanded synthetic operational record',
        routeFocusLabel: 'Expanded synthetic route content focus target',
        openSecondLabel: 'Open the serialized synthetic evidence filters sheet',
        secondTitle: 'Expanded synthetic evidence and source filters',
        secondDescription:
          'The first demonstration sheet closes before this serialized secondary sheet becomes active.',
        secondCloseLabel: 'Close the expanded synthetic evidence filters sheet',
        secondItemLabel: 'Apply the expanded synthetic evidence filter selection',
      },
      mobileSelectSheet: EN_SELECT_SHEET,
    },
  },
  de: {
    normal: {
      catalogueTitle: 'Globale und mobile Navigation',
      catalogueDescription:
        'Vier deterministische Navigationsvorschauen verwenden synthetische Arbeitsbereichs- und Dokumentdaten.',
      sectionDescriptions: {
        GlobalNavigation:
          'Fünf feste Bereiche, eigenschaftsgesteuerte Sichtbarkeit, Arbeitsbereichskontext und zuletzt verwendete Elemente.',
        TopHeader:
          'Vollständige Befehlsleiste mit optionalen Besprechungs-, Aktivitäts- und Benachrichtigungszuständen.',
        MobileNavigation: 'Leiste des aktuellen Bereichs und vier feste mobile Ziele.',
        MobileDrawer: 'Koordinierte untere Dialogflächen mit routenbewusster Fokusverwaltung.',
      },
      globalNavigation: {
        fullVariantLabel: 'Alle festen Bereiche',
        subsetVariantLabel: 'Teilmenge sichtbarer Bereiche',
        subsetNavigationLabel: 'Gefilterte Hauptnavigation',
        workspaceName: 'Nordwind Betrieb',
        hatContextLabel: 'Betriebsleitung',
        contextItems: [
          {
            id: 'launch-board',
            href: '#launch-board',
            title: 'Board für den Quartalsstart',
            meta: '09:42',
            active: true,
          },
          {
            id: 'follow-up',
            href: '#follow-up',
            title: 'Kundennachverfolgung',
            meta: 'Gestern',
          },
        ],
      },
      topHeader: {
        documentTitle: 'Quartalsstart',
        documentMeta: 'Vor 4 Minuten aktualisiert',
        clockText: '09:42',
        meetingLabel: 'Nächste Besprechung um 10:30',
        activityLabel: 'SARA prüft drei Quellen',
        portraitLabel: 'SARA-Porträt',
      },
      drawerExample: {
        openLabel: 'Zuletzt verwendete Elemente öffnen',
        description: 'Ein synthetisches Element auswählen oder mit der Eingabe fortfahren.',
        closeLabel: 'Zuletzt verwendete Elemente schließen',
        inputLabel: 'Notiz zum zuletzt verwendeten Element',
        inputPlaceholder: 'Eine synthetische Notiz hinzufügen',
        routeChangeLabel: 'Zum synthetischen Datensatz wechseln',
        routeFocusLabel: 'Synthetischer Routeninhalt',
        openSecondLabel: 'Synthetische Filter öffnen',
        secondTitle: 'Synthetische Filter',
        secondDescription: 'Die erste Dialogfläche schließt, bevor diese geöffnet wird.',
        secondCloseLabel: 'Synthetische Filter schließen',
        secondItemLabel: 'Synthetischen Filter anwenden',
      },
      mobileSelectSheet: DE_SELECT_SHEET,
    },
    long: {
      catalogueTitle: 'Vollständiger Demonstrationskatalog für globale und mobile Navigation',
      catalogueDescription:
        'Vier deterministische Navigationsdemonstrationen verwenden bewusst erweiterte synthetische Testdaten für Arbeitsbereich, Dokument, Aktivität, Besprechung und Dialogflächen.',
      sectionDescriptions: {
        GlobalNavigation:
          'Fünf feste Anwendungsbereiche, eine ausdrückliche eigenschaftsgesteuerte Sichtbarkeitsteilmenge, getrennte synthetische Arbeitsbereichs- und Rollenkontexte sowie erweiterte zuletzt verwendete Elemente.',
        TopHeader:
          'Vollständige Demonstration der Befehlsleiste mit erweiterten optionalen Besprechungs-, SARA-Aktivitäts-, Dokumentmetadaten- und Benachrichtigungszuständen.',
        MobileNavigation:
          'Mobile Anwendungsleiste des aktuellen Bereichs zusammen mit allen vier festen mobilen Zielregisterkarten.',
        MobileDrawer:
          'Koordinierte Demonstration unterer Dialogflächen mit routenbewusster Fokusverwaltung, aktiver Eingabe und serialisiertem Öffnen einer zweiten Dialogfläche.',
      },
      globalNavigation: {
        fullVariantLabel: 'Vollständige Demonstration der Navigation mit fünf Bereichen',
        subsetVariantLabel:
          'Berechtigungsinformierte Demonstration einer Teilmenge sichtbarer Bereiche',
        subsetNavigationLabel: 'Gefilterte synthetische Demonstration der Hauptnavigation',
        workspaceName: 'Nordwind Internationaler Betrieb und Programmumsetzung',
        hatContextLabel: 'Leitung des internationalen Betriebsprogramms',
        contextItems: [
          {
            id: 'launch-board',
            href: '#launch-board',
            title:
              'Board für internationale Startbereitschaft und operative Nachweise des Quartals',
            meta: 'Aktualisiert um 09:42',
            active: true,
          },
          {
            id: 'follow-up',
            href: '#follow-up',
            title: 'Nachverfolgung der Kundenumsetzung und Prüfung offener Entscheidungen',
            meta: 'Gestern aktualisiert',
          },
        ],
      },
      topHeader: {
        documentTitle:
          'Prüfung der internationalen Startbereitschaft und operativen Nachweise des Quartals',
        documentMeta: 'Vor vier Minuten mit synthetischen Nachweisen aktualisiert',
        clockText: '09:42 mitteleuropäische Zeit',
        meetingLabel:
          'Die nächste synthetische Besprechung zur Programmbereitschaft beginnt um 10:30',
        activityLabel:
          'SARA prüft drei synthetische Nachweisquellen für die operative Bereitschaftsprüfung',
        portraitLabel: 'Aktivitätsporträt der SARA-Assistenz',
      },
      drawerExample: {
        openLabel: 'Die erweiterte synthetische Dialogfläche der letzten Elemente öffnen',
        description:
          'Ein erweitertes synthetisches Element auswählen, eine Testnotiz weiter eingeben oder die routenbewusste Fokusverschiebung demonstrieren.',
        closeLabel: 'Die erweiterte synthetische Dialogfläche der letzten Elemente schließen',
        inputLabel: 'Erweiterte synthetische Nachweisnotiz zum letzten Element',
        inputPlaceholder: 'Eine bewusst erweiterte synthetische Nachweisnotiz hinzufügen',
        routeChangeLabel: 'Zum erweiterten synthetischen Betriebsdatensatz wechseln',
        routeFocusLabel: 'Fokusziel des erweiterten synthetischen Routeninhalts',
        openSecondLabel: 'Die serialisierte Dialogfläche synthetischer Nachweisfilter öffnen',
        secondTitle: 'Erweiterte synthetische Nachweis- und Quellenfilter',
        secondDescription:
          'Die erste Demonstrationsfläche schließt, bevor diese serialisierte zweite Dialogfläche aktiv wird.',
        secondCloseLabel: 'Die erweiterte Dialogfläche synthetischer Nachweisfilter schließen',
        secondItemLabel: 'Die erweiterte Auswahl synthetischer Nachweisfilter anwenden',
      },
      mobileSelectSheet: DE_SELECT_SHEET,
    },
  },
} as const satisfies Record<
  PreviewLocale,
  Record<'normal' | 'long', SyntheticNavigationPreviewCopy>
>

const NAVIGATION_CATALOGUES = {
  en: enNavigation,
  de: deNavigation,
} as const

export function getNavigationPreviewCopy(
  locale: PreviewLocale,
  longText: boolean
): NavigationPreviewCopy {
  const catalogue = NAVIGATION_CATALOGUES[locale]
  const synthetic = SYNTHETIC_COPY[locale][longText ? 'long' : 'normal']

  return {
    ...synthetic,
    globalNavigation: {
      ...synthetic.globalNavigation,
      copy: {
        navigationLabel: catalogue.mobile.tabListLabel,
        areas: catalogue.areas,
        sections: catalogue.sections,
        switchWorkspace: catalogue.workspace.switchWorkspace,
        noWorkspace: catalogue.workspace.noWorkspace,
        moreContext: catalogue.controls.moreContext,
        collapseContext: catalogue.controls.collapseContext,
        expandContext: catalogue.controls.expandContext,
        more: catalogue.controls.more,
        less: catalogue.controls.less,
        collapseMore: catalogue.controls.collapseMore,
        expandMore: catalogue.controls.expandMore,
        context: catalogue.context,
      },
    },
    topHeader: {
      ...synthetic.topHeader,
      areaLabel: catalogue.areas.work,
      copy: {
        toggleSidebar: catalogue.controls.toggleSidebar,
        newConversation: catalogue.controls.newConversation,
        search: catalogue.controls.search,
        clock: catalogue.controls.clock,
        toggleQuiet: catalogue.controls.toggleQuiet,
        notifications: catalogue.controls.notifications,
      },
    },
    mobileNavigation: {
      title: catalogue.areas.today,
      notificationLabel: catalogue.controls.notifications,
      barCopy: { barLabel: catalogue.mobile.barLabel },
      navigationCopy: {
        tabListLabel: catalogue.mobile.tabListLabel,
        areas: {
          today: catalogue.areas.today,
          work: catalogue.areas.work,
          relations: catalogue.areas.relations,
          ask: catalogue.areas.ask,
        },
      },
    },
    drawerExample: {
      ...synthetic.drawerExample,
      title: catalogue.sections.recents,
    },
    mobileDrawer: {
      resizeLabel: catalogue.chatFooter.resize,
      pointLabels: {
        compact: catalogue.chatFooter.sizeCompact,
        half: catalogue.chatFooter.sizeHalf,
        full: catalogue.chatFooter.sizeFull,
      },
    },
    mobileSelectSheet: {
      ...synthetic.mobileSelectSheet,
      clearLabel: catalogue.context.rail.searchClear,
    },
  }
}
