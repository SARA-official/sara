'use client'

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useMemo, useState } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'

import { PRODUCT_HELP_ACTIONS } from '@sara/contracts/src/product-help-actions'
import { PRODUCT_HELP_CATALOGUE } from '@sara/contracts/src/generated/product-help-catalog'
import {
  getProductHelpArticle,
  getProductHelpArticleById,
  searchProductHelpArticles,
  type ProductHelpArticle,
  type ProductHelpCategory,
} from '@sara/contracts/src/product-help'
import { Button, DocumentLayout, EmptyState, Input, SaraIcon } from '@/design-system'

import { helpArticleHref, productHelpActionHref, resolveProductHelpLocale } from './help-routing'
import { HelpAskSara } from './HelpAskSara'
import styles from './HelpScreen.module.css'

interface HelpScreenProps {
  slug: string | null
}

const markdownComponents: Components = {
  h2: ({ children }) => <h2 className={styles.articleHeading}>{children}</h2>,
  h3: ({ children }) => <h3 className={styles.articleSubheading}>{children}</h3>,
  p: ({ children }) => <p className={styles.articleParagraph}>{children}</p>,
  ul: ({ children }) => <ul className={styles.articleList}>{children}</ul>,
  ol: ({ children }) => <ol className={styles.articleList}>{children}</ol>,
  li: ({ children }) => <li>{children}</li>,
  strong: ({ children }) => <strong className={styles.articleStrong}>{children}</strong>,
}

export function HelpScreen({ slug }: HelpScreenProps) {
  const locale = resolveProductHelpLocale(useLocale())
  const t = useTranslations('help')
  const article = slug ? getProductHelpArticle(PRODUCT_HELP_CATALOGUE, slug) : null

  return (
    <DocumentLayout scrollRegionLabel={t('scrollLabel')}>
      {slug ? (
        article ? (
          <HelpArticle article={article} locale={locale} />
        ) : null
      ) : (
        <HelpLanding locale={locale} />
      )}
    </DocumentLayout>
  )
}

function HelpLanding({ locale }: { locale: 'de' | 'en' }) {
  const t = useTranslations('help')
  const [query, setQuery] = useState('')
  const normalizedQuery = query.trim()
  const hits = useMemo(
    () =>
      searchProductHelpArticles(PRODUCT_HELP_CATALOGUE, {
        locale,
        query: normalizedQuery,
      }),
    [locale, normalizedQuery]
  )
  const articles = hits.map((hit) => hit.article)

  return (
    <main className={styles.landing}>
      <section className={styles.hero} aria-labelledby="help-title">
        <span className={styles.eyebrow}>{t('landing.eyebrow')}</span>
        <h1 id="help-title" className={styles.title}>
          {t('landing.title')}
        </h1>
        <p className={styles.intro}>{t('landing.description')}</p>
        <div className={styles.searchField}>
          <Input
            type="search"
            aria-label={t('search.label')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('search.placeholder')}
            autoComplete="off"
            leadingAdornment={<SaraIcon name="action.search" size="md" decorative />}
          />
        </div>
      </section>

      <HelpAskSara />

      <section className={styles.results} aria-labelledby="help-results-title">
        <div className={styles.resultsHeader}>
          <h2 id="help-results-title" className={styles.resultsTitle}>
            {normalizedQuery ? t('search.resultsTitle') : t('landing.allTopics')}
          </h2>
          <span className={styles.resultCount} role="status" aria-live="polite">
            {t('search.count', { count: articles.length })}
          </span>
        </div>

        {articles.length > 0 ? (
          <CategoryGroups articles={articles} locale={locale} />
        ) : (
          <EmptyState
            state="empty"
            icon="action.search"
            title={t('search.emptyTitle')}
            description={t('search.emptyDescription')}
            action={
              <Button variant="secondary" onClick={() => setQuery('')}>
                {t('search.clear')}
              </Button>
            }
          />
        )}
      </section>
    </main>
  )
}

