import type { ProductHelpActionKey, ProductHelpRouteId } from './product-help-actions'

export const PRODUCT_HELP_LOCALES = ['de', 'en'] as const

export type ProductHelpLocale = (typeof PRODUCT_HELP_LOCALES)[number]

export type ProductHelpLocalized<T> = Readonly<Record<ProductHelpLocale, T>>

export interface ProductHelpSection {
  id: string
  body: string
}

export interface ProductHelpLocalizedArticle {
  title: string
  summary: string
  keywords: readonly string[]
  sections: readonly ProductHelpSection[]
  body: string
}

export interface ProductHelpCategory {
  key: string
  order: number
  label: ProductHelpLocalized<string>
}

export interface ProductHelpArticle {
  schema: 'sara.product-help-article.v1'
  status: 'published'
  scope: 'global'
  id: string
  slug: string
  recordRef: `product_help:${string}`
  sourcePath: `docs/help/${string}.md`
  syncRevision: number
  categoryKey: string
  order: number
  routeIds: readonly ProductHelpRouteId[]
  contextRouteIds: readonly ProductHelpRouteId[]
  actionKeys: readonly ProductHelpActionKey[]
  related: readonly string[]
  content: ProductHelpLocalized<ProductHelpLocalizedArticle>
}

export interface ProductHelpCatalogue {
  schema: 'sara.product-help-catalog.v1'
  source: 'docs/help'
  syncRevision: number
  locales: readonly ProductHelpLocale[]
  categories: readonly ProductHelpCategory[]
  articles: readonly ProductHelpArticle[]
}

export interface ProductHelpSearchHit {
  article: ProductHelpArticle
  score: number
}

export function normalizeProductHelpSearchText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLocaleLowerCase('en')
    .replace(/ß/gu, 'ss')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ')
}

export function getProductHelpArticle(
  catalogue: ProductHelpCatalogue,
  slug: string
): ProductHelpArticle | null {
  return catalogue.articles.find((article) => article.slug === slug) ?? null
}

export function getProductHelpArticleById(
  catalogue: ProductHelpCatalogue,
  id: string
): ProductHelpArticle | null {
  return catalogue.articles.find((article) => article.id === id) ?? null
}

export function getProductHelpArticleByRef(
  catalogue: ProductHelpCatalogue,
  recordRef: string
): ProductHelpArticle | null {
  if (!recordRef.startsWith('product_help:')) return null
  return getProductHelpArticleById(catalogue, recordRef.slice('product_help:'.length))
}

export function findProductHelpForRoute(
  catalogue: ProductHelpCatalogue,
  routeId: ProductHelpRouteId
): ProductHelpArticle | null {
  return catalogue.articles.find((article) => article.contextRouteIds.includes(routeId)) ?? null
}

export function searchProductHelpArticles(
  catalogue: ProductHelpCatalogue,
  input: { locale: ProductHelpLocale; query: string; limit?: number }
): ProductHelpSearchHit[] {
  const normalizedQuery = normalizeProductHelpSearchText(input.query)
  const tokens = [...new Set(normalizedQuery.split(' ').filter(Boolean))]
  const limit = Math.max(1, Math.min(input.limit ?? catalogue.articles.length, 100))

  const hits = catalogue.articles.flatMap((article): ProductHelpSearchHit[] => {
    const localized = article.content[input.locale]
    if (tokens.length === 0) return [{ article, score: 0 }]

    const fields = {
      title: normalizeProductHelpSearchText(localized.title),
      summary: normalizeProductHelpSearchText(localized.summary),
      keywords: normalizeProductHelpSearchText(localized.keywords.join(' ')),
      body: normalizeProductHelpSearchText(localized.body),
    }
    if (!tokens.every((token) => Object.values(fields).some((field) => field.includes(token)))) {
      return []
    }

    let score = fields.title.includes(normalizedQuery) ? 40 : 0
    score += fields.summary.includes(normalizedQuery) ? 20 : 0
    score += fields.keywords.includes(normalizedQuery) ? 24 : 0
    for (const token of tokens) {
      if (fields.title.includes(token)) score += 12
      if (fields.keywords.includes(token)) score += 8
      if (fields.summary.includes(token)) score += 5
      if (fields.body.includes(token)) score += 1
    }
    return [{ article, score }]
  })

  return hits
    .sort(
      (left, right) =>
        right.score - left.score ||
        categoryOrder(catalogue, left.article.categoryKey) -
          categoryOrder(catalogue, right.article.categoryKey) ||
        left.article.order - right.article.order ||
        compareCodePoints(left.article.slug, right.article.slug)
    )
    .slice(0, limit)
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function categoryOrder(catalogue: ProductHelpCatalogue, categoryKey: string): number {
  return catalogue.categories.find((category) => category.key === categoryKey)?.order ?? 0
}
