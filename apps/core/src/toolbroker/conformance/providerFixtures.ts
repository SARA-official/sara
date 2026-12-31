/**
 * Recorded provider response shapes and the provider-documented request parameters the
 * conformance suite and the fix agent reason with. Offline and synthetic: values are invented,
 * field NAMES follow the provider's public API documentation (cited per fixture). Nothing here is
 * read from a tenant.
 */

export interface ProviderNameExpectation {
  external_id: string | number
  /** Which name it is, e.g. customer, organization, person, deal, author. */
  role: string
  names: string[]
  /** Where the provider carries it, for the finding text. */
  source: string
}

export interface ProviderFixture {
  /** Documentation the field names follow. */
  docs: string
  records: Array<Record<string, unknown>>
  expect_names: ProviderNameExpectation[]
}

const MOCO_INVOICES: ProviderFixture = {
  docs: 'https://everii-group.github.io/mocoapp-api-docs/sections/invoices.html (GET /invoices)',
  records: [
    {
      id: 4711,
      customer_id: 991,
      project_id: 12,
      identifier: 'AR-2026-0428',
      date: '2026-02-01',
      due_date: '2026-03-01',
      title: 'Rechnung',
      recipient_address: 'Muehlhof Digital GmbH\nMaria Muster\nHauptstrasse 1\n1010 Wien',
      status: 'created',
      currency: 'EUR',
      net_total: 1200,
      gross_total: 1440,
    },
    {
      id: 4710,
      customer_id: 992,
      project_id: 13,
      identifier: 'AR-2026-0427',
      date: '2026-01-15',
      title: 'Rechnung',
      recipient_address: 'Other AG\nMax Muster\nRing 2\n8010 Graz',
      status: 'paid',
      currency: 'EUR',
      net_total: 300,
    },
  ],
  expect_names: [
    {
      external_id: 4711,
      role: 'customer',
      names: ['Muehlhof Digital GmbH'],
      source: 'first line of recipient_address; customer_id 991',
    },
  ],
}

export const CONNECTOR_PROVIDER_FIXTURES: Record<string, Record<string, ProviderFixture>> = {
  'moco.invoice.semantic': { invoice: MOCO_INVOICES },
  'moco.invoice.latest_n': { invoice: MOCO_INVOICES },
  'dolibarr.invoice.semantic': {
    invoice: {
      docs: 'Dolibarr REST API GET /invoices (htdocs/compta/facture/class/api_invoices.class.php); the list carries socid, not the third-party name',
      records: [
        {
          id: 81,
          ref: 'FA2602-0081',
          ref_client: 'PO-77',
          socid: 12,
          datef: '2026-02-01',
          total_ht: '1200.00',
          total_ttc: '1440.00',
          status: '1',
        },
        {
          id: 80,
          ref: 'FA2601-0080',
          socid: 13,
          datef: '2026-01-15',
          total_ht: '300.00',
          status: '2',
        },
      ],
      // The list response holds no name; resolving socid is a separate read (a finding of its own
      // in the audit, not something this check can demand from the payload).
      expect_names: [],
    },
  },
  'dolibarr.customer.semantic': {
    customer: {
      docs: 'Dolibarr REST API GET /thirdparties',
      records: [
        {
          id: 12,
          ref: 'Muehlhof Digital GmbH',
          name: 'Muehlhof Digital GmbH',
          name_alias: 'Muehlhof',
          client: '1',
          datec: '2026-02-01',
        },
        { id: 13, ref: 'Other AG', name: 'Other AG', client: '1', datec: '2026-01-15' },
      ],
      expect_names: [
        {
          external_id: 12,
          role: 'customer',
          names: ['Muehlhof Digital GmbH'],
          source: 'name',
        },
      ],
    },
  },
  'pipedrive.interaction.semantic': {
    interaction: {
      docs: 'https://developers.pipedrive.com/docs/api/v1/Notes#getNotes',
      records: [
        {
          id: 501,
          user_id: 7,
          deal_id: 31,
          person_id: 41,
          org_id: 51,
          content: '<p>Called Muehlhof about the renewal.</p>',
          add_time: '2026-02-01 10:00:00',
          update_time: '2026-02-01 10:00:00',
          deal: { title: 'Muehlhof renewal 2026' },
          organization: { name: 'Muehlhof Digital GmbH' },
          person: { name: 'Maria Muster' },
          user: { name: 'Fabian K', email: 'owner@example.invalid' },
        },
        {
          id: 500,
          user_id: 7,
          org_id: 52,
          content: 'Other AG follow-up',
          add_time: '2026-01-15 09:00:00',
          organization: { name: 'Other AG' },
        },
      ],
      expect_names: [
        {
          external_id: 501,
          role: 'organization',
          names: ['Muehlhof Digital GmbH'],
          source: 'organization.name',
        },
        { external_id: 501, role: 'person', names: ['Maria Muster'], source: 'person.name' },
        { external_id: 501, role: 'deal', names: ['Muehlhof renewal 2026'], source: 'deal.title' },
      ],
    },
  },
  'pipedrive.contact.semantic': {
    contact: {
      docs: 'https://developers.pipedrive.com/docs/api/v1/Persons#getPersons',
      records: [
        {
          id: 41,
          name: 'Maria Muster',
          first_name: 'Maria',
          last_name: 'Muster',
          org_id: { name: 'Muehlhof Digital GmbH', people_count: 3, value: 51 },
          org_name: 'Muehlhof Digital GmbH',
          email: [{ label: 'work', value: 'maria@example.invalid', primary: true }],
          add_time: '2026-02-01 10:00:00',
          update_time: '2026-02-01 10:00:00',
        },
        { id: 42, name: 'Max Muster', org_id: null, update_time: '2026-01-15 09:00:00' },
      ],
      expect_names: [
        { external_id: 41, role: 'person', names: ['Maria Muster'], source: 'name' },
        {
          external_id: 41,
          role: 'organization',
          names: ['Muehlhof Digital GmbH'],
          source: 'org_id.name / org_name',
        },
      ],
    },
    customer: {
      docs: 'https://developers.pipedrive.com/docs/api/v1/Organizations#getOrganizations',
      records: [
        {
          id: 51,
          name: 'Muehlhof Digital GmbH',
          people_count: 3,
          owner_name: 'Fabian K',
          add_time: '2026-02-01 10:00:00',
          update_time: '2026-02-01 10:00:00',
        },
        { id: 52, name: 'Other AG', update_time: '2026-01-15 09:00:00' },
      ],
      expect_names: [
        { external_id: 51, role: 'organization', names: ['Muehlhof Digital GmbH'], source: 'name' },
      ],
    },
  },
}

