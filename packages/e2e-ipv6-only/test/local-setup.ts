// A relay and a browser server on this machine, shared by the tests that need
// a real Chromium.

import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { circuitRelayServer } from '@libp2p/circuit-relay-v2'
import { identify } from '@libp2p/identify'
import { ping } from '@libp2p/ping'
import { webSockets } from '@libp2p/websockets'
import { createLibp2p } from 'libp2p'

const require = createRequire(import.meta.url)

// The live run serves the page from an https origin and dials wss. Here the
// relay speaks plain ws on loopback, which an https page may not open; a
// loopback origin may, and is a secure context all the same. Nothing listens
// there: the test answers the requests itself.
export const LOCAL_ORIGIN = 'http://127.0.0.1:1'
// Chromium asks before a page may talk to this machine. The live run dials
// public addresses and never meets the question.
export const LOCAL_NETWORK = { permissions: ['local-network-access'] }

export async function startRunServer(): Promise<{ endpoint: string; child: ChildProcess }> {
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

export async function startLocalRelay() {
  return await createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
    transports: [webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify(), ping: ping(), relay: circuitRelayServer() },
  })
}
