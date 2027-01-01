// The phone page as a person uses it: buttons, a link opened on a second
// device, and the result on screen. Against a relay on this machine.

import assert from 'node:assert/strict'
import test from 'node:test'

import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'

import { buildPhonePage } from '../src/build-phone-page.ts'
import { LOCAL_NETWORK, LOCAL_ORIGIN, startLocalRelay, startRunServer } from './local-setup.ts'
import { alephAnswer, owner, stranger } from './registration.ts'

interface Setup {
  /** The relay's address on this machine. */
  address: string
  open: (html: string, path?: string, prepare?: (context: BrowserContext) => Promise<void>) => Promise<Page>
}

/** A local relay and a browser; only this machine takes part, unless `prepare` answers for somebody else. */
async function withRelay(run: (setup: Setup) => Promise<void>): Promise<void> {
  const relay = await startLocalRelay()
  const { endpoint, child } = await startRunServer()
  let browser: Browser | undefined
  try {
    browser = await chromium.connect(endpoint, { timeout: 30_000 })
    const connected = browser
    await run({
      address: relay.getMultiaddrs()[0]?.toString() ?? '',
      open: async (html, path = '/', prepare) => {
        const context = await connected.newContext({ ...LOCAL_NETWORK, viewport: { width: 390, height: 844 } })
        await context.route(`${LOCAL_ORIGIN}/**`, async (route) => await route.fulfill({ contentType: 'text/html', body: html }))
        await context.route(/^https:/u, async (route) => await route.abort())
        await context.routeWebSocket(/^wss:/u, async (socket) => await socket.close())
        await prepare?.(context)
        const page = await context.newPage()
        await page.goto(new URL(path, LOCAL_ORIGIN).href)
        return page
      },
    })
  } finally {
    await browser?.close().catch(() => {})
    child.stdout?.destroy()
    child.kill('SIGKILL')
    await relay.stop()
  }
}

/** Stands in for the relay's TLS proxy: what arrives for `host` goes to the relay on this machine. */
async function proxy(context: BrowserContext, host: string, address: string): Promise<void> {
  const port = /\/tcp\/(\d+)\//u.exec(address)?.[1] ?? ''
  await context.routeWebSocket(`wss://${host}/`, (socket) => {
    const upstream = new WebSocket(`ws://127.0.0.1:${port}/`)
    upstream.binaryType = 'arraybuffer'
    const early: Array<string | Buffer> = []
    upstream.addEventListener('open', () => early.splice(0).forEach((message) => upstream.send(message)))
    upstream.addEventListener('message', (event) => socket.send(Buffer.from(event.data as ArrayBuffer)))
    upstream.addEventListener('close', () => void socket.close())
    socket.onMessage((message) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(message)
      else early.push(message)
    })
    socket.onClose(() => upstream.close())
  })
}

const NOBODY = { relays: [], foundOn: '2027-01-01' }

