import {
  PRODUCT_HELP_CATALOGUE,
  findProductHelpForRoute,
  getProductHelpArticleById,
  getProductHelpArticleByRef,
  isProductHelpRouteId,
  searchProductHelpArticles,
  type ProductHelpArticle,
  type ProductHelpLocale,
} from '@sara/contracts'

import {
  buildReadAdapterResult,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterResult,
  ReadAdapterRequestError,
  type WorkspaceReadInputBase,
} from './ReadAdapter'

export const PRODUCT_HELP_READ_DOMAIN = 'product_help'

export type ProductHelpReadMode = 'search' | 'detail' | 'for_route'

export interface ProductHelpWorkspaceReadInput extends WorkspaceReadInputBase {
  domain: typeof PRODUCT_HELP_READ_DOMAIN
  readMode: ProductHelpReadMode
  locale: ProductHelpLocale
  query?: string
  recordRef?: string
  routeId?: string
}

function authority(): ReadAdapterAuthority {
  return {
    entity: PRODUCT_HELP_READ_DOMAIN,
    source_of_truth: 'generated-product-help-catalogue',
    tenant_scoped: true,
    content_scope: 'platform',
    read_path: 'static_catalogue',
  }
}

function invalid(message: string): never {
  throw new ReadAdapterRequestError('invalid_request', message)
}

function stableArticleRef(article: ProductHelpArticle, locale: ProductHelpLocale): string {
  return `${article.recordRef}@${article.syncRevision}:${locale}`
}

function relatedArticleRef(id: string, locale: ProductHelpLocale): string {
  const article = getProductHelpArticleById(PRODUCT_HELP_CATALOGUE, id)
  if (!article) {
    throw new Error(`Product Help catalogue contains an unresolved related article id: ${id}`)
  }
  return stableArticleRef(article, locale)
}

function resolveStableArticleRef(
  recordRef: string,
  locale: ProductHelpLocale
): ProductHelpArticle | null {
  const match = /^product_help:([^@:\s]+)@([1-9]\d*):(de|en)$/.exec(recordRef)
  if (!match) {
    invalid(
      'workspace_read product_help record_ref must have the exact form product_help:<id>@<sync_revision>:<de|en> returned by this read.'
    )
  }
  const id = match[1]!
  const revisionText = match[2]!
  const refLocale = match[3]!
  if (refLocale !== locale) {
    invalid(
      `workspace_read product_help record_ref is localized for ${refLocale}; request locale=${refLocale} or use a ref returned for locale=${locale}.`
    )
  }

  const article = getProductHelpArticleByRef(PRODUCT_HELP_CATALOGUE, `product_help:${id}`)
  if (!article) return null

  const revision = Number(revisionText)
  if (article.syncRevision !== revision) {
    invalid(
      `workspace_read product_help record_ref names sync_revision ${revision}, but the published article is sync_revision ${article.syncRevision}. Search again to obtain a current ref.`
    )
  }
  return article
}

function localizedRecord(
  article: ProductHelpArticle,
  locale: ProductHelpLocale
): Record<string, unknown> {
  const content = article.content[locale]
  const category = PRODUCT_HELP_CATALOGUE.categories.find(
    (candidate) => candidate.key === article.categoryKey
  )

  return {
    ref: stableArticleRef(article, locale),
    id: article.id,
    slug: article.slug,
    locale,
    title: content.title,
    summary: content.summary,
    keywords: [...content.keywords],
    sections: content.sections.map((section) => ({ id: section.id, body: section.body })),
    category: {
      key: article.categoryKey,
      label: category?.label[locale] ?? article.categoryKey,
    },
    route_ids: [...article.routeIds],
    context_route_ids: [...article.contextRouteIds],
    action_keys: [...article.actionKeys],
    related_refs: article.related.map((id) => relatedArticleRef(id, locale)),
    provenance: {
      scope: article.scope,
      catalogue_sync_revision: PRODUCT_HELP_CATALOGUE.syncRevision,
      article_sync_revision: article.syncRevision,
    },
  }
}

