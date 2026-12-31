import { normalizeBrowserLocale } from '@sara/contracts'
import type { FastifyRequest } from 'fastify'
import { getDatabase } from '../../config/database'
import { companyService, type CompanyActivity, type CompanyListFilters } from '../CompanyService'
import { taskReadModelService } from '../TaskReadModelService'
import { ContactListReadService } from '../contacts/read/list/ContactListReadService'

export const companyListSortFields = [
  'name',
  'industry',
  'size',
  'created_at',
  'updated_at',
  'project_count',
  'contact_count',
  'open_task_count',
  'last_email_at',
] as const

export const companyListGroups = ['alphabetical', 'industry', 'none'] as const
export const companyListMailDirections = ['inbound', 'outbound'] as const
export const companyListSortDirections = ['asc', 'desc'] as const

interface CompanyListSelection {
  tenantId: string
  userId: string
  page: number
  pageSize: number
  assignee?: { kind: 'user' | 'agent'; id: string }
  labelIds: string[]
  favouritesOnly: boolean
  favouritesFirst: boolean
  activity: CompanyActivity
  filters: CompanyListFilters
  sort?: (typeof companyListSortFields)[number]
  order?: (typeof companyListSortDirections)[number]
  group?: (typeof companyListGroups)[number]
  openWorkOnly?: boolean
  mailDirection?: (typeof companyListMailDirections)[number]
}

const companySizeRanges = ['1-10', '11-50', '51-200', '201-500', '501-1000', '1000+']

function sizeRank(size: string | null) {
  return size ? companySizeRanges.indexOf(size) + 1 : -1
}

function companyCounts(rows: ReadonlyArray<{ company_id: string; total_count: string }>) {
  return new Map(rows.map((row) => [row.company_id, Number(row.total_count)]))
}

export async function readCompanyListPage(request: FastifyRequest, selection: CompanyListSelection) {
  const {
    tenantId, userId, page, pageSize, assignee, labelIds, favouritesOnly, favouritesFirst,
    activity, filters, sort, order, group, openWorkOnly, mailDirection,
  } = selection

  if (!sort && !order && !group && !openWorkOnly && !mailDirection) {
    const pageResult = await companyService.listPage(
      tenantId, page, pageSize, userId, assignee, labelIds, favouritesOnly, favouritesFirst, activity,
      filters
    )
    return { ...pageResult, mailCoverage: undefined }
  }

  const candidates = await companyService.getListCandidates(
    tenantId, userId, assignee, labelIds, favouritesOnly, activity, filters
  )
  const companyIds = candidates.map(({ id }) => id)
  const [projectRows, contactRows, taskRows, mail] = await Promise.all([
    sort === 'project_count' ? companyService.getListProjectProjection(companyIds, tenantId) : [],
    sort === 'contact_count' ? companyService.getListContactProjection(companyIds, tenantId) : [],
    sort === 'open_task_count' || openWorkOnly
      ? taskReadModelService.getCompanyOpenTaskProjection(companyIds, tenantId) : [],
    sort === 'last_email_at' || mailDirection
      ? new ContactListReadService(getDatabase()).readCompanyMailProjection(request, companyIds)
      : undefined,
  ])
  const projects = companyCounts(projectRows)
  const contacts = companyCounts(contactRows)
  const tasks = companyCounts(taskRows)
  const mailItems = new Map(mail?.items.map((item) => [item.company_id, item]))
  const matches = candidates.filter(({ id }) =>
    (!openWorkOnly || (tasks.get(id) ?? 0) > 0) &&
    (!mailDirection ||
      (mail?.quality === 'complete' && mailItems.get(id)?.last_email_direction === mailDirection))
  )
  const direction = order === 'desc' ? -1 : 1
  const { compare } = new Intl.Collator(
    normalizeBrowserLocale(request.headers['accept-language']) ?? undefined
  )
  matches.sort((a, b) => {
    if (group === 'industry') {
      const byIndustry = compare(a.industry ?? '', b.industry ?? '')
      if (byIndustry) return byIndustry
    }
    if (favouritesFirst && a.is_favourite !== b.is_favourite) {
      return Number(b.is_favourite) - Number(a.is_favourite)
    }
    switch (sort) {
      case 'industry':
        return direction * compare(a.industry ?? '', b.industry ?? '')
      case 'size':
        return direction * (sizeRank(a.size) - sizeRank(b.size))
      case 'created_at':
      case 'updated_at':
        return direction * ((a[sort]?.getTime() ?? 0) - (b[sort]?.getTime() ?? 0))
      case 'project_count':
        return direction * ((projects.get(a.id) ?? 0) - (projects.get(b.id) ?? 0))
      case 'contact_count':
        return direction * ((contacts.get(a.id) ?? 0) - (contacts.get(b.id) ?? 0))
      case 'open_task_count':
        return direction * ((tasks.get(a.id) ?? 0) - (tasks.get(b.id) ?? 0))
      case 'last_email_at': {
        const first = mailItems.get(a.id)
        const second = mailItems.get(b.id)
        if (!first && !second) return compare(a.name, b.name)
        if (!first) return 1
        if (!second) return -1
        return direction * (Date.parse(first.last_email_at) - Date.parse(second.last_email_at))
      }
      default:
        return direction * compare(a.name, b.name)
    }
  })

  const offset = (page - 1) * pageSize
  const pageIds = matches.slice(offset, offset + pageSize).map(({ id }) => id)
  return {
    items: await companyService.getListItems(tenantId, userId, activity, pageIds),
    total: matches.length,
    mailCoverage: mail
      ? { quality: mail.quality, since: mail.coverage.since, reason_code: mail.coverage.reason_code }
      : undefined,
  }
}

