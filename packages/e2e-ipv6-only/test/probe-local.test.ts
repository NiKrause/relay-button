// The probe page against a relay on this machine, in a real Chromium reached
// the way the live run reaches it: through `playwright run-server`. Says
// nothing about IPv6; it shows that the page gets from a socket to a
// reservation and reports each step, so a live failure is the network's.

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'

import { chromium, type Browser } from '@playwright/test'

import { buildProbeBundle, checkReach, dialRelay, gatherIceCandidates, openProbePage } from '../src/session.ts'
import { dialPassed, firstFailure } from '../src/verdict.ts'
import { LOCAL_NETWORK, LOCAL_ORIGIN, startLocalRelay, startRunServer } from './local-setup.ts'

test('the probe page reaches a reservation on a local relay and names the step that fails on a dead one', async () => {
  const relay = await startLocalRelay()
  const web = createServer((_, response) => response.end('ip=127.0.0.1\n')).listen(0, '127.0.0.1')
  const { endpoint, child } = await startRunServer()
  let browser: Browser | undefined
  try {
    browser = await chromium.connect(endpoint, { timeout: 30_000 })
    const address = relay.getMultiaddrs()[0]?.toString()
    assert.ok(address, 'the local relay has an address')
    const bundle = await buildProbeBundle()

    const result = await dialRelay(await openProbePage(await browser.newContext(LOCAL_NETWORK), bundle, LOCAL_ORIGIN), address, 20_000)
    assert.equal(dialPassed(result), true, JSON.stringify(result, null, 2))
    assert.deepEqual(result.steps.map((step) => step.name), ['websocket', 'handshake', 'identify', 'ping', 'reservation'])
    assert.match(result.observedAddress ?? '', /^\/ip4\/127\.0\.0\.1\//)
    assert.ok(result.circuitAddresses.every((entry) => entry.includes(relay.peerId.toString())))

    // Nothing listens on port 9: the first step fails and the rest is not attempted.
    const dead = await dialRelay(
      await openProbePage(await browser.newContext(LOCAL_NETWORK), bundle, LOCAL_ORIGIN),
      `/ip4/127.0.0.1/tcp/9/ws/p2p/${relay.peerId.toString()}`,
      5_000,
    )
    assert.equal(dialPassed(dead), false)
    assert.equal(firstFailure(dead)?.name, 'websocket')
    assert.equal(dead.steps.length, 1)

    const ice = await gatherIceCandidates(await openProbePage(await browser.newContext(LOCAL_NETWORK), bundle, LOCAL_ORIGIN), 'stun:127.0.0.1:9')
    assert.equal(ice.error, null)

    const context = await browser.newContext()
    const port = (web.address() as AddressInfo).port
    const reached = await checkReach(context, { label: 'local', url: `http://127.0.0.1:${port}/`, family: 'ipv4' })
    assert.deepEqual([reached.reached, reached.outcome, reached.seenAddress], [true, 'HTTP 200', '127.0.0.1'])
    const refused = await checkReach(context, { label: 'closed port', url: 'http://127.0.0.1:9/', family: 'ipv4' }, 5_000)
    assert.equal(refused.reached, false)
    assert.match(refused.outcome, /^net::ERR_/)
  } finally {
    await browser?.close().catch(() => {})
    child.stdout?.destroy()
    child.kill('SIGKILL')
    web.close()
    await relay.stop()
  }
})
