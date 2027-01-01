// Which relays the phone page dials. A relay's addresses change with every
// deploy, so they are looked up on Aleph, as the apps do it.

import { discoverAlephBootstrapMultiaddrs, type AlephRequestOptions } from '@le-space/aleph-bootstrap'

/**
 * The accounts Le Space runs its relays from, the same ones simple-todo and
 * Belege trust. Anyone can register a relay in the channel; a registration
 * counts only when one of these accounts signed for it.
 */
export const RELAY_OWNERS: readonly string[] = [
  // relay-button
  '0x28129bdDa64310221480d4eF903446b0cdFD4BEb',
  // orbitdb-relay
  '0x2bd014B41FEa490320187b5FAdf413dab88f7628',
]

// A running relay registers again every 6 hours. One that missed two rounds is
// most likely gone: nobody can take back the registration of an erased VM.
const MAX_AGE_MS = 13 * 60 * 60 * 1000
// Per Aleph host. Three are asked, a silent one is joined by the next after 4 s.
const REQUEST_TIMEOUT_MS = 12_000

/** The WebSocket addresses of the relays registered now, newest relay first. */
export async function registeredRelays(owners: readonly string[], options: AlephRequestOptions = {}): Promise<string[]> {
  // The lookup reads an empty list of owners as "any owner".
  if (owners.length === 0) throw new Error('name the accounts whose relays count')
  const addresses = await discoverAlephBootstrapMultiaddrs({
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    ...options,
    profile: 'orbitdb-relay',
    trustedOwnerAddresses: owners,
    maxAgeMs: MAX_AGE_MS,
  })
  return addresses.filter((address) => /\/wss?\//u.test(address))
}
