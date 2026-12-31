'use client'

import { WorkspaceSearch } from '@/components/search/WorkspaceSearch'
import { KnowledgeBackfillPanel } from '@/components/knowledge/KnowledgeBackfillPanel'

import styles from './search.module.css'

export default function SearchPage() {
  return (
    <div className={styles.page}>
      <WorkspaceSearch heading />
      <KnowledgeBackfillPanel />
    </div>
  )
}
