const DISPLAY_LABELS: Record<string, { de: string; en: string }> = {
  de: { de: 'Deutsch', en: 'German' },
  en: { de: 'Englisch', en: 'English' },
  fr: { de: 'Französisch', en: 'French' },
  es: { de: 'Spanisch', en: 'Spanish' },
  it: { de: 'Italienisch', en: 'Italian' },
  male: { de: 'Männlich', en: 'Male' },
  female: { de: 'Weiblich', en: 'Female' },
  'non-binary': { de: 'Nichtbinär', en: 'Non-binary' },
  other: { de: 'Andere Angabe', en: 'Other' },
  unknown: { de: 'Unbekannt', en: 'Unknown' },
  external_email: { de: 'Externe E-Mail', en: 'External email' },
  email: { de: 'E-Mail', en: 'Email' },
  contact: { de: 'Kontakt', en: 'Contact' },
  company: { de: 'Firma', en: 'Company' },
  awaiting_contact: { de: 'Kontakt', en: 'Contact' },
  awaiting_us: { de: 'Wir', en: 'Us' },
  awaiting_me: { de: 'Ich', en: 'Me' },
  none: { de: 'Niemanden', en: 'No one' },
  lead: { de: 'Lead', en: 'Lead' },
  prospect: { de: 'Interessent', en: 'Prospect' },
  opportunity: { de: 'Chance', en: 'Opportunity' },
  customer: { de: 'Kunde', en: 'Customer' },
  active: { de: 'Aktiv', en: 'Active' },
  planned: { de: 'Geplant', en: 'Planned' },
  completed: { de: 'Abgeschlossen', en: 'Completed' },
  on_hold: { de: 'Pausiert', en: 'On hold' },
  cancelled: { de: 'Abgebrochen', en: 'Cancelled' },
  direct: { de: 'Direkt', en: 'Direct' },
  recurring: { de: 'Wiederkehrend', en: 'Recurring' },
  project: { de: 'Projekt', en: 'Project' },
  manual: { de: 'Manuell', en: 'Manual' },
  google: { de: 'Google', en: 'Google' },
  microsoft: { de: 'Microsoft', en: 'Microsoft' },
  import: { de: 'Import', en: 'Import' },
}

export function contactDisplayLabel(value: unknown, isGerman: boolean): string {
  const raw = typeof value === 'string' ? value.trim() : String(value ?? '').trim()
  if (!raw) return isGerman ? 'Nicht angegeben' : 'Not provided'
  const normalized = raw.toLowerCase()
  const known = DISPLAY_LABELS[normalized]
  if (known) return isGerman ? known.de : known.en

  // replace(/../g) statt replaceAll: das Web-tsconfig zielt unter ES2021, wo replaceAll
  // nicht in der Lib steht. Verhaltensgleich, ohne die Zielversion fuer zwei Stellen anzuheben.
  const humanized = normalized.replace(/_/g, ' ').replace(/-/g, ' ')
  return humanized.charAt(0).toUpperCase() + humanized.slice(1)
}
