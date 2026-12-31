/** Calendar preparation display texts. English is the default; source content is never translated. */
const texts = {
  title: {en: 'In {minutes} min.: {title}', de: 'In {minutes} Min.: {title}'},
  appointment: {en: 'Appointment', de: 'Termin'},
  unnamedParticipant: {en: 'Participant without a stored name', de: 'Teilnehmer ohne gespeicherten Namen'},
  unknownSender: {en: 'Unknown sender', de: 'Absender unbekannt'},
  unknownDate: {en: 'an unknown date', de: 'unbekanntem Datum'},
  participants: {en: 'With {names}.', de: 'Mit {names}.'},
  latestMail: {en: 'Latest email: “{subject}” on {date} ({sender}).', de: 'Letzte Mail: „{subject}“ vom {date} ({sender}).'},
  noMail: {en: 'No email with the participants in the last 30 days.', de: 'Keine Mail mit den Teilnehmern in den letzten 30 Tagen.'},
  noMailbox: {en: 'No email source selected.', de: 'Keine Mailquelle ausgewählt.'},
  noAddress: {en: 'No email address stored for the participants.', de: 'Keine Mailadresse der Teilnehmer gespeichert.'},
  incompleteMail: {en: 'The email source is incomplete; a latest email is not established.', de: 'Mailquelle unvollständig; eine letzte Mail ist nicht belegt.'},
  openPoints: {en: 'Open: {points}{more}.', de: 'Offen: {points}{more}.'},
  morePoints: {en: ' (+{count} more in the appointment)', de: ' (+{count} weitere im Termin)'},
} as const

export function briefingPrepText(key: keyof typeof texts, locale: string, values: Record<string, string | number> = {}) {
  const language = locale.toLowerCase().split(/[-_]/)[0] === 'de' ? 'de' : 'en'
  return texts[key][language].replace(/\{([a-z]+)\}/gi, (_, name: string) => {
    if (!(name in values)) throw new Error(`Missing calendar preparation text parameter: ${name}`)
    return String(values[name])
  })
}