/** Static, deterministic access to the reviewed global Product Help catalogue. */
export class ProductHelpReadAdapter implements ReadAdapter<
  ProductHelpWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = PRODUCT_HELP_READ_DOMAIN

  async read(
    input: ProductHelpWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    switch (input.readMode) {
      case 'search':
        return this.search(input)
      case 'detail':
        return this.detail(input)
      case 'for_route':
        return this.forRoute(input)
      default:
        return invalid(
          "workspace_read product_help read_mode must be 'search', 'detail', or 'for_route'."
        )
    }
  }

  private async search(
    input: ProductHelpWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    if (!input.query?.trim()) {
      invalid('workspace_read product_help read_mode=search requires query.')
    }
    if (input.recordRef || input.routeId) {
      invalid(
        'workspace_read product_help read_mode=search takes query only; record_ref and route_id are not applied.'
      )
    }

    const allHits = searchProductHelpArticles(PRODUCT_HELP_CATALOGUE, {
      locale: input.locale,
      query: input.query,
      limit: PRODUCT_HELP_CATALOGUE.articles.length,
    })
    const selected = allHits.slice(0, input.count)
    const records = selected.map(({ article, score }) => ({
      ...localizedRecord(article, input.locale),
      search_score: score,
    }))
    const hasMore = allHits.length > selected.length

    return buildReadAdapterResult({
      records,
      sourceRefs: selected.map(({ article }) => stableArticleRef(article, input.locale)),
      examinedCount: allHits.length,
      hasMore,
      predicateExhausted: true,
      negativeClaimsAllowed: true,
      limitations: hasMore
        ? [
            `${allHits.length - selected.length} additional matching Help articles were omitted by count; narrow the query or raise count to return them.`,
          ]
        : [],
      authority: authority(),
      queryShape: 'product_help.search',
      answerContract: input.answerContract,
    })
  }

  private async detail(
    input: ProductHelpWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    if (!input.recordRef) {
      invalid(
        'workspace_read product_help read_mode=detail requires record_ref (product_help:<id>@<sync_revision>:<de|en>).'
      )
    }
    if (input.query || input.routeId) {
      invalid(
        'workspace_read product_help read_mode=detail is addressed by record_ref alone; query and route_id are not applied.'
      )
    }

    const article = resolveStableArticleRef(input.recordRef, input.locale)
    if (!article) {
      throw new ReadAdapterRequestError(
        'not_found',
        'No published Product Help article exists for that record_ref.'
      )
    }

    return buildReadAdapterResult({
      records: [localizedRecord(article, input.locale)],
      sourceRefs: [stableArticleRef(article, input.locale)],
      examinedCount: 1,
      hasMore: false,
      predicateExhausted: true,
      negativeClaimsAllowed: true,
      authority: authority(),
      queryShape: 'product_help.detail',
      answerContract: input.answerContract,
    })
  }

  private async forRoute(
    input: ProductHelpWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    if (!input.routeId) {
      invalid('workspace_read product_help read_mode=for_route requires route_id.')
    }
    if (input.query || input.recordRef) {
      invalid(
        'workspace_read product_help read_mode=for_route is addressed by route_id alone; query and record_ref are not applied.'
      )
    }
    if (!isProductHelpRouteId(input.routeId)) {
      invalid('workspace_read product_help route_id must be a canonical application route id.')
    }

    const article = findProductHelpForRoute(PRODUCT_HELP_CATALOGUE, input.routeId)
    const records = article ? [localizedRecord(article, input.locale)] : []

    return buildReadAdapterResult({
      records,
      sourceRefs: article ? [stableArticleRef(article, input.locale)] : [],
      examinedCount: records.length,
      hasMore: false,
      predicateExhausted: true,
      negativeClaimsAllowed: true,
      authority: authority(),
      queryShape: 'product_help.for_route',
      answerContract: input.answerContract,
    })
  }
}
