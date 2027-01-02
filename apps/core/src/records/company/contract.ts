// What the model reads about a company in the data.change contract.
import { COMPANY_FIELD_NAMES, COMPANY_FIELDS } from './fields'

export const companyContract = [
  '- company: an organisation or a business of one person. Creating needs name; put everything the user gave or a source shows into that one call. Changing sends only what changes. A person is a contact, their role at a company a contact_company.',
  ...COMPANY_FIELD_NAMES.map(name => `  - ${name}: ${COMPANY_FIELDS[name].help}`),
  '  - contact_id: the sign of an existing contact to link to it.',
  '  - postal_addresses, phones, emails: an entry adds one. To change a stored one give existing = its address, number or e-mail as read, with the new values; with remove: true it is ended and kept as history.',
  '  - The receipt names what is stored. An exact name or website returns the existing company without changing it, an ambiguous one is refused.',
].join('\n')
