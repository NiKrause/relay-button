// Two pages in a real Chromium, with a relay on this machine between them.
// Shows that a note and its answer get through the relay and that the direct
// connection is reported; says nothing about IPv6.

import assert from 'node:assert/strict'
import test from 'node:test'

import { chromium, type Browser } from '@playwright/test'

import { buildProbeBundle, exchangeBetween, openProbePage } from '../src/session.ts'
import { judgePairs } from '../src/verdict.ts'
import { LOCAL_NETWORK, LOCAL_ORIGIN, startLocalRelay, startRunServer } from './local-setup.ts'

test('two browsers exchange a note through a local relay, and a relay that is gone is named as the reason', async () => {
  const relay = await startLocalRelay()
  const { endpoint, child } = await startRunServer()
  let browser: Browser | undefined
  try {
    browser = await chromium.connect(endpoint, { timeout: 30_000 })
    const connected = browser
    const address = relay.getMultiaddrs()[0]?.toString()
    assert.ok(address, 'the local relay has an address')
    const bundle = await buildProbeBundle()
    const page = async () => await openProbePage(await connected.newContext(LOCAL_NETWORK), bundle, LOCAL_ORIGIN)

    const result = await exchangeBetween('control pair', await page(), await page(), address, 15_000)
    if (process.env.PROBE_VERBOSE) console.error(JSON.stringify(result, null, 2))
    assert.equal(judgePairs([result])[0]?.status, 'passed', JSON.stringify(result, null, 2))
    assert.equal(result.exchange?.throughRelay.limited, true)
    assert.equal(result.received[0], 'note through the relay')
    // Whether WebRTC connects depends on the machine's interfaces. That it
    // was tried, on a connection of its own, does not.
    assert.ok(result.exchange?.path, 'the direct attempt is described')
    if (result.exchange.direct.ok) {
      assert.equal(result.exchange.direct.limited, false)
      assert.equal(result.received[1], 'note over the direct connection')
      assert.ok(result.exchange.path.local?.type)
    }

    await relay.stop()
    const gone = await exchangeBetween('control pair', await page(), await page(), address, 5_000)
    assert.equal(judgePairs([gone])[0]?.status, 'failed')
    assert.match(gone.setupError ?? '', /dialling browser: .*dialled browser: /)
  } finally {
    await browser?.close().catch(() => {})
    child.stdout?.destroy()
    child.kill('SIGKILL')
    await relay.stop()
  }
})
