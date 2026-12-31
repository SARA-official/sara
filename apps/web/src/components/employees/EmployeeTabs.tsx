/**
 * EmployeeTabs Component
 *
 * Tab navigation for employee detail page
 */

import type { ReactNode } from 'react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/design-system'

interface EmployeeTabsProps {
  activeTab: string
  setActiveTab: (tab: string) => void
  /** The panel of the active tab. */
  children: ReactNode
}

export function EmployeeTabs({ activeTab, setActiveTab, children }: EmployeeTabsProps) {
  const tabs = [
    { id: 'overview', label: 'Overview' },
    { id: 'runtime', label: 'Runtime' },
    { id: 'prompt-builder', label: 'Prompt Builder' },
    { id: 'policy', label: 'Policy' },
    { id: 'tools', label: 'Tools (Effective)' },
    { id: 'work-items', label: 'Work Items' },
    { id: 'activity', label: 'Activity' },
    { id: 'forum', label: 'Forum' },
  ]

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} size="sm">
      <TabsList aria-label="Tabs">
        {tabs.map((tab) => (
          <TabsTrigger key={tab.id} value={tab.id}>
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value={activeTab} className="pt-4">
        {children}
      </TabsContent>
    </Tabs>
  )
}
