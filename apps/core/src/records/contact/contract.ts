// What the model reads about the fields of a contact that stand beside its identity.
import { CONTACT_RELATIONSHIPS } from './fields'

export const contactProfileContract = [
  '  - emails, phones, websites: further ones beside the main email and phone, e.g. emails [{address: "anna.muster@example.org", label?: "Private", primary?}], phones [{number: "+43 1 5550100", label?: "Mobile", primary?}], websites [{url: "https://example.org", label?}]. An entry adds one; existing = the stored value as read changes it (label, primary: true or a new value); existing with remove: true ends it and keeps it as history.',
  '  - postal_addresses: line_1, postal_code, locality, country_code, label?, primary?, e.g. {line_1: "Musterweg 1", postal_code: "1010", locality: "Wien"}. When changing, an entry with existing = the address as read changes or (remove: true) ends that one.',
  `  - business_relationship (what the contact is to the user: ${CONTACT_RELATIONSHIPS.join('|')}), is_active (false takes the contact out of the active list).`,
].join('\n')
