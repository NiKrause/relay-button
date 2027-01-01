// The probe page with buttons, for a device nothing can steer: a phone on a
// mobile network. One device alone finds out what its network lets through and
// how far it gets with the relay. Two devices find out whether they reach each
// other, first through the relay and then directly.

import './probe-page.ts'

import qrcode from 'qrcode-generator'

import type { KnownRelays } from './build-phone-page.ts'
import { registeredRelays } from './find-relays.ts'
import type { RelayProbeApi } from './probe-page.ts'
import { dialPassed, firstFailure, parseCandidate, relayWay, summarizeCandidates, type DirectPath } from './verdict.ts'

declare const __KNOWN_RELAYS__: KnownRelays
declare const __RELAY_OWNERS__: string[]

const probe = (globalThis as unknown as { relayProbe: RelayProbeApi }).relayProbe
const query = new URLSearchParams(location.search)
const named = query.get('relay')?.split(/[\s,]+/u).filter(Boolean) ?? []
const invitation = new URLSearchParams(location.hash.slice(1))
const STUN_URL = 'stun:stun.l.google.com:19302'
const TIMEOUT_MS = 20_000

const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const report: string[] = []

function line(text: string, state: 'ok' | 'bad' | 'info' = 'info'): void {
  const mark = { ok: 'OK', bad: 'FAIL', info: '--' }[state]
  report.push(`${mark}  ${text}`)
  const row = document.createElement('li')
  row.className = state
  row.textContent = text
  element('results').append(row)
  row.scrollIntoView({ block: 'nearest' })
}

function status(text: string): void {
  element('status').textContent = text
}

/** What kind of address, never the address: the report is meant to be passed on. */
function family(address: string | null | undefined): string {
  if (!address) return 'hidden'
  if (address.endsWith('.local')) return 'hidden'
  return address.includes(':') ? 'IPv6' : 'IPv4'
}

async function reaches(url: string): Promise<boolean> {
  try {
    // The answer cannot be read without the target's consent; that there is
    // one is all this asks.
    await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(10_000) })
    return true
  } catch {
    return false
  }
}

async function checkNetwork(): Promise<void> {
  status('Checking the network ...')
  const targets: Array<[string, string]> = [
    ['IPv4 address written out', 'https://1.1.1.1/cdn-cgi/trace'],
    ['name with an IPv4 record only', 'https://ipv4.icanhazip.com/'],
    ['IPv6 address written out', 'https://[2606:4700:4700::1111]/cdn-cgi/trace'],
    ['name with an IPv6 record only', 'https://ipv6.icanhazip.com/'],
    ['api.aleph.im', 'https://api.aleph.im/api/v0/version'],
    ['api2.aleph.im', 'https://api2.aleph.im/api/v0/version'],
    ['api3.aleph.im', 'https://api3.aleph.im/api/v0/version'],
  ]
  const results = await Promise.all(targets.map(async ([, url]) => await reaches(url)))
  targets.forEach(([label], index) => line(`${label}: ${results[index] ? 'reached' : 'not reached'}`, results[index] ? 'ok' : 'bad'))
}

function describeOffer(candidates: readonly string[]): string {
  if (candidates.length === 0) return 'none'
  return candidates
    .map((candidate) => parseCandidate(candidate))
    .map((entry) => `${family(entry.address)} ${entry.type}`)
    .join(', ')
}

async function checkWebRtc(): Promise<void> {
  status('Asking for WebRTC addresses ...')
  if (typeof RTCPeerConnection === 'undefined') {
    line('WebRTC is switched off in this browser', 'bad')
    return
  }
  const ice = await probe.gatherIceCandidates(STUN_URL)
  const outside = summarizeCandidates(ice.candidates).byType.srflx ?? 0
  line(`WebRTC addresses offered: ${describeOffer(ice.candidates)}`, outside > 0 ? 'ok' : 'bad')
  if (ice.error) line(`WebRTC: ${ice.error}`, 'bad')
}

/** A browser opens the IPv4 and the IPv6 form of a name as one URL: dial it once. */
function oncePerUrl(addresses: readonly string[]): string[] {
  const byUrl = new Map<string, string>()
  for (const address of addresses) {
    const url = probe.webSocketUrl(address)
    if (!byUrl.has(url)) byUrl.set(url, address)
  }
  return [...byUrl.values()]
}

/** A relay goes by the end of its peer id. */
const relayName = (address: string): string => `relay \u2026${address.split('/p2p/').at(-1)?.slice(-6) ?? '?'}`

/**
 * The relays to dial: the ones the address of this page names, else the ones
 * registered on Aleph. A phone can reach a relay and not Aleph, so without an
 * answer the page goes on with the relays it was built with.
 */
