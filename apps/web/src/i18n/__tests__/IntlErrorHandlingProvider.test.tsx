import { act, render, screen, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hydrateRoot } from 'react-dom/client'
import { renderToPipeableStream } from 'react-dom/server.node'
import { Writable } from 'node:stream'
import { startTransition, useEffect, useState } from 'react'
import { useTranslations, useMessages } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadMessages } from '../load-messages'
import {
  mergeMessages,
  pickMessagePaths,
  SHELL_MESSAGE_PATHS,
  prepareClientCatalog,
} from '../client-catalog'
const navigation = vi.hoisted(() => ({ pathname: '/' }))
vi.mock('next/navigation', () => ({ usePathname: () => navigation.pathname }))
import { IntlErrorHandlingProvider, RouteIntlProvider } from '../IntlErrorHandlingProvider'

function MissingMessage() {
  return <span>{useTranslations('example')('missing')}</span>
}

describe('IntlErrorHandlingProvider', () => {
  it.each(['/', '/decide', '/today', '/contacts'])('loads destination copy when a retained %s template navigates to other modules', async initialPath => {
    navigation.pathname = initialPath
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const [de, en] = await Promise.all([loadMessages('de'), loadMessages('en')])
    const shell = prepareClientCatalog(
      pickMessagePaths(de, SHELL_MESSAGE_PATHS),
      pickMessagePaths(en, SHELL_MESSAGE_PATHS)
    )
    function Subject() {
      const messages = useMessages()
      return (
        <>
          <output data-testid="namespaces">{Object.keys(messages).sort().join(',')}</output>
          <output data-testid="copy">{JSON.stringify(messages)}</output>
          <span>{useTranslations('chat')('actions.newConversation')}</span>
          <span>{useTranslations('navigation')('home')}</span>
        </>
      )
    }
    function Today() {
      return <span>{useTranslations('start')('title')}</span>
    }
    const renderRoute = () => (
      <IntlErrorHandlingProvider
        locale="de"
        messages={mergeMessages(shell.messages, { navigation: { home: 'Heute' } })}
        fallbackMessages={shell.fallbackMessages}
        timeZone="Europe/Vienna"
        formats={{}}
      >
        <RouteIntlProvider
          locale="de"
          catalogPathname={initialPath}
          messages={{ start: { title: 'Heute-Test' } }}
          timeZone="Europe/Vienna"
          formats={{}}
        >
          {navigation.pathname === initialPath ? <Today /> : <Subject />}
        </RouteIntlProvider>
      </IntlErrorHandlingProvider>
    )
    const view = render(renderRoute())
    expect(screen.getByText('Heute-Test')).toBeInTheDocument()
    navigation.pathname = '/chat'
    view.rerender(renderRoute())
    expect(await screen.findByText('Neue Unterhaltung', {}, { timeout: 15000 })).toBeInTheDocument()
    expect(screen.getByText('Heute')).toBeInTheDocument()
    for (const namespace of Object.keys(shell.messages)) {
      expect(screen.getByTestId('namespaces').textContent).toContain(namespace)
    }
    expect(screen.getByTestId('namespaces').textContent).not.toContain('calendar')
    navigation.pathname = '/companies/company-id'
    view.rerender(renderRoute())
    await waitFor(() => expect(JSON.parse(screen.getByTestId('copy').textContent!).crm).toMatchObject(de.crm), { timeout: 15000 })
    navigation.pathname = '/settings/appearance'
    view.rerender(renderRoute())
    await waitFor(() => {
      const copy = JSON.parse(screen.getByTestId('copy').textContent!)
      expect(copy.settings.appearance).toMatchObject((de.settings as Record<string, unknown>).appearance)
      expect(copy.crm).toEqual(shell.messages.crm)
    }, { timeout: 15000 })
    navigation.pathname = '/future-feature'
    view.rerender(renderRoute())
    await waitFor(() => {
      for (const namespace of Object.keys(de)) {
        expect(screen.getByTestId('namespaces').textContent).toContain(namespace)
      }
    }, { timeout: 15000 })
    navigation.pathname = initialPath
    view.rerender(renderRoute())
    expect(screen.getByText('Heute-Test')).toBeInTheDocument()
    expect(errors.mock.calls.some((call) => String(call[0]).includes('[i18n]'))).toBe(false)
  }, 30000)

  it('keeps the old page, rail and header through router.replace and back/forward', async () => {
    // The mocked router changes the path the way Next does; the check below holds Next to that.
    const next = join(dirname(fileURLToPath(import.meta.url)), '../../../node_modules/next')
    const source = (file: string) => readFileSync(join(next, 'dist/client/components', file), 'utf8')
    expect(source('app-router-instance.js')).toMatch(/replace: \(href, options\)=>\{\s*\(0, _react\.startTransition\)/)
    expect(source('app-router.js')).toMatch(/startTransition\)\(\(\)=>\{\s*\(0, _approuterinstance\.dispatchTraverseAction\)/)

    const en = await loadMessages('en')
    const title = (en.crm as { companiesIndex: { title: string } }).companiesIndex.title
    const appearance = (en.settings as { appearance: Record<string, unknown> }).appearance
    function Record() {
      return <span>record: {useTranslations('crm.companiesIndex')('title')}</span>
    }
    function Appearance() {
      return <span data-testid="appearance">{Object.keys((useMessages().settings as { appearance?: object }).appearance ?? {}).length}</span>
    }
    let replace: (path: string) => void = () => undefined
    function Router() {
      const [path, setPath] = useState('/companies')
      useEffect(() => {
        const show = (to: string) => startTransition(() => { navigation.pathname = to; setPath(to) })
        replace = show
        const onPopState = (event: PopStateEvent) => show((event.state as { path: string }).path)
        window.addEventListener('popstate', onPopState)
        return () => window.removeEventListener('popstate', onPopState)
      }, [])
      return (
        <IntlErrorHandlingProvider locale="en" messages={{}} timeZone="Europe/Vienna" formats={{}}>
          <nav>rail</nav>
          <header>header</header>
          <RouteIntlProvider locale="en" catalogPathname="/companies" messages={{}}
            timeZone="Europe/Vienna" formats={{}}>
            {path === '/companies' ? <p>the list</p> : path === '/settings/appearance' ? <Appearance /> : <Record />}
          </RouteIntlProvider>
        </IntlErrorHandlingProvider>
      )
    }
    navigation.pathname = '/companies'
    render(<Router />)

    act(() => replace('/companies/company-id'))
    for (const text of ['rail', 'header', 'the list']) expect(screen.getByText(text)).toBeVisible()
    expect(await screen.findByText(`record: ${title}`, {}, { timeout: 15000 })).toBeInTheDocument()

    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate', { state: { path: '/settings/appearance' } }))
    })
    for (const text of ['rail', 'header', `record: ${title}`]) expect(screen.getByText(text)).toBeVisible()
    expect(await screen.findByTestId('appearance', {}, { timeout: 15000 }))
      // All of the page's own groups. `navigation` belongs to the shell's copy, which is empty here.
      .toHaveTextContent(String(Object.keys(appearance).filter((key) => key !== 'navigation').length))
  }, 30000)

  it('hydrates without a mismatch when the server sent the catalogue of another page', async () => {
    const errors: unknown[] = []
    navigation.pathname = '/companies/company-id'
    // A fresh module each, so the browser has not loaded the catalogue the server already used.
    const tree = async () => {
      vi.resetModules()
      const provider = await import('../IntlErrorHandlingProvider')
      return (
        <provider.IntlErrorHandlingProvider locale="en" messages={{}}
          timeZone="Europe/Vienna" formats={{}}>
          <header>rail and header</header>
          <main>
            <provider.RouteIntlProvider locale="en" catalogPathname="/companies" messages={{}}
              timeZone="Europe/Vienna" formats={{}}>
              <p>the record</p>
            </provider.RouteIntlProvider>
          </main>
        </provider.IntlErrorHandlingProvider>
      )
    }
    const server = await tree()
    const html = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = []
      const sink = new Writable({
        write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done() },
        final(done) { resolve(Buffer.concat(chunks).toString()); done() },
      })
      const stream = renderToPipeableStream(server, { onAllReady: () => stream.pipe(sink), onError: reject })
    })
    const container = document.createElement('div')
    container.innerHTML = html
    document.body.append(container)
    const client = await tree()
    let root: ReturnType<typeof hydrateRoot> | undefined
    await act(async () => {
      startTransition(() => {
        root = hydrateRoot(container, client, { onRecoverableError: (error) => errors.push(error) })
      })
    })
    await waitFor(() => expect(container.querySelector('p')).toHaveTextContent('the record'), { timeout: 15000 })
    await act(async () => { await new Promise((done) => setTimeout(done, 500)) })
    expect(errors).toEqual([])
    act(() => root?.unmount())
    container.remove()
  }, 30000)

  it('keeps the stored route copy immediately when changing records in the same family', () => {
    function Subject() {
      return <span>{useTranslations('crm.contactsV2')('testLabel')}</span>
    }
    navigation.pathname = '/contacts/first'
    const renderRoute = () => (
      <IntlErrorHandlingProvider locale="de" messages={{}} timeZone="Europe/Vienna" formats={{}}>
        <RouteIntlProvider locale="de" catalogPathname="/contacts/first"
          messages={{ crm: { contactsV2: { testLabel: 'Gespeicherte Kontaktansicht' } } }}
          timeZone="Europe/Vienna" formats={{}}><Subject /></RouteIntlProvider>
      </IntlErrorHandlingProvider>
    )
    const view = render(renderRoute())
    navigation.pathname = '/contacts/second'
    view.rerender(renderRoute())
    expect(screen.getByText('Gespeicherte Kontaktansicht')).toBeVisible()
  })

  it('preserves sparse English ICU fallback from the shell inside a route provider', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const shell = prepareClientCatalog(
      { navigation: { broken: 'Deutsch {' } },
      { navigation: { broken: 'English fallback' } }
    )
    function Subject() {
      return <span>{useTranslations('navigation')('broken')}</span>
    }
    render(
      <IntlErrorHandlingProvider locale="de" {...shell} timeZone="Europe/Vienna" formats={{}}>
        <RouteIntlProvider
          locale="de"
          messages={{ start: { title: 'Heute' } }}
          timeZone="Europe/Vienna"
          formats={{}}
        >
          <Subject />
        </RouteIntlProvider>
      </IntlErrorHandlingProvider>
    )
    expect(screen.getByText('English fallback')).toBeInTheDocument()
  })

  it('retains shared shell copy while replacing route namespaces without stale Today copy', () => {
    function Subject() {
      const navigation = useTranslations('navigation')
      const page = useTranslations('example')
      return (
        <>
          <span>{navigation('home')}</span>
          <span>{page('title')}</span>
        </>
      )
    }
    const renderRoute = (title: string) => (
      <IntlErrorHandlingProvider
        locale="de"
        messages={{ navigation: { home: 'Heute' } }}
        timeZone="Europe/Vienna"
        formats={{}}
      >
        <RouteIntlProvider
          locale="de"
          messages={{ example: { title } }}
          timeZone="Europe/Vienna"
          formats={{}}
        >
          <Subject />
        </RouteIntlProvider>
      </IntlErrorHandlingProvider>
    )
    const view = render(renderRoute('Startseite'))
    expect(screen.getByText('Heute')).toBeInTheDocument()
    expect(screen.getByText('Startseite')).toBeInTheDocument()
    view.rerender(renderRoute('Chatseite'))
    expect(screen.getByText('Heute')).toBeInTheDocument()
    expect(screen.getByText('Chatseite')).toBeInTheDocument()
    expect(screen.queryByText('Startseite')).not.toBeInTheDocument()
  })

  afterEach(() => {
    navigation.pathname = '/'
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('logs and renders the full key in development', () => {
    vi.stubEnv('NODE_ENV', 'development')
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    render(
      <IntlErrorHandlingProvider
        locale="de"
        messages={{ example: {} }}
        fallbackMessages={{ example: { missing: 'English fallback' } }}
        timeZone="Europe/Vienna"
        formats={{}}
      >
        <MissingMessage />
      </IntlErrorHandlingProvider>
    )
    expect(screen.getByText('example.missing')).toBeInTheDocument()
    expect(error).toHaveBeenCalled()
  })

  it('renders an English fallback without crashing in production', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    render(
      <IntlErrorHandlingProvider
        locale="de"
        messages={{ example: {} }}
        fallbackMessages={{ example: { missing: 'English fallback' } }}
        timeZone="Europe/Vienna"
        formats={{}}
      >
        <MissingMessage />
      </IntlErrorHandlingProvider>
    )
    expect(screen.getByText('English fallback')).toBeInTheDocument()
  })
})
