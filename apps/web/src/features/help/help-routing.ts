import { CANONICAL_APPLICATION_ROUTES } from '@sara/contracts/src/application-route-registry'
import { PRODUCT_HELP_CATALOGUE } from '@sara/contracts/src/generated/product-help-catalog'
import {
  findProductHelpForRoute,
  type ProductHelpArticle,
  type ProductHelpLocale,
} from '@sara/contracts/src/product-help'
import {
  getProductHelpActionDefinition,
  type ProductHelpActionKey,
  type ProductHelpRouteId,
} from '@sara/contracts/src/product-help-actions'

export function resolveProductHelpLocale(locale: string): ProductHelpLocale {
  return locale === 'de' ? 'de' : 'en'
}

export function helpArticleHref(slug: string): string {
  return `/help/${slug
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/')}`
}

export function productHelpActionHref(actionKey: ProductHelpActionKey): string | null {
  const definition = getProductHelpActionDefinition(actionKey)
  const route = CANONICAL_APPLICATION_ROUTES.find(
    (candidate) => candidate.id === definition.routeId
  )
  if (!route) return null

  const segments = route.path.split('/').filter(Boolean)
  const firstParameter = segments.findIndex((segment) => segment.startsWith(':'))
  if (firstParameter !== -1 && !segments[firstParameter].endsWith('*')) return null
  const destination = firstParameter === -1 ? segments : segments.slice(0, firstParameter)
  return `/${destination.join('/')}`
}

export function findContextHelpArticle(pathname: string): ProductHelpArticle | null {
  if (pathname === '/help' || pathname.startsWith('/help/')) return null

  const candidates = CANONICAL_APPLICATION_ROUTES.filter((route) =>
    routePatternMatches(route.path, pathname)
  ).sort((left, right) => routeSpecificity(right.path) - routeSpecificity(left.path))

  for (const route of candidates) {
    const article = findProductHelpForRoute(PRODUCT_HELP_CATALOGUE, route.id as ProductHelpRouteId)
    if (article) return article
  }
  return null
}

function routePatternMatches(pattern: string, pathname: string): boolean {
  const patternSegments = pattern.split('/').filter(Boolean)
  const pathSegments = pathname.split('?')[0].split('#')[0].split('/').filter(Boolean)

  for (let index = 0; index < patternSegments.length; index += 1) {
    const expected = patternSegments[index]
    if (expected.startsWith(':') && expected.endsWith('*')) return true
    if (!pathSegments[index]) return false
    if (!expected.startsWith(':') && expected !== pathSegments[index]) return false
  }
  return patternSegments.length === pathSegments.length
}

function routeSpecificity(pattern: string): number {
  return pattern
    .split('/')
    .filter(Boolean)
    .reduce((score, segment) => score + (segment.startsWith(':') ? 1 : 10), 0)
}
