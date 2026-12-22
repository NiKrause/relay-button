// Runs inside the browser. Bundled by build-probe.ts and served to the page by
// the test itself, so nothing has to be hosted.
//
// The libp2p stack is the one the consuming apps start in a browser: secure
// WebSocket to reach a relay, a circuit through it, WebRTC on top.

import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { identify } from '@libp2p/identify'
import { ping } from '@libp2p/ping'
import { webRTC } from '@libp2p/webrtc'
import { webSockets } from '@libp2p/websockets'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'

import type { IceResult, RelayDialResult, RelayStep } from './verdict.ts'

const HOP_PROTOCOL = '/libp2p/circuit/relay/0.2.0/hop'

function message(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

async function timed<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<{ ok: true; ms: number; value: T } | { ok: false; ms: number; error: string }> {
  const started = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`no result after ${timeoutMs} ms`)), timeoutMs)
  try {
    const value = await Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
      }),
    ])
    return { ok: true, ms: Math.round(performance.now() - started), value }
  } catch (error) {
    return { ok: false, ms: Math.round(performance.now() - started), error: message(error) }
  } finally {
    clearTimeout(timer)
  }
}

/** The URL a browser opens for a WebSocket multiaddr. */
export function webSocketUrl(address: string): string {
  const parts = multiaddr(address).getComponents()
  let host = ''
  let port = ''
  let sni = ''
  let secure = false
  for (const part of parts) {
    if (part.name === 'ip6') host = `[${part.value}]`
    else if (['ip4', 'dns', 'dns4', 'dns6'].includes(part.name)) host = part.value ?? ''
    else if (part.name === 'tcp') port = part.value ?? ''
    else if (part.name === 'sni') sni = part.value ?? ''
    else if (part.name === 'tls' || part.name === 'wss') secure = true
  }
  if (!host || !port) throw new Error(`not a WebSocket address: ${address}`)
  return `${secure ? 'wss' : 'ws'}://${sni || host}:${port}/`
}

async function openWebSocket(url: string, signal: AbortSignal): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = new WebSocket(url)
    signal.addEventListener('abort', () => socket.close(), { once: true })
    socket.addEventListener('open', () => {
      socket.close()
      resolve(url)
    })
    socket.addEventListener('error', () => reject(new Error(`WebSocket to ${url} failed before it opened`)))
  })
}

/**
 * Dials one relay address, and nothing but that address, and reports how far
 * the connection got: socket, handshake, identify, ping, reservation.
 */
async function dialRelay(address: string, timeoutMs = 30_000): Promise<RelayDialResult> {
  const steps: RelayStep[] = []
  const record = (name: RelayStep['name'], result: Awaited<ReturnType<typeof timed>>, detail?: string): boolean => {
    steps.push({
      name,
      ok: result.ok,
      ms: result.ms,
      detail: result.ok ? (detail ?? null) : null,
      error: result.ok ? null : result.error,
    })
    return result.ok
  }
  const result: RelayDialResult = { address, url: null, steps, observedAddress: null, circuitAddresses: [] }

  let target
  try {
    target = multiaddr(address)
    result.url = webSocketUrl(address)
  } catch (error) {
    steps.push({ name: 'websocket', ok: false, ms: 0, detail: null, error: message(error) })
    return result
  }
  const relayPeer = target.getComponents().findLast((part) => part.name === 'p2p')?.value
  if (!relayPeer) {
    steps.push({ name: 'websocket', ok: false, ms: 0, detail: null, error: 'the address names no peer' })
    return result
  }

  const socket = await timed(timeoutMs, (signal) => openWebSocket(result.url as string, signal))
  if (!record('websocket', socket, result.url)) return result

  const node = await createLibp2p({
    addresses: { listen: ['/p2p-circuit', '/webrtc'] },
    transports: [webSockets(), webRTC(), circuitRelayTransport()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    connectionGater: { denyDialMultiaddr: () => false },
    services: { identify: identify(), ping: ping() },
  })
  try {
    const identified = new Promise<{ protocols: string[]; observedAddr: string | null; agentVersion: string | null }>(
      (resolve) => {
        node.addEventListener('peer:identify', (event) => {
          if (event.detail.peerId.toString() !== relayPeer) return
          resolve({
            protocols: event.detail.protocols,
            observedAddr: event.detail.observedAddr?.toString() ?? null,
            agentVersion: event.detail.agentVersion ?? null,
          })
        })
      },
    )

    const dialed = await timed(timeoutMs, (signal) => node.dial(target, { signal }))
    if (!dialed.ok) {
      record('handshake', dialed)
      return result
    }
    const connection = dialed.value
    record('handshake', dialed, `${connection.encryption ?? '?'} + ${connection.multiplexer ?? '?'}`)

    const identity = await timed(timeoutMs, () => identified)
    if (!identity.ok) {
      record('identify', identity)
      return result
    }
    result.observedAddress = identity.value.observedAddr
    const offersRelay = identity.value.protocols.includes(HOP_PROTOCOL)
    record('identify', identity, `${identity.value.agentVersion ?? 'unknown agent'}, ${identity.value.protocols.length} protocols`)

    const pinged = await timed(timeoutMs, (signal) => node.services.ping.ping(connection.remotePeer, { signal }))
    record('ping', pinged, pinged.ok ? `${pinged.value} ms round trip` : undefined)

    if (!offersRelay) {
      steps.push({
        name: 'reservation',
        ok: false,
        ms: 0,
        detail: null,
        error: `the peer does not offer ${HOP_PROTOCOL}`,
      })
      return result
    }
    const reserved = await timed(timeoutMs, async (signal) => {
      while (!signal.aborted) {
        const circuits = node
          .getMultiaddrs()
          .map((entry) => entry.toString())
          .filter((entry) => entry.includes('/p2p-circuit') && entry.includes(relayPeer))
        if (circuits.length > 0) return circuits
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      throw new Error('aborted')
    })
    if (reserved.ok) result.circuitAddresses = reserved.value
    record('reservation', reserved, reserved.ok ? `${reserved.value.length} circuit address(es)` : undefined)
    return result
  } finally {
    try {
      await node.stop()
    } catch {
      // The result is already complete; a node that will not stop changes nothing.
    }
  }
}

/** Every ICE candidate this browser offers, with a STUN server to ask. */
async function gatherIceCandidates(stunUrl: string, timeoutMs = 10_000): Promise<IceResult> {
  const connection = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] })
  const candidates: string[] = []
  let complete = false
  try {
    connection.createDataChannel('probe')
    const done = new Promise<void>((resolve) => {
      connection.addEventListener('icecandidate', (event) => {
        if (event.candidate?.candidate) candidates.push(event.candidate.candidate)
        else if (!event.candidate) {
          complete = true
          resolve()
        }
      })
    })
    await connection.setLocalDescription(await connection.createOffer())
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, timeoutMs))])
    return { stunUrl, complete, candidates, error: null }
  } catch (error) {
    return { stunUrl, complete, candidates, error: message(error) }
  } finally {
    connection.close()
  }
}

const api = { dialRelay, gatherIceCandidates, webSocketUrl }
export type RelayProbeApi = typeof api
;(globalThis as unknown as { relayProbe: RelayProbeApi }).relayProbe = api
