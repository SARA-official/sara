import type { RoutineCadence } from './routineSchedule'

export interface StandardRoutine {
  key: string
  cadence: RoutineCadence
  translations: Record<'de' | 'en', { name: string; text: string }>
}

export const standardRoutines: StandardRoutine[] = [
  {
    key: 'meeting_notes',
    cadence: { kind: 'daily', time: '18:00' },
    translations: {
      de: {
        name: 'Meeting-Notizen',
        text: 'Lies alle Termine von morgen mit mindestens einem Teilnehmer außer mir und schreibe je Termin eine kurze Notiz: Teilnehmer, ihre letzte Mail an mich oder von mir, offene Aufgaben und Deals mit ihnen; nenne fehlende Angaben ausdrücklich.',
      },
      en: {
        name: 'Meeting notes',
        text: 'Read all of tomorrow’s appointments with at least one participant other than me and write a short note for each: participants, their last email to or from me, open tasks and deals with them; explicitly mention missing information.',
      },
    },
  },
  {
    key: 'pipedrive_deals',
    cadence: { kind: 'weekly', time: '08:00', weekdays: [1, 2, 3, 4, 5] },
    translations: {
      de: {
        name: 'Pipedrive-Deals',
        text: 'Lies in Pipedrive alle Deals und Notizen, in denen ich seit dem letzten Lauf markiert wurde, und nenne je Deal Titel, wer mich markiert hat, worum es geht und einen Vorschlag für den nächsten Schritt; ändere nichts in Pipedrive.',
      },
      en: {
        name: 'Pipedrive deals',
        text: 'Read all deals and notes in Pipedrive in which I was mentioned since the last run, and for each deal give the title, who mentioned me, what it is about, and a suggested next step; do not change anything in Pipedrive.',
      },
    },
  },
  {
    key: 'weekly_priorities',
    cadence: { kind: 'weekly', time: '08:00', weekdays: [1] },
    translations: {
      de: {
        name: 'Wochenprioritäten',
        text: 'Lies meine Wochenprioritäten; ist für diese Woche keine gesetzt, frage mich in einem Satz, was diese Woche zählt; sonst nenne sie in einer Zeile.',
      },
      en: {
        name: 'Weekly priorities',
        text: 'Read my weekly priorities; if none are set for this week, ask me in one sentence what matters this week; otherwise state them in one line.',
      },
    },
  },
  {
    key: 'company_news',
    cadence: { kind: 'weekly', time: '07:00', weekdays: [1] },
    translations: {
      de: {
        name: 'Firmen-News',
        text: 'Lies die Firmenliste des Workspace vollständig über alle Seiten und berücksichtige alle aktiven, nicht gelöschten Firmen ohne Auswahl nach Rolle, Kunde oder Testdaten. Suche für jede Firma Neuigkeiten der letzten sieben Tage im Land und in der Sprache der Firma und nenne je Firma Fund, Quelle und Datum oder „nichts Neues“. Führe jede Firma, die nicht gesucht werden konnte, mit dem Grund als Lücke auf; ändere keine Firmendaten.',
      },
      en: {
        name: 'Company news',
        text: 'Read the entire workspace company list across all pages and include every active, non-deleted company without filtering by role, customer status or test data. Search for news from the last seven days for each company in its country and language, and provide the finding, source and date or “nothing new” for each. List every company that could not be searched as a gap with the reason; do not change any company data.',
      },
    },
  },
]
