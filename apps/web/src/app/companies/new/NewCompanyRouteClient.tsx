'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { AddCompanyDialog } from '@/components/companies/AddCompanyDialog'

export function NewCompanyRouteClient() {
  const router = useRouter()
  const [open, setOpen] = useState(true)

  return (
    <AddCompanyDialog
      open={open}
      onOpenChange={(open) => {
        setOpen(open)
        if (!open) {
          router.replace('/companies')
        }
      }}
    />
  )
}
