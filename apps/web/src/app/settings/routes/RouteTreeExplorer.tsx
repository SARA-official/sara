'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Badge, Input } from '@/design-system'
import type { RouteNode } from '@/lib/routes/types'

import styles from './routes.module.css'

/** Keeps a node if it (or any descendant) matches the filter; drops the rest. */
function filterTree(node: RouteNode, query: string): RouteNode | null {
  if (!query) return node

  const selfMatches = node.path.toLowerCase().includes(query)
  const filteredChildren = node.children
    .map((child) => filterTree(child, query))
    .filter((child): child is RouteNode => child !== null)

  if (!selfMatches && filteredChildren.length === 0) return null

  return { ...node, children: filteredChildren }
}

function RouteTreeItem({
  node,
  depth,
  dynamicRouteTooltip,
  dynamicBadge,
}: {
  node: RouteNode
  depth: number
  dynamicRouteTooltip: string
  dynamicBadge: string
}) {
  return (
    <li>
      <div
        className={styles.node}
        style={{ paddingInlineStart: `calc(var(--sara-space-5) * ${Math.min(depth, 4)})` }}
      >
        {node.hasPage ? (
          node.clickable ? (
            <Link href={node.path} className={styles.path}>
              {node.path}
            </Link>
          ) : (
            <span className={styles.segment} title={dynamicRouteTooltip}>
              {node.path}
            </span>
          )
        ) : (
          <span className={styles.segment}>{node.segment}/</span>
        )}
        {node.dynamic && (
          <Badge size="xs" icon={false}>
            {dynamicBadge}
          </Badge>
        )}
      </div>
      {node.children.length > 0 && (
        <ul className={styles.tree}>
          {node.children.map((child) => (
            <RouteTreeItem
              key={child.path}
              node={child}
              depth={depth + 1}
              dynamicRouteTooltip={dynamicRouteTooltip}
              dynamicBadge={dynamicBadge}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

export function RouteTreeExplorer({ root }: { root: RouteNode }) {
  const [filter, setFilter] = useState('')
  const t = useTranslations('settings.routesPage')

  const filteredRoot = useMemo(() => filterTree(root, filter.trim().toLowerCase()), [root, filter])

  return (
    <>
      <div className={styles.filter}>
        <Input
          size="sm"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder={t('filterPlaceholder')}
          aria-label={t('filterLabel')}
        />
      </div>
      {filteredRoot ? (
        <ul className={styles.tree}>
          <RouteTreeItem
            node={filteredRoot}
            depth={0}
            dynamicRouteTooltip={t('dynamicRouteTooltip')}
            dynamicBadge={t('dynamicBadge')}
          />
        </ul>
      ) : (
        <p className={styles.segment} role="status">
          {t('noMatches', { filter })}
        </p>
      )}
    </>
  )
}