export async function readCompanyListFacets(
  request: FastifyRequest,
  tenantId: string,
  userId: string
) {
  const companies = await companyService.getListCandidates(tenantId, userId)
  const ids = companies.map(({ id }) => id)
  const [projects, taskRows, mail] = await Promise.all([
    companyService.getActiveListProjectFacets(tenantId),
    taskReadModelService.getCompanyOpenTaskProjection(ids, tenantId),
    new ContactListReadService(getDatabase()).readCompanyMailProjection(request, ids),
  ])
  const industryCounts = new Map<string | null, number>()
  const sizeCounts = new Map<string, number>()
  const tasks = companyCounts(taskRows)
  const mailItems = new Map(mail.items.map((item) => [item.company_id, item]))
  let favourites = 0
  let openWork = 0
  let inbound = 0
  let outbound = 0
  let incomplete = 0
  let hasScopedNoEmail = false

  const completeMail = mail.quality === 'complete'
  const { compare } = new Intl.Collator(
    normalizeBrowserLocale(request.headers['accept-language']) ?? undefined
  )
  for (const company of companies) {
    const industry = company.industry || null
    industryCounts.set(industry, (industryCounts.get(industry) ?? 0) + 1)
    if (company.size) sizeCounts.set(company.size, (sizeCounts.get(company.size) ?? 0) + 1)
    if (company.is_favourite) favourites++
    if ((tasks.get(company.id) ?? 0) > 0) openWork++

    const item = mailItems.get(company.id)
    if (!completeMail || (item && item.last_email_direction === null)) incomplete++
    if (completeMail && item?.last_email_direction === 'inbound') inbound++
    if (completeMail && item?.last_email_direction === 'outbound') outbound++
    if (completeMail && mail.coverage.since && !item) hasScopedNoEmail = true
  }

  return {
    facets: {
      active_company_count: companies.length,
      industries: [...industryCounts]
        .map(([industry, count]) => ({ industry, count }))
        .sort((a, b) => compare(a.industry ?? '', b.industry ?? '')),
      sizes: [...sizeCounts].map(([size, count]) => ({ size, count })),
      projects: projects
        .map(({ name, company_count }) => ({ name, company_count: Number(company_count) }))
        .sort((a, b) => compare(a.name, b.name)),
      views: {
        open_work_count: openWork,
        unknown_open_work_count: 0,
        favourite_count: favourites,
        favourites_known: true,
      },
      mail: {
        quality: mail.quality,
        coverage_reason: mail.coverage.reason_code,
        last_inbound_count: inbound,
        last_outbound_count: outbound,
        incomplete_count: incomplete,
        common_coverage_since: completeMail && companies.length ? mail.coverage.since : null,
        has_scoped_no_email: hasScopedNoEmail,
      },
    },
  }
}