function CategoryGroups({
  articles,
  locale,
}: {
  articles: readonly ProductHelpArticle[]
  locale: 'de' | 'en'
}) {
  const categories = PRODUCT_HELP_CATALOGUE.categories.flatMap((category) => {
    const categoryArticles = articles.filter((article) => article.categoryKey === category.key)
    return categoryArticles.length > 0 ? [{ category, articles: categoryArticles }] : []
  })

  return (
    <div className={styles.categoryList}>
      {categories.map(({ category, articles: categoryArticles }) => (
        <HelpCategory
          key={category.key}
          category={category}
          articles={categoryArticles}
          locale={locale}
        />
      ))}
    </div>
  )
}

function HelpCategory({
  category,
  articles,
  locale,
}: {
  category: ProductHelpCategory
  articles: readonly ProductHelpArticle[]
  locale: 'de' | 'en'
}) {
  return (
    <section className={styles.category} aria-labelledby={`help-category-${category.key}`}>
      <h3 id={`help-category-${category.key}`} className={styles.categoryTitle}>
        {category.label[locale]}
      </h3>
      <div className={styles.articleListSurface}>
        {articles.map((article) => (
          <Link
            key={article.id}
            className={styles.articleLink}
            href={helpArticleHref(article.slug)}
          >
            <span className={styles.articleRowCopy}>
              <span className={styles.articleRowTitle}>{article.content[locale].title}</span>
              <span className={styles.articleRowSummary}>{article.content[locale].summary}</span>
            </span>
            <SaraIcon name="navigation.forward" size="sm" decorative />
          </Link>
        ))}
      </div>
    </section>
  )
}

function HelpArticle({ article, locale }: { article: ProductHelpArticle; locale: 'de' | 'en' }) {
  const t = useTranslations('help')
  const localized = article.content[locale]
  const category = PRODUCT_HELP_CATALOGUE.categories.find(
    (candidate) => candidate.key === article.categoryKey
  )
  const related = article.related.flatMap((id) => {
    const entry = getProductHelpArticleById(PRODUCT_HELP_CATALOGUE, id)
    return entry ? [entry] : []
  })

  return (
    <main className={styles.articlePage}>
      <nav className={styles.breadcrumbs} aria-label={t('article.breadcrumbLabel')}>
        <Link href="/help">{t('article.helpHome')}</Link>
        <SaraIcon name="navigation.forward" size="xs" decorative />
        {category ? <span>{category.label[locale]}</span> : null}
      </nav>

      <article className={styles.article}>
        <header className={styles.articleHeader}>
          <span className={styles.eyebrow}>{category?.label[locale] ?? t('shell.title')}</span>
          <h1 className={styles.articleTitle}>{localized.title}</h1>
          <p className={styles.articleSummary}>{localized.summary}</p>
        </header>

        {article.actionKeys.length > 0 ? (
          <div className={styles.actions} aria-label={t('article.actionsLabel')}>
            {article.actionKeys.map((actionKey, index) => {
              const href = productHelpActionHref(actionKey)
              if (!href) return null
              return (
                <Button key={actionKey} asChild variant={index === 0 ? 'primary' : 'secondary'}>
                  <Link href={href}>{PRODUCT_HELP_ACTIONS[actionKey].label[locale]}</Link>
                </Button>
              )
            })}
          </div>
        ) : null}

        <div className={styles.markdown}>
          <ReactMarkdown skipHtml components={markdownComponents}>
            {localized.body}
          </ReactMarkdown>
        </div>
      </article>

      <HelpAskSara />

      {related.length > 0 ? (
        <aside className={styles.related} aria-labelledby="help-related-title">
          <h2 id="help-related-title" className={styles.relatedTitle}>
            {t('article.related')}
          </h2>
          <div className={styles.relatedLinks}>
            {related.map((entry) => (
              <Link key={entry.id} href={helpArticleHref(entry.slug)}>
                <span>{entry.content[locale].title}</span>
                <SaraIcon name="navigation.forward" size="sm" decorative />
              </Link>
            ))}
          </div>
        </aside>
      ) : null}
    </main>
  )
}
