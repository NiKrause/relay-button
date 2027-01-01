// Relay registrations as Aleph returns them, signed like a real one: the
// account vouches for the relay's publisher key, and that key for the addresses.

import {
  DEFAULT_ALEPH_BOOTSTRAP_REF,
  buildRelayBootstrapPostContent,
  signRelayBootstrapAuthorization,
  signRelayBootstrapProof,
} from '@le-space/aleph-bootstrap'
import { privateKeyToAccount } from 'viem/accounts'

export const owner = privateKeyToAccount(`0x${'1'.repeat(64)}`)
export const stranger = privateKeyToAccount(`0x${'3'.repeat(64)}`)
const publisher = privateKeyToAccount(`0x${'2'.repeat(64)}`)

export interface Registration {
  name: string
  peerId: string
  multiaddrs: string[]
  signedBy?: typeof owner
  ageMs?: number
}

async function post({ name, peerId, multiaddrs, signedBy = owner, ageMs = 60_000 }: Registration) {
  const now = Date.now() - ageMs
  const about = {
    publisherAddress: publisher.address,
    peerId,
    registrationId: `relay:orbitdb-relay:orbitdb-relay:${name}`,
    profile: 'orbitdb-relay',
  }
  const signer = (account: typeof owner) => async (_address: string, message: string) => await account.signMessage({ message })
  const { content, ...rest } = buildRelayBootstrapPostContent({
    ...about,
    sender: publisher.address,
    ref: DEFAULT_ALEPH_BOOTSTRAP_REF,
    multiaddrs,
    now,
    ownerAddress: signedBy.address,
    authorization: await signRelayBootstrapAuthorization({
      ...about,
      ownerAddress: signedBy.address,
      issuedAt: now,
      signer: signer(signedBy),
    }),
    relayProof: await signRelayBootstrapProof({ ...about, multiaddrs, updatedAt: now, signer: signer(publisher) }),
  })
  return { ...rest, time: now / 1000, hash: name, item_hash: name, content }
}

/** What `GET /api/v0/posts.json` answers. */
export async function alephAnswer(registrations: readonly Registration[]): Promise<{ posts: unknown[] }> {
  return { posts: await Promise.all(registrations.map(post)) }
}
