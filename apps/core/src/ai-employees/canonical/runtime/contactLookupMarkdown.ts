// One contact found by its reference, address or name, as text. It carries the sign the other reads and the receipts
// give the same contact.
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { literal } from '../start/firstInputMarkdown'
import { DATA_ONLY, recordFields } from './recordMarkdown'

type Row = Record<string, unknown>
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

/** Undefined for anything that is not one found contact. */
export function contactLookupMarkdown(contact: unknown, cite?: CitationHeading): string | undefined {
  if (!object(contact) || typeof contact.id !== 'string' || !UUID.test(contact.id) || !Array.isArray(contact.emails)) return
  const print = { handle: (ref: string) => cite?.sign?.(ref) ?? cite?.handle?.(ref) ?? ref, zone: 'Europe/Vienna' }
  const { id, first_name: first, last_name: last, companies, nickname, emails, phones, websites, postal_addresses } = contact
  const links = (Array.isArray(companies) ? companies.filter(object) : []).map((company: Row) => '- ' + [
    typeof company.id === 'string' && print.handle('company:' + company.id), literal(String(company.name ?? '')),
    company.role && 'role ' + literal(String(company.role)), company.department && 'department ' + literal(String(company.department)), company.is_primary === true && 'primary',
    typeof company.company_link_id === 'string' && 'company_link_id ' + print.handle('contact_company:' + company.company_link_id)].filter(Boolean).join(' · '))
  return ['## Contact · found', '### ' + print.handle('contact:' + id) + ' ' + literal([first, last].filter(Boolean).join(' ')),
    recordFields({ nickname, emails, phones, websites, postal_addresses }, print).join('\n'),
    links.length ? 'current companies\n' + links.join('\n') : 'No current company.',
    'Every stored email, phone, website and postal address is shown. Notes and ended companies are not. ' + DATA_ONLY].filter(Boolean).join('\n\n')
}
