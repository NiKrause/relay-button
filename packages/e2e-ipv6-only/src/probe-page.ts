// Runs inside the browser. Bundled by build-probe.ts and served to the page by
// the test itself, so nothing has to be hosted.
//
// The libp2p stack is the one the consuming apps start in a browser: secure
// WebSocket to reach a relay, a circuit through it, WebRTC on top.

import { peerConnections } from './track-connections.ts'

import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { identify } from '@libp2p/identify'
import { ping } from '@libp2p/ping'
import { webRTC } from '@libp2p/webrtc'
import { webSockets } from '@libp2p/websockets'
import { multiaddr } from '@multiformats/multiaddr'
import { createLibp2p } from 'libp2p'

import type { DirectPath, ExchangeResult, IceResult, PairExchange, RelayDialResult, RelayStep } from './verdict.ts'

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

async function createNode() {
  return await createLibp2p({
    addresses: { listen: ['/p2p-circuit', '/webrtc'] },
    transports: [webSockets(), webRTC(), circuitRelayTransport()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    connectionGater: { denyDialMultiaddr: () => false },
    services: { identify: identify(), ping: ping() },
  })
}

type ProbeNode = Awaited<ReturnType<typeof createNode>>

/** Waits until the relay has granted a reservation: a circuit address appears. */
async function waitForReservation(node: ProbeNode, relayPeer: string, signal: AbortSignal): Promise<string[]> {
  while (!signal.aborted) {
    const circuits = node
      .getMultiaddrs()
      .map((entry) => entry.toString())
      .filter((entry) => entry.includes('/p2p-circuit') && entry.includes(relayPeer))
    if (circuits.length > 0) return circuits
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error('aborted')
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

  const node = await createNode()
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
    const reserved = await timed(timeoutMs, (signal) => waitForReservation(node, relayPeer, signal))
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

// --- two browsers -----------------------------------------------------------

const NOTE_PROTOCOL = '/relay-probe/note/1.0.0'

let peer: { node: ProbeNode; relayAddress: string; received: string[] } | null = null

type NoteStream = Awaited<ReturnType<ProbeNode['dialProtocol']>>

async function readAll(stream: NoteStream): Promise<string> {
  const decoder = new TextDecoder()
  let text = ''
  for await (const chunk of stream) text += decoder.decode(chunk.subarray(), { stream: true })
  return text + decoder.decode()
}

async function writeAll(stream: NoteStream, text: string): Promise<void> {
  stream.send(new TextEncoder().encode(text))
  // Closes this side only; the other side can still answer.
  await stream.close()
}

/**
 * Starts a node that stays up, reserves a slot on the relay and answers every
 * note it is sent. Returns its peer id once the relay has granted the slot.
 */
async function startPeer(relayAddress: string, timeoutMs = 30_000): Promise<{ peerId: string | null; error: string | null }> {
  if (peer) return { peerId: null, error: 'this page already runs a node' }
  const relayPeer = multiaddr(relayAddress).getComponents().findLast((part) => part.name === 'p2p')?.value
  if (!relayPeer) return { peerId: null, error: 'the address names no peer' }
  const node = await createNode()
  const received: string[] = []
  peer = { node, relayAddress, received }
  await node.handle(
    NOTE_PROTOCOL,
    async (stream) => {
      const note = await readAll(stream)
      received.push(note)
      await writeAll(stream, `answer to ${note}`)
    },
    // Without this libp2p refuses the protocol on a connection through a relay.
    { runOnLimitedConnection: true },
  )
  const ready = await timed(timeoutMs, async (signal) => {
    await node.dial(multiaddr(relayAddress), { signal })
    return await waitForReservation(node, relayPeer, signal)
  })
  return ready.ok ? { peerId: node.peerId.toString(), error: null } : { peerId: null, error: ready.error }
}

/** The pair of addresses a WebRTC connection settled on, and what was on offer. */
async function describeConnection(connection: RTCPeerConnection): Promise<DirectPath> {
  const offered = (description: RTCSessionDescription | null): string[] =>
    [...(description?.sdp ?? '').matchAll(/^a=(candidate:.*)$/gmu)].map((match) => (match[1] ?? '').trim())
  const path: DirectPath = {
    local: null,
    remote: null,
    localCandidates: offered(connection.localDescription),
    remoteCandidates: offered(connection.remoteDescription),
  }
  try {
    const stats = new Map<string, Record<string, unknown>>()
    ;(await connection.getStats()).forEach((entry) => stats.set(entry.id, entry))
    const transport = [...stats.values()].find((entry) => entry.type === 'transport')
    const pair = stats.get(String(transport?.selectedCandidatePairId))
    const end = (id: unknown): DirectPath['local'] => {
      const candidate = stats.get(String(id))
      if (!candidate) return null
      return { address: String(candidate.address ?? '') || null, type: String(candidate.candidateType ?? 'unknown') }
    }
    path.local = end(pair?.localCandidateId)
    path.remote = end(pair?.remoteCandidateId)
  } catch {
    // A connection that is already closed has no statistics left.
  }
  return path
}

async function exchange(address: string, note: string, timeoutMs: number): Promise<ExchangeResult> {
  if (!peer) throw new Error('startPeer comes first')
  const { node } = peer
  const connected = await timed(timeoutMs, (signal) => node.dial(multiaddr(address), { signal, force: true }))
  if (!connected.ok) return { ok: false, connectMs: connected.ms, exchangeMs: null, limited: null, error: `connect: ${connected.error}` }
  const connection = connected.value
  const limited = connection.limits != null
  const answered = await timed(timeoutMs, async (signal) => {
    const stream = await connection.newStream(NOTE_PROTOCOL, { signal, runOnLimitedConnection: true })
    const [answer] = await Promise.all([readAll(stream), writeAll(stream, note)])
    if (answer !== `answer to ${note}`) throw new Error(`unexpected answer: ${answer}`)
  })
  return {
    ok: answered.ok,
    connectMs: connected.ms,
    exchangeMs: answered.ms,
    limited,
    error: answered.ok ? null : `exchange: ${answered.error}`,
  }
}

/**
 * Sends a note to the other browser and waits for the answer, first through
 * the relay, then over a direct WebRTC connection the relay only introduces.
 */
async function exchangeWith(peerId: string, timeoutMs = 30_000): Promise<PairExchange> {
  if (!peer) throw new Error('startPeer comes first')
  const circuit = `${peer.relayAddress}/p2p-circuit`
  const throughRelay = await exchange(`${circuit}/p2p/${peerId}`, 'note through the relay', timeoutMs)
  const before = peerConnections.length
  const direct = await exchange(`${circuit}/webrtc/p2p/${peerId}`, 'note over the direct connection', timeoutMs)
  const connection = peerConnections[before]
  return { throughRelay, direct, path: connection ? await describeConnection(connection) : null }
}

function receivedNotes(): string[] {
  return peer?.received ?? []
}

const api = { dialRelay, gatherIceCandidates, webSocketUrl, startPeer, exchangeWith, receivedNotes }
export type RelayProbeApi = typeof api
;(globalThis as unknown as { relayProbe: RelayProbeApi }).relayProbe = api
