// The probe page against a relay on this machine, in a real Chromium reached
// the way the live run reaches it: through `playwright run-server`. Says
// nothing about IPv6; it shows that the page gets from a socket to a
// reservation and reports each step, so a live failure is the network's.

import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { identify } from '@libp2p/identify'
import { ping } from '@libp2p/ping'
import { webSockets } from '@libp2p/websockets'
import { chromium, type Browser } from '@playwright/test'
import { createLibp2p } from 'libp2p'

import { buildProbeBundle, checkReach, dialRelay, gatherIceCandidates, openProbePage } from '../src/session.ts'
import { dialPassed, firstFailure } from '../src/verdict.ts'

const require = createRequire(import.meta.url)

// The live run serves the page from an https origin and dials wss. Here the
// relay speaks plain ws on loopback, which an https page may not open; a
// loopback origin may, and is a secure context all the same. Nothing listens
// there: the test answers the requests itself.
const LOCAL_ORIGIN = 'http://127.0.0.1:1'
// Chromium asks before a page may talk to this machine. The live run dials
// public addresses and never meets the question.
const LOCAL_NETWORK = { permissions: ['local-network-access'] }

async function startRunServer(): Promise<{ endpoint: string; child: ChildProcess }> {
  const cli = join(dirname(require.resolve('@playwright/test/package.json')), 'cli.js')
  const child = spawn(process.execPath, [cli, 'run-server', '--host', '127.0.0.1', '--port', '0'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const endpoint = await new Promise<string>((resolve, reject) => {
    let text = ''
    const timer = setTimeout(() => reject(new Error(`run-server did not announce an endpoint: ${text}`)), 20_000)
    child.stdout?.on('data', (chunk: Buffer) => {
      text += chunk.toString()
      const match = /ws:\/\/\S+/u.exec(text)
      if (match) {
        clearTimeout(timer)
        resolve(match[0])
      }
    })
    child.once('exit', (code) => reject(new Error(`run-server exited with ${code}`)))
  })
  return { endpoint, child }
}

test('the probe page reaches a reservation on a local relay and names the step that fails on a dead one', async () => {
  const relay = await createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
    transports: [webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify(), ping: ping(), relay: circuitRelayServer() },
  })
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
