/**
 * EmployeeDetailPage Component
 *
 * Main container for employee detail page
 * Orchestrates header, tabs, and tab content
 */

'use client'

import { useEffect, useMemo, useState } from 'react'
import { EmployeeDetailHeader } from './EmployeeDetailHeader'
import { EmployeeTabs } from './EmployeeTabs'
import { OverviewTab } from './tabs/OverviewTab'
import { RuntimeTab } from './tabs/RuntimeTab'
import { PromptBuilderTab } from './tabs/PromptBuilderTab'
import { PolicyTab } from './tabs/PolicyTab'
import { ToolsTab } from './tabs/ToolsTab'
import { WorkItemsTab } from './tabs/WorkItemsTab'
import { ActivityTab } from './tabs/ActivityTab'
import { ForumTab } from './tabs/ForumTab'
import styles from './employees.module.css'

interface EmployeeDetailPageProps {
  agent: any
  initialTab?: string | null
}

const VALID_TABS = [
  'overview',
  'runtime',
  'prompt-builder',
  'policy',
  'tools',
  'work-items',
  'activity',
  'forum',
] as const

type EmployeeTabId = (typeof VALID_TABS)[number]

const isValidTab = (value: string | null | undefined): value is EmployeeTabId =>
  typeof value === 'string' && (VALID_TABS as readonly string[]).includes(value)

export function EmployeeDetailPage({ agent, initialTab = null }: EmployeeDetailPageProps) {
  const [activeTab, setActiveTab] = useState<EmployeeTabId>(
    isValidTab(initialTab) ? initialTab : 'overview'
  )
  const tabStorageKey = useMemo(() => `sara_employee_active_tab:${agent.id}`, [agent.id])

  useEffect(() => {
    const queryTab = isValidTab(initialTab) ? initialTab : null
    if (queryTab) {
      setActiveTab(queryTab)
      return
    }
    const savedTab = localStorage.getItem(tabStorageKey)
    if (isValidTab(savedTab)) {
      setActiveTab(savedTab)
    } else {
      setActiveTab('overview')
    }
  }, [initialTab, tabStorageKey])

  useEffect(() => {
    localStorage.setItem(tabStorageKey, activeTab)
  }, [activeTab, tabStorageKey])

  return (
    <div className={styles.page}>
      <EmployeeDetailHeader agent={agent} />
      <EmployeeTabs
        activeTab={activeTab}
        setActiveTab={(tab) => setActiveTab(isValidTab(tab) ? tab : 'overview')}
      >
        {activeTab === 'overview' && <OverviewTab agent={agent} />}
        {activeTab === 'runtime' && <RuntimeTab agent={agent} />}
        {activeTab === 'prompt-builder' && <PromptBuilderTab agent={agent} />}
        {activeTab === 'policy' && <PolicyTab agent={agent} />}
        {activeTab === 'tools' && <ToolsTab agent={agent} />}
        {activeTab === 'work-items' && <WorkItemsTab agentId={agent.id} />}
        {activeTab === 'activity' && <ActivityTab />}
        {activeTab === 'forum' && <ForumTab />}
      </EmployeeTabs>
    </div>
  )
}

export default EmployeeDetailPage
