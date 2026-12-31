/** Display mapping only: a BullMQ failed entry is already terminal, never retry it here. */
export function terminalQueueFailureReason(rawReason: string | null, attempts: number, limit: number): string {
  if (!rawReason) return 'Beendet, Grund: Der ursprüngliche Fehlergrund wurde nicht gespeichert.'
  if (/^beendet, grund/i.test(rawReason)) return rawReason
  if (/stalled more than allowable limit/i.test(rawReason))
    return 'Beendet, Grund: Die Verarbeitung stand wiederholt still.'
  if (/40001|could not serialize|serialization failure/i.test(rawReason))
    return 'Beendet, Grund: Ein Datenbankkonflikt blieb nach den Wiederholungen bestehen.'
  if (/40p01|deadlock detected/i.test(rawReason))
    return 'Beendet, Grund: Ein Datenbankkonflikt konnte nicht aufgelöst werden.'
  if (attempts >= limit)
    return 'Beendet, Grund: Die Verarbeitung ist fehlgeschlagen und die zulässigen Versuche sind aufgebraucht.'
  return 'Beendet, Grund: Die Verarbeitung wurde wegen eines Fehlers abgebrochen. Der ursprüngliche Fehler steht in den Details.'
}
