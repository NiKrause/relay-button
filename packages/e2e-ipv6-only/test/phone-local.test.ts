// The phone page as a person uses it: buttons, a link opened on a second
// device, and the result on screen. Against a relay on this machine.

import assert from 'node:assert/strict'
import test from 'node:test'

import { chromium, type Browser } from '@playwright/test'

import { buildPhonePage } from '../src/build-phone-page.ts'
import { LOCAL_NETWORK, LOCAL_ORIGIN, startLocalRelay, startRunServer } from './local-setup.ts'

test('the phone page tests a device alone and two devices with each other, and keeps addresses out of the result', async () => {
  const relay = await startLocalRelay()
  const { endpoint, child } = await startRunServer()
  let browser: Browser | undefined
  try {
    browser = await chromium.connect(endpoint, { timeout: 30_000 })
    const connected = browser
    const address = relay.getMultiaddrs()[0]?.toString() ?? ''
    const html = await buildPhonePage([address])
    const open = async (url: string) => {
      const context = await connected.newContext({ ...LOCAL_NETWORK, viewport: { width: 390, height: 844 } })
      await context.route(`${LOCAL_ORIGIN}/**`, async (route) => await route.fulfill({ contentType: 'text/html', body: html }))
      // Only this machine takes part in the test.
      await context.route(/^https:/u, async (route) => await route.abort())
      const page = await context.newPage()
      await page.goto(url)
      return page
    }

    const alone = await open(`${LOCAL_ORIGIN}/`)
    await alone.getByRole('button', { name: 'Test this device' }).click()
    await alone.getByText('reservation granted').waitFor({ timeout: 40_000 })
    assert.match((await alone.locator('#results').textContent()) ?? '', /IPv4 address written out: not reached/)

    const waiting = await open(`${LOCAL_ORIGIN}/`)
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
  } finally {
    await browser?.close().catch(() => {})
    child.stdout?.destroy()
    child.kill('SIGKILL')
    await relay.stop()
  }
})
