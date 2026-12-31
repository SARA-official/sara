import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { AuthContext } from '@/lib/supabase/auth-context'
import { IntegrationSettings } from './IntegrationSettings'
import settings from '../../../messages/en/settings.json'
vi.mock('@/lib/api/sync-health', () => ({ getSyncHealth: async () => ({ accounts: [] }) }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer fixture' })) }))
vi.mock('@/design-system/primitives/Toast/toast-store', async (original) => ({
  ...(await original<typeof import('@/design-system/primitives/Toast/toast-store')>()),
  useToast: () => ({ toast: vi.fn() }),
}))
vi.mock('@/lib/api/integrations', () => ({
  buildSyncRequestFromProfile: vi.fn(), getIntegrationSyncProfile: vi.fn(), initiateOAuthReconnect: vi.fn(),
  saveOAuthClientConfig: vi.fn(), removeOAuthClientConfig: vi.fn(), syncIntegration: vi.fn(), getOAuthClientConfig: vi.fn(),
}))
const account={id:'fixture-account',label:'Fixture',email:'fixture@example.test',status:'active',mail_folders:[],folder_count:0}
function ui(userId:string|null){return <AuthContext.Provider value={{user:userId?{id:userId}:null,session:null,loading:false} as any}>
  <NextIntlClientProvider locale="en" timeZone="Europe/Vienna" messages={{settings}}>
    <IntegrationSettings mode="account" />
  </NextIntlClientProvider>
</AuthContext.Provider>}
async function panel(){await waitFor(()=>expect(document.querySelector('#integration-account-fixture-account')).not.toBeNull());return document.querySelector('#integration-account-fixture-account') as HTMLDetailsElement}
beforeEach(()=>{
 localStorage.clear()
 vi.stubGlobal('fetch',vi.fn(async(input:any)=>({ok:true,json:async()=>String(input).endsWith('/api/me')
  ? {current_tenant:{id:'fixture-tenant'}}
  : {integrations:{imap:{provider:'imap',status_access:'available',connected:true,accounts:[account]}}}})))
})
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.clearAllMocks();localStorage.clear()})
describe('IntegrationSettings remembers native account disclosure state',()=>{
 it('restores both an opened and a closed account after unmount/remount',async()=>{
  let view=render(ui('alice')),details=await panel()
  fireEvent.click(details.querySelector('summary')!)
  await waitFor(()=>expect(details.open).toBe(true))
  await waitFor(()=>expect(JSON.parse(localStorage.getItem('sara.integration-details:alice')||'{}')[account.id]).toBe(true))
  view.unmount();view=render(ui('alice'));details=await panel()
  await waitFor(()=>expect(details.open).toBe(true))
  fireEvent.click(details.querySelector('summary')!)
  await waitFor(()=>expect(details.open).toBe(false))
  view.unmount();render(ui('alice'));details=await panel()
  expect(details.open).toBe(false)
 })
 it('never borrows another signed-in user’s expansion preference',async()=>{
  const view=render(ui('alice'));let details=await panel()
  fireEvent.click(details.querySelector('summary')!)
  await waitFor(()=>expect(JSON.parse(localStorage.getItem('sara.integration-details:alice')||'{}')[account.id]).toBe(true))
  view.rerender(ui('bob'));details=await panel()
  await waitFor(()=>expect(details.open).toBe(false))
  expect(JSON.parse(localStorage.getItem('sara.integration-details:alice')!)[account.id]).toBe(true)
  view.rerender(ui('alice'));details=await panel()
  await waitFor(()=>expect(details.open).toBe(true))
 })
})