/**
 * 2xx bodies that are not a record list. The Broker throws on non-2xx before normalization
 * (ToolBrokerService), so these are the shapes a proxy, a misconfigured base URL or a provider
 * soft-error produce on a "successful" response.
 */
export const ERROR_SHAPED_PROVIDER_BODIES: Record<string, unknown> = {
  dolibarr_error_object: { error: { code: 401, message: 'Unauthorized' } },
  pipedrive_unsuccessful: { success: false, error: 'unauthorized access', errorCode: 401 },
  oauth_error: { error: 'invalid_token', error_description: 'The access token expired' },
  html_gateway_page: '<html><body><h1>502 Bad Gateway</h1></body></html>',
}

/** Bodies that genuinely mean "no records". A fix for the error check must keep these plain. */
export const GENUINELY_EMPTY_PROVIDER_BODIES: Record<string, unknown> = {
  empty_array: [],
  pipedrive_empty: { success: true, data: null },
  wrapped_empty: { data: [] },
}

/**
 * Provider request parameters that could carry each semantic input, from the providers' public
 * documentation. A reference for the fix agent and the findings table, NOT a contract: the fix must
 * be verified against the connection's discovered operation (`schema_json.parameters`), which the
 * declared-parameter guard enforces at runtime anyway. An empty list means the documented endpoint
 * has no parameter for it; the honest fix is then a `not applied` note in the result (Rule 1).
 */
export const CONNECTOR_PROVIDER_PARAMETER_REFERENCE: Record<string, Record<string, string[]>> = {
  'moco.invoice.semantic': {
    query: ['term', 'company_id (via GET /companies?term=)'],
    date_range: ['date_from', 'date_to'],
    time_range: ['date_from', 'date_to'],
    entities: ['company_id (via GET /companies?term=)'],
    filters: ['status', 'company_id', 'project_id', 'identifier', 'tags'],
    sort: ['sort_by'],
    order_by: ['sort_by'],
    count: ['per_page'],
    direction: [],
    group_by: [],
  },
  'moco.invoice.latest_n': {
    query: ['term'],
    date_range: ['date_from', 'date_to'],
    time_range: ['date_from', 'date_to'],
    entities: ['company_id'],
    filters: ['status', 'company_id', 'project_id'],
    sort: ['sort_by'],
    order_by: ['sort_by'],
    count: ['per_page'],
  },
  'dolibarr.invoice.semantic': {
    query: ['sqlfilters'],
    date_range: ['sqlfilters (t.datef)'],
    time_range: ['sqlfilters (t.datef)'],
    entities: ['thirdparty_ids (via GET /thirdparties sqlfilters)'],
    filters: ['status', 'thirdparty_ids', 'sqlfilters'],
    sort: ['sortfield', 'sortorder'],
    order_by: ['sortfield', 'sortorder'],
    count: ['limit'],
    direction: [],
    group_by: [],
  },
  'dolibarr.customer.semantic': {
    query: ['sqlfilters'],
    date_range: ['sqlfilters (t.datec)'],
    time_range: ['sqlfilters (t.datec)'],
    entities: ['sqlfilters'],
    filters: ['mode', 'category', 'sqlfilters'],
    sort: ['sortfield', 'sortorder'],
    order_by: ['sortfield', 'sortorder'],
    count: ['limit'],
    direction: [],
    group_by: [],
  },
  'pipedrive.interaction.semantic': {
    query: [],
    date_range: ['start_date', 'end_date'],
    time_range: ['start_date', 'end_date'],
    entities: ['org_id', 'person_id', 'deal_id', 'lead_id'],
    filters: ['user_id', 'deal_id', 'person_id', 'org_id', 'lead_id'],
    sort: ['sort'],
    order_by: ['sort'],
    count: ['limit'],
    direction: [],
    group_by: [],
  },
  'pipedrive.contact.semantic': {
    query: ['term (GET /persons/search, /organizations/search — not discovered)'],
    date_range: [],
    time_range: [],
    entities: ['org_id (GET /organizations/{id}/persons — not discovered)'],
    filters: ['filter_id', 'first_char', 'user_id'],
    sort: ['sort'],
    order_by: ['sort'],
    count: ['limit'],
    direction: [],
    group_by: [],
  },
}
