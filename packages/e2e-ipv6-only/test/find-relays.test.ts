import assert from 'node:assert/strict'
import test from 'node:test'

import { registeredRelays } from '../src/find-relays.ts'
import { alephAnswer, owner, stranger, type Registration } from './registration.ts'

const PEER = '12D3KooWMEf6tc9RuJghTGPgbfBQfdjTWApppnabrbHz4ketNWUk'
const OTHER_PEER = '12D3KooWRWuptRiwfJmpQgtj3A5xZ36GFkHQSm2dzkwhDeGLvbyT'
const HOUR = 60 * 60 * 1000
const at = (host: string, peerId = PEER): string => `/dns4/${host}/tcp/443/tls/ws/p2p/${peerId}`

async function find(registrations: readonly Registration[], owners = [owner.address as string]): Promise<string[]> {
  const body = JSON.stringify(await alephAnswer(registrations))
  return await registeredRelays(owners, {
    fetch: async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
  })
}

test('finds every relay of the named account, the newest first', async () => {
  assert.deepEqual(
    await find([
      { name: 'older', peerId: PEER, multiaddrs: [at('older.example.com')], ageMs: 2 * HOUR },
      { name: 'newer', peerId: OTHER_PEER, multiaddrs: [at('newer.example.com', OTHER_PEER)] },
    ]),
    [at('newer.example.com', OTHER_PEER), at('older.example.com')],
  )
})

test('leaves out a relay another account signed for, and one that stopped registering', async () => {
  assert.deepEqual(
    await find([
      { name: 'foreign', peerId: OTHER_PEER, multiaddrs: [at('foreign.example.com', OTHER_PEER)], signedBy: stranger },
      { name: 'gone', peerId: OTHER_PEER, multiaddrs: [at('gone.example.com', OTHER_PEER)], ageMs: 14 * HOUR },
      { name: 'running', peerId: PEER, multiaddrs: [at('running.example.com')], ageMs: 12 * HOUR },
    ]),
    [at('running.example.com')],
  )
})

test('keeps to addresses the page can dial', async () => {
  const webrtcDirect = `/ip4/203.0.113.7/udp/9095/webrtc-direct/certhash/uEiDDq4_xNyDorZBH3TlGazyJdOWSwvo4PUo5YHFMrvDE8g/p2p/${PEER}`
  assert.deepEqual(await find([{ name: 'both', peerId: PEER, multiaddrs: [webrtcDirect, at('both.example.com')] }]), [at('both.example.com')])
})

test('does not take an empty list of accounts for any account', async () => {
  await assert.rejects(find([{ name: 'any', peerId: PEER, multiaddrs: [at('any.example.com')] }], []), /name the accounts/u)
})
