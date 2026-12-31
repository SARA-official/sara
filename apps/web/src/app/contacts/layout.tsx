'use client'

import type {} from 'react/canary'
import { Activity, lazy, Suspense, useState, type ReactNode } from 'react'
import { useParams, usePathname, useSearchParams } from 'next/navigation'
import { AuthGuard } from '@/components/auth/AuthGuard'

const ContactsScreen = lazy(() =>
  import('@/features/contacts/screens/ContactsScreen').then(({ ContactsScreen }) => ({
    default: ContactsScreen,
  }))
)

function ContactsRoutes({ children }: { children: ReactNode }) {
  const isList = usePathname() === '/contacts'
  const { id } = useParams<{ id?: string }>()
  const search = useSearchParams().toString()
  const [lastListSearch, setLastListSearch] = useState<string | null>(null)
  const listSearch = isList ? search : id ? lastListSearch : null
  if (listSearch !== lastListSearch) setLastListSearch(listSearch)

  return (
    <>
      {listSearch !== null && (
        // Activity disconnects effects while viewing a contact and reconnects the list query on
        // return, so its existing mount revalidation follows the cached rows.
        <Activity mode={isList ? 'visible' : 'hidden'}>
          <AuthGuard>
            <div className="flex h-full flex-col">
              <ContactsScreen search={listSearch} />
            </div>
          </AuthGuard>
        </Activity>
      )}
      {!isList && children}
    </>
  )
}

export default function ContactsLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={null}>
      <ContactsRoutes>{children}</ContactsRoutes>
    </Suspense>
  )
}
