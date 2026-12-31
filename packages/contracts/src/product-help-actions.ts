import { CANONICAL_APPLICATION_ROUTES } from './application-route-registry'

/**
 * Product Help actions are navigation intents only. The application route registry remains the
 * sole owner of concrete paths, while this allowlist defines which reviewed product destinations
 * Help articles and SARA may offer.
 */
export type ProductHelpRouteId = (typeof CANONICAL_APPLICATION_ROUTES)[number]['id']

export interface ProductHelpActionDefinition<Key extends string = string> {
  key: Key
  kind: 'navigate'
  routeId: ProductHelpRouteId
  label: Readonly<{ de: string; en: string }>
}

export const PRODUCT_HELP_ACTIONS = defineProductHelpActions({
  'help.open': action('help.open', 'resources.help', 'SARA Help öffnen', 'Open SARA Help'),
  'chat.open': action('chat.open', 'resources.chat', 'SARA öffnen', 'Open SARA'),
  'account.connections.open': action(
    'account.connections.open',
    'account.connections',
    'Verbindungen öffnen',
    'Open connections'
  ),
  'calendar.open': action(
    'calendar.open',
    'resources.calendar',
    'Kalender öffnen',
    'Open calendar'
  ),
  'hats.open': action('hats.open', 'resources.hats', 'Hats öffnen', 'Open Hats'),
  'tasks.open': action('tasks.open', 'resources.tasks', 'Aufgaben öffnen', 'Open tasks'),
  'initiatives.open': action(
    'initiatives.open',
    'resources.initiatives',
    'Initiativen öffnen',
    'Open initiatives'
  ),
  'contacts.open': action(
    'contacts.open',
    'resources.contacts',
    'Kontakte öffnen',
    'Open contacts'
  ),
  'companies.open': action(
    'companies.open',
    'resources.companies',
    'Unternehmen öffnen',
    'Open companies'
  ),
  'employees.open': action(
    'employees.open',
    'resources.ai-employees',
    'KI-Mitarbeiter öffnen',
    'Open AI employees'
  ),
  'approvals.open': action(
    'approvals.open',
    'resources.approvals',
    'Bestätigungen öffnen',
    'Open confirmations'
  ),
  'policies.open': action(
    'policies.open',
    'resources.policies',
    'Berechtigungen öffnen',
    'Open permissions'
  ),
  'automations.open': action(
    'automations.open',
    'resources.automations',
    'Automationen öffnen',
    'Open automations'
  ),
})

export type ProductHelpActionKey = keyof typeof PRODUCT_HELP_ACTIONS

export function isProductHelpRouteId(value: string): value is ProductHelpRouteId {
  return CANONICAL_APPLICATION_ROUTES.some((route) => route.id === value)
}

export function isProductHelpActionKey(value: string): value is ProductHelpActionKey {
  return Object.prototype.hasOwnProperty.call(PRODUCT_HELP_ACTIONS, value)
}

export function getProductHelpActionDefinition(
  key: ProductHelpActionKey
): ProductHelpActionDefinition {
  return PRODUCT_HELP_ACTIONS[key]
}

function action<const Key extends string>(
  key: Key,
  routeId: ProductHelpRouteId,
  de: string,
  en: string
): ProductHelpActionDefinition<Key> {
  return { key, kind: 'navigate', routeId, label: { de, en } }
}

function defineProductHelpActions<
  const Definitions extends {
    readonly [Key in keyof Definitions & string]: ProductHelpActionDefinition<Key>
  },
>(definitions: Definitions): Definitions {
  return definitions
}
