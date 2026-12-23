# @le-space/aleph-bootstrap

`@le-space/aleph-bootstrap` is the shared package for publishing and
discovering relay bootstrap multiaddrs through Aleph POST messages.

It is designed for two complementary jobs:

- relay operators publish their current public multiaddrs to Aleph
- apps load fresh bootstrap multiaddrs before creating a libp2p node

## Public API

- `discoverAlephBootstrapMultiaddrs(options)`
- `discoverAlephBootstrapRecords(options)`
- `discoverAlephBootstrapMultiaddrsCached(options)` — see [Remembering relays between starts](#remembering-relays-between-starts)
- `refreshAlephRelayCache(options, previous)`
- `createAlephRelayCache(options?)`, `relayCacheKey(options?)`, `memoryRelayCacheStorage()`
- `alephBootstrapDiscovery(init?)` — a libp2p peer discovery service
- `createLibp2pAlephBootstrap(options)`
- `filterRelayBootstrapPostsByProfile(posts, profile?)`
- `unsupportedRelayBootstrapReason(post)`
- `filterRelayBootstrapPostsByRegistration(posts, registrationId?)`
- `filterPublicMultiaddrs(addrs, options?)`
- `selectCompactRelayBootstrapMultiaddrs(addrs, limit?)` — the browser addresses a registration lists
- `selectServerDialableRelayBootstrapMultiaddrs(addrs, limit?)`, `isServerDialableMultiaddr(addr)` — the addresses a registration lists for servers that dial by IP: plain TCP first (the one a deploy checks as required), then QUIC, two by default, and never a kind a browser dials
- `createRelayBootstrapPost(options)`
- `signRelayBootstrapAuthorization(args)`
- `signRelayBootstrapProof(args)`
- `verifyRelayBootstrapAuthorization(record)`
- `verifyRelayBootstrapProof(record, options?)`
- `verifyRelayBootstrapDualKeyContent(content, options?)`
- `recoverRelayBootstrapOwnerAddress(authorization)`
- `selectTrustedRelayBootstrapPosts(posts, options?)`
- `relayBootstrapTrustMode(content)`

## Default Aleph convention

The package defaults to the shared relay-bootstrap namespace:

- channel: `simple-todo`
- ref: `simple-todo-bootstrap`
- post type: `relay-bootstrap-v2`

The channel and ref are overrideable per app or environment. The post type is
fixed to `relay-bootstrap-v2`.

## Discovery Trust Modes

The package accepts two signing modes for v2 records:

- wallet-signed bootstrap posts
- dual-key-attested bootstrap posts

By default, discovery will:

- accept wallet-signed v2 posts
- verify dual-key records when they are present
- ignore malformed or invalid dual-key records
- check first and choose afterwards: of the records of one registration, take
  the newest that passes the checks the caller asked for, so a newer record
  that fails a check does not stand in for an older one that passes. This
  holds among the pages read: discovery stops at the first page after which
  it has a relay to return, and reads at most `maxPages` pages
- accept an owner authorization only for the registration, profile and
  instance it was signed for. An authorization counts for as much as it
  names: one that names none of the three counts for any registration of that
  publisher and peer ID, so a signer that means one registration names it

## Scoping discovery

The channel is shared. Several relay implementations register in it, and so
does every throwaway relay an E2E run starts — under the same profile as the
production one, with a registration that outlives the machine it describes,
because guests self-publish with generated keys and no remaining key can
FORGET the post.

Two scopes, and most consumers want both:

```ts
const list = await discoverAlephBootstrapMultiaddrs({
  profile: 'orbitdb-relay',                          // not uc-go-peer's relays
  registrationId: 'relay:orbitdb-relay:orbitdb-relay' // and not the E2E ones
})
```

A deployed relay registers as `relay:<profile>:<name>:<instance hash>`, and
every deploy brings a new hash. So `registrationId` matches the id itself and
the id followed by `:` and a suffix: `relay:orbitdb-relay:orbitdb-relay` finds
the production relay on whatever instance it runs, never
`relay:orbitdb-relay:orbitdb-relay-e2e-1:…` or
`relay:orbitdb-relay:smoke-orbitdb-relay-1:…`. A full id names one instance.

`profile` keeps out relays a consumer cannot use at all — an orbitdb app that
dials a `uc-go-peer` relay never gets a shared circuit and sits at
`candidates: 0`. `registrationId` keeps out its own corpses: measured
downstream, a browser probe wave against an unscoped list spent its outbound
stream budget on dead addresses and wrote off the one healthy relay along with
them.

A record this package cannot use — a legacy v1 post, or a type it did not ask
for — is **skipped, not fatal**. One such record on a public, append-only
channel would otherwise blind discovery for every consumer, permanently, and
nobody can FORGET somebody else's post. Pass `onUnsupportedPost` to see what
was skipped and why.

Use `registrationId` for anything that bakes addresses into a build or dials
them on start. Omit both to see the whole channel, which is what a dashboard
wants.

If a consumer wants to require the stronger model:

```ts
const list = await discoverAlephBootstrapMultiaddrs({
  requireDualKeyAttestation: true,
})
```

A reader can also name the owner it trusts:

```ts
const list = await discoverAlephBootstrapMultiaddrs({
  trustedOwnerAddresses: ['0xYourOwnerAddress'],
})
```

A record then counts only when its dual-key attestation verifies and the
address recovered from the signature of its owner authorization is one of the
named ones; the `ownerAddress` field alone does not make a record count. Naming
owners requires the attestation. Addresses are compared without regard to
letter case.

An entry that is not an EVM address is skipped, and nothing throws. An empty
list, or a list with no valid address, restricts nothing: it counts as the
option not being set, and records of every owner are accepted. So check the
value you pass: a mistyped address leaves no owner restriction in place.
Values that look right and restrict nothing are several addresses joined with
commas in one string (pass a list), an address without its `0x`, and a value
that is neither a string nor an array, such as a `Set` (pass `[...set]`).
`alephBootstrapDiscovery` says so in its libp2p log (`le-space:aleph-bootstrap`),
once, when entries were skipped or the list names no valid address.

## Remembering relays between starts

Asking Aleph takes a round trip to `api.aleph.im`, and on a slow or blocked
network that is the whole wait before an app has a relay to dial. The relays
found on one start can be dialled at once on the next, with Aleph asked in the
background (#266).

```ts
import { createLibp2p } from 'libp2p'
import { alephBootstrapDiscovery } from '@le-space/aleph-bootstrap'

const node = await createLibp2p({
  peerDiscovery: [
    alephBootstrapDiscovery({
      profile: 'orbitdb-relay',
      registrationId: 'relay:orbitdb-relay:orbitdb-relay',
    }),
  ],
  // …
})
```

The service announces the remembered relays as `peer` events, merges them into
the peer store with the tag `aleph-bootstrap` (value 50) and dials them. A
relay that answers is kept; one that fails three dials in a row
(`maxFailures`) is dropped from the cache. What Aleph lists later is announced
and dialled the same way, and replaces the cache.

When Aleph is asked, set by `refresh`:

- `'stale'` (default): when the cache is empty or older than `refreshAfterMs`
  (default six hours), and when none of the remembered relays is connected
  `refreshIfSilentMs` after they were announced (default 10 s, `0` turns it
  off);
- `'always'`: on every start, after the remembered relays are announced;
- `'never'`: not at all; the cache is all there is.

A lookup that fails, or that leaves the app without any relay, is repeated
after 2 s, 5 s, 15 s, 30 s, 60 s and then every 5 minutes (`retryDelaysMs`; an
empty list turns it off), and at once when the device comes online or the page
is shown again.

## Which Aleph hosts are asked

Every lookup asks `api.aleph.im` first. If it cannot be reached or answers 408,
429 or 5xx, `api2.aleph.im` is next, then `api3.aleph.im`. A host that is silent
for 4 s (`hedgeAfterMs`) keeps its request while the next is asked beside it;
the first answer wins. `apiHosts` sets another list, `apiHost` asks one host
only.

A page with a Content-Security-Policy has to allow each host in `connect-src`:

```
connect-src https://api.aleph.im https://api2.aleph.im https://api3.aleph.im wss:
```

`fetchAlephJson(path, options)` does the same for any other GET of Aleph's API:

```ts
import { fetchAlephJson } from '@le-space/aleph-bootstrap'

const { ok, body } = await fetchAlephJson(`/api/v0/messages/${itemHash}`)
```

Without libp2p, `discoverAlephBootstrapMultiaddrsCached(options)` returns the
remembered addresses at once and, when a refresh runs, a `refreshed` promise
with the new list and what was `added` and `removed`:

```ts
const { addrs, refreshed } = await discoverAlephBootstrapMultiaddrsCached({
  profile: 'orbitdb-relay',
  registrationId: 'relay:orbitdb-relay:orbitdb-relay',
})
dial(addrs)
refreshed?.then(({ added }) => dial(added))
```

What is stored, and how far it is trusted:

- the signed registration records as Aleph returned them, the time they were
  saved and a failure count per relay — no keys and nothing secret;
- in `localStorage` under `relayCacheKey(options)`, which names the channel,
  ref, profiles and registration ids, so differently scoped discoveries never
  share an entry; where `localStorage` is unavailable, in memory for the
  session; pass `cache: createAlephRelayCache({ storage })` for another store;
- on every load each record is verified again like a fresh one
  (`verifyDualKeyAttestation`, default on) and dropped when it is older than
  `maxAgeMs` (default 24 h): an address edited in storage is not dialled;
- `requireDualKeyAttestation` and `trustedOwnerAddresses` apply to remembered
  records as they do to records read from Aleph, also when the cache was made
  by the caller and filled by an earlier start without them;
- a refresh that fails or finds nothing leaves the cache as it was, and a
  storage that throws reads as empty.

## Dual-Key Model

The intended stronger trust model is:

- owner key `A` authorizes relay publisher key `B`
- relay publisher key `B` signs the bootstrap payload
- the Aleph bootstrap `POST` is published by `B`
- readers verify both the owner authorization and relay proof before trusting
  the record

### `null` is part of what was signed

Both signatures are over a JSON text, and `{"version":null}` is a different
text from `{}`. The guest refresh scripts sign with Python's `json.dumps`,
which writes an unset field as `null`; `signRelayBootstrapAuthorization` and
`signRelayBootstrapProof` sign with `JSON.stringify`, which leaves an
`undefined` one out. Both kinds are in the registry.

So the optional fields of the two signed payloads (`registrationId`, `profile`,
`version`, `instanceItemHash`, `expiresAt`, and the multiaddr hashes) are read
back as recorded: `null` stays `null`, a missing field stays missing. Treat the
two as the same value when you read them, and never normalise one into the
other before verifying. The unsigned `content` around them still folds `null`
away.
