// The parts of a run that talk to a browser: connect, serve the probe page,
// ask whether a target can be reached.

import { fileURLToPath } from 'node:url'

import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { build } from 'esbuild'

import type { RelayProbeApi } from './probe-page.ts'
import type { IceResult, PairName, PairResult, ReachCheck, RelayDialResult } from './verdict.ts'

/** Never resolved: the test answers every request to it itself. */
export const PROBE_ORIGIN = 'https://relay-probe.test'

export async function buildProbeBundle(): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./probe-page.ts', import.meta.url))],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
  })
  const [output] = result.outputFiles
  if (!output) throw new Error('The probe page did not bundle')
  return output.text
}

export async function connectBrowser(endpoint: string, secret: string): Promise<Browser> {
  return await chromium.connect(endpoint, {
    headers: { Authorization: `Bearer ${secret}` },
    timeout: 30_000,
  })
}

export async function openProbePage(context: BrowserContext, bundle: string, origin = PROBE_ORIGIN): Promise<Page> {
  await context.route(`${origin}/**`, async (route) => {
    if (new URL(route.request().url()).pathname === '/probe.js') {
      await route.fulfill({ contentType: 'text/javascript', body: bundle })
    } else {
      await route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><title>relay probe</title><script type="module" src="/probe.js"></script>',
      })
    }
  })
  const page = await context.newPage()
  await page.goto(`${origin}/`)
  await page.waitForFunction(() => 'relayProbe' in globalThis, undefined, { timeout: 30_000 })
  return page
}

type ProbeWindow = typeof globalThis & { relayProbe: RelayProbeApi }

export async function dialRelay(page: Page, address: string, timeoutMs = 30_000): Promise<RelayDialResult> {
  return await page.evaluate(
    async ([target, limit]) => await (globalThis as ProbeWindow).relayProbe.dialRelay(target, limit),
    [address, timeoutMs] as const,
  )
}

export async function gatherIceCandidates(page: Page, stunUrl: string): Promise<IceResult> {
  return await page.evaluate(
    async (url) => await (globalThis as ProbeWindow).relayProbe.gatherIceCandidates(url),
    stunUrl,
  )
}

/**
 * Two browsers, each with a slot on the same relay. The dialled one's peer id
 * is handed over by this process, the way an app hands it over in an
 * invitation; finding an unknown peer is not part of this.
 */
export async function exchangeBetween(
  pair: PairName,
  dialler: Page,
  dialled: Page,
  relayAddress: string,
  timeoutMs = 30_000,
): Promise<PairResult> {
  const start = async (page: Page) =>
    await page.evaluate(
      async ([address, limit]) => await (globalThis as ProbeWindow).relayProbe.startPeer(address, limit),
      [relayAddress, timeoutMs] as const,
    )
  const [from, to] = await Promise.all([start(dialler), start(dialled)])
  if (!from.peerId || !to.peerId) {
    const setupError = [from.error && `dialling browser: ${from.error}`, to.error && `dialled browser: ${to.error}`]
      .filter(Boolean)
      .join('; ')
    return { pair, setupError, exchange: null, received: [] }
  }
  const exchange = await dialler.evaluate(
    async ([peerId, limit]) => await (globalThis as ProbeWindow).relayProbe.exchangeWith(peerId, limit),
    [to.peerId, timeoutMs] as const,
  )
  const received = await dialled.evaluate(() => (globalThis as ProbeWindow).relayProbe.receivedNotes())
  return { pair, setupError: null, exchange, received }
}

export interface ReachTarget {
  label: string
  url: string
  family: 'ipv4' | 'ipv6'
}

/**
 * Has the browser itself fetch a URL, by navigating to it. Any HTTP answer
 * counts as reached; what the browser calls the failure is kept otherwise.
 */
export async function checkReach(context: BrowserContext, target: ReachTarget, timeoutMs = 15_000): Promise<ReachCheck> {
  const page = await context.newPage()
  try {
    const response = await page.goto(target.url, { waitUntil: 'commit', timeout: timeoutMs })
    let seenAddress: string | null = null
    try {
      const body = (await response?.text()) ?? ''
      // Either a line `ip=<address>` or nothing but the address.
      seenAddress = /^ip=(.+)$/mu.exec(body)?.[1]?.trim() ?? (/^[0-9a-f.:]{3,45}$/iu.exec(body.trim())?.[0] ?? null)
    } catch {
      // A body that cannot be read does not undo having reached the target.
    }
    return { ...target, reached: true, outcome: `HTTP ${response?.status() ?? '?'}`, seenAddress }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    const outcome = /net::[A-Z_]+/u.exec(text)?.[0] ?? text.split('\n')[0] ?? 'failed'
    return { ...target, reached: false, outcome, seenAddress: null }
  } finally {
    await page.close().catch(() => {})
  }
}