test('finds the relays registered on Aleph, and dials those of the named account only', async () => {
  await withRelay(async ({ address, open }) => {
    const peerId = address.split('/p2p/')[1] ?? ''
    const body = JSON.stringify(await alephAnswer([
      {
        name: 'ours',
        peerId,
        multiaddrs: [`/dns4/relay.example.com/tcp/443/tls/ws/p2p/${peerId}`, `/dns6/relay.example.com/tcp/443/tls/ws/p2p/${peerId}`],
      },
      {
        name: 'foreign',
        peerId: '12D3KooWRWuptRiwfJmpQgtj3A5xZ36GFkHQSm2dzkwhDeGLvbyT',
        multiaddrs: ['/dns4/foreign.example.com/tcp/443/tls/ws/p2p/12D3KooWRWuptRiwfJmpQgtj3A5xZ36GFkHQSm2dzkwhDeGLvbyT'],
        signedBy: stranger,
      },
    ]))
    // The first host fails, as it did on an iPhone in a mobile network (#292).
    const aleph = async (context: BrowserContext): Promise<void> => {
      await context.route('https://api2.aleph.im/api/v0/posts.json?**', async (route) =>
        await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body }))
      await proxy(context, 'relay.example.com', address)
    }
    const html = await buildPhonePage(NOBODY, [owner.address])

    const alone = await open(html, '/', aleph)
    await alone.getByRole('button', { name: 'Test this device' }).click()
    await alone.getByText('Done.').waitFor({ timeout: 40_000 })
    const lines = (await alone.locator('#results li').allTextContents()).filter((text) => /relay \u2026/u.test(text))
    assert.deepEqual(lines, [
      `registered on Aleph: relay \u2026${peerId.slice(-6)}`,
      // Once: the two addresses are one URL to a browser.
      `relay \u2026${peerId.slice(-6)}, proxy name: connected, reservation granted`,
    ])

    const waiting = await open(html, '/', aleph)
    await waiting.getByRole('button', { name: 'Test with a second device' }).click()
    await waiting.locator('#code svg').waitFor({ timeout: 30_000 })
    const link = new URL((await waiting.locator('#link').getAttribute('href')) ?? '')
    assert.equal(new URLSearchParams(link.hash.slice(1)).get('relay'), `/dns4/relay.example.com/tcp/443/tls/ws/p2p/${peerId}`)
  })
})

test('goes on with the relays it was built with when Aleph does not answer', async () => {
  await withRelay(async ({ address, open }) => {
    const page = await open(await buildPhonePage({ relays: [address], foundOn: '2026-12-31' }))
    await page.getByRole('button', { name: 'Test this device' }).click()
    await page.getByText('reservation granted').waitFor({ timeout: 40_000 })
    const result = (await page.locator('#results').textContent()) ?? ''
    assert.match(result, /relays registered on Aleph: No Aleph API host answered/u)
    assert.match(result, /trying the relays that ran on 2026-12-31 instead/u)

    const without = await open(await buildPhonePage(NOBODY))
    await without.getByRole('button', { name: 'Test with a second device' }).click()
    await without.getByText('no relay to dial; open this page with ?relay=').waitFor({ timeout: 20_000 })
  })
})

test('the phone page tests a device alone and two devices with each other, and keeps addresses out of the result', async () => {
  await withRelay(async ({ address, open: openPage }) => {
    const html = await buildPhonePage(NOBODY)
    const open = async (path: string): Promise<Page> => await openPage(html, path)
    const named = `/?relay=${address}`

    const alone = await open(named)
    await alone.getByRole('button', { name: 'Test this device' }).click()
    await alone.getByText('reservation granted').waitFor({ timeout: 40_000 })
    assert.match((await alone.locator('#results').textContent()) ?? '', /IPv4 address written out: not reached/)

    const waiting = await open(named)
    await waiting.getByRole('button', { name: 'Test with a second device' }).click()
    await waiting.locator('#code svg').waitFor({ timeout: 20_000 })
    const link = await waiting.locator('#link').getAttribute('href')
    const dialling = await open(link ?? '')
    await dialling.getByRole('button', { name: 'Connect to the other device' }).click()
    await dialling.getByText('through the relay: answered').waitFor({ timeout: 30_000 })
    await dialling.getByText(/the other device offered/u).waitFor({ timeout: 30_000 })
    await waiting.getByText('received: note through the relay').waitFor({ timeout: 5_000 })
    const result = (await dialling.locator('#results').textContent()) ?? ''
    assert.doesNotMatch(result, /\d+\.\d+\.\d+\.\d+|\.local/u)
    if (process.env.PROBE_SCREENSHOT) {
      await alone.screenshot({ path: `${process.env.PROBE_SCREENSHOT}-alone.png`, fullPage: true })
      await waiting.screenshot({ path: `${process.env.PROBE_SCREENSHOT}-waiting.png`, fullPage: true })
      await dialling.screenshot({ path: `${process.env.PROBE_SCREENSHOT}-dialling.png`, fullPage: true })
    }
  })
})