async function findRelays(): Promise<string[]> {
  if (named.length > 0) return named
  status('Looking up the relays on Aleph ...')
  let problem = 'none found'
  try {
    const relays = oncePerUrl(await registeredRelays(__RELAY_OWNERS__))
    if (relays.length > 0) {
      line(`registered on Aleph: ${[...new Set(relays.map(relayName))].join(', ')}`, 'ok')
      return relays
    }
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error)
  }
  line(`relays registered on Aleph: ${problem}`, 'bad')
  const known = oncePerUrl(__KNOWN_RELAYS__.relays)
  if (known.length > 0) line(`trying the relays that ran on ${__KNOWN_RELAYS__.foundOn} instead`)
  else line('no relay to dial; open this page with ?relay=<address of a relay>', 'bad')
  return known
}

function wayName(address: string): string {
  const way = relayWay(address)
  if (way !== 'other') return way
  return address.includes('.libp2p.direct') ? 'own address over IPv4' : address
}

async function checkRelays(): Promise<void> {
  for (const address of await findRelays()) {
    const name = `${relayName(address)}, ${wayName(address)}`
    status(`Dialling ${name} ...`)
    const result = await probe.dialRelay(address, TIMEOUT_MS)
    const failed = firstFailure(result)
    if (dialPassed(result)) line(`${name}: connected, reservation granted`, 'ok')
    else line(`${name}: ${failed?.name ?? '?'} failed (${failed?.error ?? '?'})`, 'bad')
  }
}

/** The first relay that answers, by its proxy name if possible: the way in most networks let through. */
async function findMeetingPoint(): Promise<string | undefined> {
  const relays = await findRelays()
  const byName = relays.filter((address) => relayWay(address) === 'proxy name')
  for (const address of [...byName, ...relays.filter((entry) => !byName.includes(entry))]) {
    status(`Dialling ${relayName(address)}, ${wayName(address)} ...`)
    if (dialPassed(await probe.dialRelay(address, TIMEOUT_MS))) return address
  }
  line('no relay answered', 'bad')
  return undefined
}

async function waitForOther(): Promise<void> {
  const relay = await findMeetingPoint()
  if (!relay) return
  status('Reserving a slot on the relay ...')
  const started = await probe.startPeer(relay, TIMEOUT_MS)
  if (!started.peerId) {
    line(`could not get ready for the other device: ${started.error}`, 'bad')
    return
  }
  const link = new URL(location.href)
  link.hash = new URLSearchParams({ dial: started.peerId, relay }).toString()
  const code = qrcode(0, 'L')
  code.addData(link.href)
  code.make()
  element('invite').hidden = false
  element('code').innerHTML = code.createSvgTag({ cellSize: 4, margin: 8, scalable: true })
  element<HTMLAnchorElement>('link').href = link.href
  line('ready; open the code above on the other device and keep this page open', 'ok')
  status('Waiting for the other device ...')
  let shown = 0
  setInterval(() => {
    const notes = probe.receivedNotes()
    for (; shown < notes.length; shown += 1) line(`received: ${notes[shown]}`, 'ok')
  }, 500)
}

function describePath(path: DirectPath | null): void {
  if (!path) return
  if (path.local && path.remote) {
    line(`direct connection used: ${family(path.local.address)} ${path.local.type} to ${family(path.remote.address)} ${path.remote.type}`)
  }
  line(`this device offered: ${describeOffer(path.localCandidates)}`)
  line(`the other device offered: ${describeOffer(path.remoteCandidates)}`)
}

async function dialOther(peerId: string): Promise<void> {
  status('Reserving a slot on the relay ...')
  const started = await probe.startPeer(invitation.get('relay') ?? '', TIMEOUT_MS)
  if (!started.peerId) {
    line(`did not get as far as the other device: ${started.error}`, 'bad')
    return
  }
  status('Talking to the other device ...')
  const { throughRelay, direct, path } = await probe.exchangeWith(peerId, TIMEOUT_MS)
  line(`other device through the relay: ${throughRelay.ok ? 'answered' : throughRelay.error}`, throughRelay.ok ? 'ok' : 'bad')
  line(`other device directly (WebRTC): ${direct.ok ? 'answered' : direct.error}`, direct.ok ? 'ok' : 'bad')
  describePath(path)
}

async function run(button: HTMLButtonElement, steps: Array<() => Promise<void>>): Promise<void> {
  button.disabled = true
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      line(error instanceof Error ? `${error.name}: ${error.message}` : String(error), 'bad')
    }
  }
  if (!element('status').textContent?.startsWith('Waiting')) status('Done.')
  element('copy').hidden = false
}

element('alone').addEventListener('click', (event) => {
  void run(event.currentTarget as HTMLButtonElement, [checkNetwork, checkWebRtc, checkRelays])
})
const dial = invitation.get('dial')
const pair = element<HTMLButtonElement>('pair')
if (dial) pair.textContent = 'Connect to the other device'
pair.addEventListener('click', () => {
  void run(pair, [dial ? async () => await dialOther(dial) : waitForOther])
})
element('copy').addEventListener('click', () => {
  const text = [`${new Date().toISOString()}  ${navigator.userAgent}`, ...report].join('\n')
  navigator.clipboard.writeText(text).then(
    () => status('Copied.'),
    () => {
      element('text').hidden = false
      element('text').textContent = text
    },
  )
})
