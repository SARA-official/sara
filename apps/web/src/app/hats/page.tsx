'use client'

import { useState } from 'react'
import { Button, PageHeader } from '@/design-system'
import { HatManagerPage } from '@/components/hats/HatManagerPage'
import { AddHatDialog } from '@/components/hats/AddHatDialog'
import { MailboxSuggestionWizard } from '@/components/hats/MailboxSuggestionWizard'
import styles from '@/components/hats/hats.module.css'

export default function HatsPage() {
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false)

  return (
    <div className={styles.page}>
      <PageHeader
        title="Your Hats"
        description="Hats link your work, decisions, and tasks to the mandates you hold across businesses and engagements."
        actions={
          <Button size="sm" leadingIcon="action.create" onClick={() => setIsAddDialogOpen(true)}>
            Add Hat
          </Button>
        }
      />
      <MailboxSuggestionWizard />
      <HatManagerPage />
      <AddHatDialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen} />
    </div>
  )
}
