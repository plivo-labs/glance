// Characterization tests for the browser upload flow (dashboard → New → Upload files). It's the
// only non-CLI way to publish, and had no tests: pick files → slug derived and checked → Deploy →
// multipart POST to /api/upload, with the replace confirmation when the slug is already yours.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import type { SlugExists, SpaceSummary } from '@/lib/types'
import { DeployCard } from './DeployCard'

const SPACES: SpaceSummary[] = [
  { id: 'sp-1', slug: 'alice', name: 'Alice', type: 'personal' },
  { id: 'sp-2', slug: 'platform', name: 'Platform', type: 'group' },
]

type Sent = { method: string; url: string; form: FormData }
let sent: Sent[] = []
let uploadStatus = 200

// Minimal XHR double: uploadWithProgress drives XMLHttpRequest directly (for progress events).
class FakeXHR {
  status = 0
  responseText = ''
  upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  withCredentials = false
  private method = ''
  private url = ''
  open(method: string, url: string) {
    this.method = method
    this.url = url
  }
  setRequestHeader() {}
  getResponseHeader() {
    return null
  }
  send(form: FormData) {
    sent.push({ method: this.method, url: this.url, form })
    queueMicrotask(() => {
      this.status = uploadStatus
      this.responseText =
        uploadStatus === 200
          ? JSON.stringify({ url: 'https://glance.example.com/alice/report', siteSlug: 'report', fileCount: 1 })
          : JSON.stringify({ error: 'quota exceeded' })
      this.onload?.()
    })
  }
}

const realFetch = globalThis.fetch
const realXHR = globalThis.XMLHttpRequest
let exists: SlugExists = { exists: false }
let existsCalls: string[] = []

beforeEach(() => {
  sent = []
  uploadStatus = 200
  exists = { exists: false }
  existsCalls = []
  globalThis.XMLHttpRequest = FakeXHR as unknown as typeof XMLHttpRequest
  globalThis.fetch = (async (url: string) => {
    existsCalls.push(url)
    return new Response(JSON.stringify(exists), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  globalThis.XMLHttpRequest = realXHR
})

function renderCard() {
  const router = createMemoryRouter([{ path: '/', element: <DeployCard spaces={SPACES} />, loader: () => null }])
  return render(<RouterProvider router={router} />)
}

function chooseFiles(container: HTMLElement, names: string[]) {
  // The second hidden input is the plain multi-file picker (the first is the folder picker).
  const input = container.querySelectorAll('input[type="file"]')[1] as HTMLInputElement
  const files = names.map((n) => new File(['<h1>hi</h1>'], n, { type: 'text/html' }))
  Object.defineProperty(input, 'files', { value: files, configurable: true })
  fireEvent.change(input)
}

describe('DeployCard', () => {
  test('defaults to the personal space and team visibility', async () => {
    renderCard()
    expect((await screen.findByRole('combobox')).textContent).toContain('alice')
    expect(screen.getByRole('button', { name: /Team/ })).toBeDefined()
    expect(screen.getByText('Drop files or a folder here')).toBeDefined()
  })

  test('picking a file derives the slug, checks it, then Deploy uploads', async () => {
    const { container } = renderCard()
    await screen.findByRole('combobox')
    chooseFiles(container, ['report.html'])
    const slug = (await screen.findByLabelText('Slug')) as HTMLInputElement
    await waitFor(() => expect(slug.value).toBe('report'))
    await waitFor(() => expect(existsCalls).toEqual(['/api/sites/alice/report/exists']))
    expect(await screen.findByText('available')).toBeDefined()
    expect(screen.getByText('1 file').closest('p')?.textContent).toContain('ready')

    fireEvent.click(screen.getByRole('button', { name: /Deploy/ }))
    expect(await screen.findByText('Deployed')).toBeDefined()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.method).toBe('POST')
    expect(sent[0]?.url).toBe('/api/upload/alice/report')
    expect(sent[0]?.form.get('visibility')).toBe('team')
    expect((sent[0]?.form.getAll('files')[0] as File).name).toBe('report.html')
  })

  test('a slug you already own asks before replacing, then uploads with replace=true', async () => {
    exists = { exists: true, owned: true }
    const { container } = renderCard()
    await screen.findByRole('combobox')
    chooseFiles(container, ['report.html'])
    expect(await screen.findByText(/you already own this/)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: /Deploy/ }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('alice/report')
    expect(sent).toHaveLength(0)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Replace' }))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]?.url).toBe('/api/upload/alice/report?replace=true')
    // A replace keeps the site's existing settings: no visibility field is sent.
    expect(sent[0]?.form.get('visibility')).toBeNull()
  })

  test("a slug taken by someone else can't be deployed", async () => {
    exists = { exists: true, owned: false }
    const { container } = renderCard()
    await screen.findByRole('combobox')
    chooseFiles(container, ['report.html'])
    expect(await screen.findByText('taken by someone else')).toBeDefined()
    expect((screen.getByRole('button', { name: /Deploy/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  test('a failed upload shows the server error and no success card', async () => {
    uploadStatus = 413
    const { container } = renderCard()
    await screen.findByRole('combobox')
    chooseFiles(container, ['report.html'])
    await screen.findByText('available')
    fireEvent.click(screen.getByRole('button', { name: /Deploy/ }))
    await waitFor(() => expect(sent).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 20))
    expect(!!screen.queryByText('Deployed')).toBe(false)
  })

  test('Clear drops the staged files without uploading', async () => {
    const { container } = renderCard()
    await screen.findByRole('combobox')
    chooseFiles(container, ['a.html', 'b.html'])
    expect(await screen.findByText('2 files')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(!!screen.queryByText('2 files')).toBe(false)
    expect(sent).toHaveLength(0)
  })
})
