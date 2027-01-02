// A company's e-mail addresses as they are stored: entries of company.contacts.emails, beside whatever else that column holds.
import { isRow } from '../shapes'

export interface StoredEmail { address: string; label: string | null; primary: boolean }

export function storedEmails(contacts: unknown): StoredEmail[] {
  const list = isRow(contacts) && Array.isArray(contacts.emails) ? contacts.emails : []
  return list.flatMap(entry => {
    const row = typeof entry === 'string' ? { value: entry } : isRow(entry) ? entry : {}
    const address = row.value ?? row.email ?? row.address
    return typeof address === 'string' && address.trim()
      ? [{ address: address.trim(), label: typeof row.label === 'string' ? row.label : null, primary: row.primary === true }] : []
  })
}

/** The column with these entries. The single `email` of older records is one of them. */
export function contactsWithEmails(contacts: unknown, emails: readonly StoredEmail[]): Record<string, unknown> {
  const { email: _single, emails: _list, ...rest } = isRow(contacts) ? contacts : {}
  return { ...rest, ...(emails.length ? { emails: emails.map(({ address, label, primary }) => ({ value: address, label, primary })) } : {}) }
}

/** All addresses of the column, the single one of older records included. */
export function allEmails(contacts: unknown): StoredEmail[] {
  const listed = storedEmails(contacts)
  const single = isRow(contacts) && typeof contacts.email === 'string' ? contacts.email.trim() : ''
  return single && !listed.some(entry => entry.address.toLowerCase() === single.toLowerCase())
    ? [{ address: single, label: null, primary: !listed.some(entry => entry.primary) }, ...listed] : listed
}
