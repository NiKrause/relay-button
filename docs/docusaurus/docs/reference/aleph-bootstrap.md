# Aleph Bootstrap

`@le-space/aleph-bootstrap` is the shared package for relay bootstrap
registration and discovery on Aleph.

It covers two sides of the flow:

1. relay deployment paths publish fresh public multiaddrs as Aleph `POST`
   messages
2. browser or Node libp2p apps query those posts before creating their
   bootstrap peer discovery service

## Shared Defaults

`@le-space/aleph-bootstrap` is a shared package, not a `simple-todo`-specific
integration.

Today it is used by:

- [`simple-todo`](https://github.com/Le-Space/simple-todo)
- [`universal-connectivity/js-peer`](https://github.com/NiKrause/universal-connectivity/tree/main/js-peer)
- shared relay deployment flows in
  [`relay-button`](https://github.com/NiKrause/relay-button), including the
  [`uc-go-peer`](https://github.com/NiKrause/relay-button/tree/main/packages/rootfs/reference/uc-go-peer)
  and
  [`orbitdb-relay`](https://github.com/NiKrause/relay-button/tree/main/packages/rootfs/reference/orbitdb-relay)
  rootfs profiles
- the
  [`ucan-store`](https://github.com/NiKrause/relay-button/tree/main/packages/rootfs/reference/ucan-store)
  rootfs/deployment profile for
  [`NomadKids/ucan-store`](https://github.com/NomadKids/ucan-store)

The package still ships with a backward-compatible default namespace rooted in
the earliest `simple-todo` integration:

- channel: `simple-todo`
- ref: `simple-todo-bootstrap`
- post type: `relay-bootstrap-v2`

The channel and ref can be overridden when a consumer needs an app-specific
namespace or stronger isolation between environments. The post type is fixed to
`relay-bootstrap-v2`.

## Relay Registration

The shared deploy flows now register relay bootstrap addresses automatically
for the `uc-go-peer` and `orbitdb-relay` RootFS profiles when they are launched
through:

- the shared GitHub Action VM deploy path
- the Relay Button browser UI path

`ucan-store` is also a shared RootFS/deployment profile, but it intentionally
does not publish relay bootstrap records. It exposes service discovery through
guest metadata and `/.well-known/ucan-store.json` instead.

Registrations use the compact `relay-bootstrap-v2` shape. It stores one list
in `multiaddrs` and omits the duplicate `browserMultiaddrs` array. The list
holds the best public browser-dialable candidates, at most three per transport,
followed by two addresses a server can dial by IP: plain TCP and QUIC.

An `orbitdb-relay` lists one more: its secure WebSocket on the VM's own IPv6
address (`/ip6/<address>/tcp/<guest port>/tls/sni/<name>.libp2p.direct/ws`).
The three WebSocket places go to the proxy name over IPv4 and IPv6 and to the
IPv4 AutoTLS address, and this is the only way in that needs neither IPv4 nor
the proxy. A relay kept off raw IPv6 (`announce_public_ipv6: false`, see the
[GitHub Action](./github-action.md)) does not announce it and lists the three.

The registration payload stores:

- `peerId`
- `multiaddrs`
- `registrationId` when a producer can provide a stable relay identity
- `profile`
- `version`
- `updatedAt`

Only public multiaddrs are published. Loopback, RFC1918, link-local, and
localhost-style addresses are filtered out before the Aleph `POST` is signed.
Browser transports are preferred in this order:
`/tcp/443/tls/ws`, other `/tls/ws`, WebTransport, WebRTC direct, then other
websocket addresses.

A browser dials every address it is given, which is why the browser part of
the list is kept short. The server addresses are for readers that are not
browsers, such as a relay that reads the registrations to find other relays.

A server address is one of exactly two kinds, the two a browser cannot dial:

1. plain TCP, `/ip4/<ip>/tcp/<port>/p2p/<peer id>`. It comes first because it
   is the address a deploy checks from outside as required: a deployment whose
   TCP port does not answer does not pass.
2. QUIC, `/ip4/<ip>/udp/<port>/quic-v1/p2p/<peer id>`. It is the second
   because it runs over UDP on a port of its own, so it does not depend on
   what the TCP address depends on.

By default two are listed, so a deployment of today lists both. A relay
without a public QUIC address lists TCP only, and one with neither lists
nothing more than its browser addresses. A plain WebSocket, WebRTC direct and
WebTransport are browser kinds and are never added as server addresses,
whatever the limit. One address of each kind is taken, TCP before QUIC, before
a second of either kind. The server addresses are taken from `multiaddrs` (the
guest's `probe_multiaddrs`), are added after the browser addresses and never
take the place of one, and the relay proof signs the whole list.

The address has to be exactly of that form (`isServerDialableMultiaddr`):

- the IP is a literal, not a host name: four decimal numbers from 0 to 255
  without leading zeros, or eight groups of hex digits with at most one `::`
- the IP is public. For IPv4 that is every address outside `0.0.0.0/8`,
  `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`,
  `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`,
  `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24` and
  `224.0.0.0/3`. For IPv6 it is `2000::/3` without `2001::/23`,
  `2001:db8::/32`, `2002::/16` and `3fff::/20`
- the port is a number from 1 to 65535
- nothing stands between the transport and `/p2p/<peer id>`, and nothing
  follows it
- the address is taken as it is: nothing is stripped, so white space or any
  other character before or after it makes it no server address

The guest script and the package apply this one rule, and the tests run one
table of addresses through both.

Browsers get what they got before. Because a server address is never of a
kind a browser dials, discovery with `browserDialableOnly` at its default
returns the same addresses as for a registration without server addresses, and
so does a reader that sets `allowInsecureWebSockets`. A reader that passes
`browserDialableOnly: false` receives every address of the list.

The `orbitdb-relay` guest publishes its list this way, and so do
`createRelayBootstrapPost` and `signRelayBootstrapProof`, which the deployer's
own registration uses. For the same addresses, the server part of its list is
the same as the guest's, in the same order; the browser part is chosen by each
side's own browser rules, which agree on the addresses a deployment has and
can differ on unusual ones. The helper option `serverMultiaddrLimit` sets how
many server addresses are listed (default 2; 1 lists plain TCP only, 0 none).
The guest script reads the same number from the environment variable
`ALEPH_BOOTSTRAP_SERVER_MULTIADDR_LIMIT` of its own process. The refresh unit
does not set it and does not read `/etc/default/orbitdb-relay` into its
environment, so a line in that file does not change it; changing it on a guest
takes a systemd drop-in with `Environment=` for
`orbitdb-relay-bootstrap-refresh.service`. The `uc-go-peer` guest publishes
its three best browser addresses as before.

### Reading the channel: two scopes

`discoverAlephBootstrapMultiaddrs` takes `profile` and `registrationId`, and
a consumer that dials what it finds wants both.

`profile` excludes relays it cannot use: an orbitdb app that dials a
`uc-go-peer` relay never forms a shared circuit and stops at
`candidates: 0`.

`registrationId` excludes its own past. Every ephemeral relay an E2E run
starts registers under the production profile, and the record survives the
machine — guests self-publish with generated keys, so no remaining key can
FORGET it. Measured in simple-todo: a browser probe wave against the unscoped
list exhausted its outbound stream budget on dead addresses and discarded the
one live relay with them, leaving both browsers with nothing to dial.

Omitting both returns the whole channel, which is what a dashboard wants and
what anything dialling does not.

### Relay Button Registration Lifecycle

For `uc-go-peer`, the browser Relay Button flow is now a staged handoff rather
than a single direct bootstrap publish:

1. the browser waits for Aleph runtime networking and mapped ports
2. if Aleph reserved a `2n6` hostname, the browser waits for that HTTPS route
   to become active before handing `proxyUrl` to the guest
3. the browser publishes a short-lived `vm-bootstrap-config` aggregate keyed by
   the deployment token
4. the guest consumes that aggregate and emits a
   `vm-bootstrap-config-status` signal
5. the browser prefers relay metadata from that guest signal when it already
   contains `peerId` and public multiaddrs
6. otherwise the browser polls relay metadata, preferring the secure
   `https://relay-name.2n6.me/bootstrap/metadata` endpoint when available
7. the browser waits for the guest to publish its own `relay-bootstrap-v2`
   `POST`
   on Aleph
8. if that guest registration is delayed, the browser publishes a fallback
   bootstrap record from the owner wallet using the same `registrationId`
9. after success, the temporary bootstrap-config aggregate is removed

This matters because the relay bootstrap record is now tied to the actual
runtime addresses seen after deployment, not just to the deployment wallet or
to build-time assumptions.

### Browser Path And Workflow Path

The browser UI path and the GitHub workflow path now converge on the same final
bootstrap registration shape, but they still differ in how they hand off guest
configuration:

- browser `uc-go-peer`
  - publishes runtime networking into Aleph via `vm-bootstrap-config`
  - waits for the guest `vm-bootstrap-config-status` signal
  - can continue without HTTPS if the `2n6` route never activates
- Node/workflow deploy path
  - configures the guest directly through the temporary setup endpoint on the
    mapped host port
  - polls guest `/metadata` until public relay multiaddrs are ready
  - publishes the final bootstrap registration from the deploy runner

Both paths ultimately use the same shared registration primitives:

- `createRelayBootstrapRegistrationId(...)`
- `publishRelayBootstrapRegistration(...)`
- `waitForRelayBootstrapRegistration(...)`

### Runtime Suitability Checks

Proxy-backed HTTPS activation is only usable when the runtime exposes a public
guest IPv6. If a CRN reports a private or otherwise non-globally-routable guest
IPv6, the deploy code now treats that runtime as unsuitable for proxy-backed
HTTPS:

- the browser UI marks the runtime as unusable, cleans up the failed attempt,
  and retries another CRN when possible
- the workflow path does the same cleanup-and-retry behavior before treating
  that attempt as successful

This is not just a browser fetch quirk. It is a runtime suitability problem for
the proxy-backed HTTPS path itself.

### Current Signing Model

Today the codebase supports two signing modes for v2 bootstrap records:

- wallet-signed records
- dual-key records with owner authorization plus relay proof

Current profile behavior:

- `uc-go-peer`
  - when `ALEPH_VM_BOOTSTRAP_PUBLISHER_PRIVATE_KEY` is supplied, the deploy
    flow derives a libp2p secp256k1 identity from that same publisher key `B`
  - that protobuf-encoded libp2p key is written into the guest before first
    start, so the relay `peerId` comes from the same underlying key material
    as the Aleph publisher identity
  - if owner key `A` is also supplied, the owner authorization can be minted
    up front and stored in the first guest configure call
- `orbitdb-relay`
  - now also accepts a preseeded libp2p secp256k1 identity derived from
    publisher key `B`
  - when publisher key `B` is supplied, the relay `peerId` comes from the
    same underlying key material as the Aleph publisher identity
  - keeps libp2p AutoTLS enabled by default; the guest first advertises direct
    plain websocket candidates, then the AutoTLS refresh service appends
    `*.libp2p.direct` secure websocket addresses after the relay exposes its
    serving zone
  - when Aleph reserves a `2n6` proxy hostname, Caddy only serves that hostname
    and uses HTTP-01 certificate validation, leaving libp2p AutoTLS to manage
    the direct secure websocket hostnames
  - when publisher key `B` is not supplied, it falls back to the older
    self-generated Ed25519 relay identity
  - in that fallback mode, owner authorization is still written back into the
    guest with a second `no_start` configure call after runtime metadata is
    known

So the remaining trust gap is now narrower than before:

- `uc-go-peer` can already bind publisher key `B` and relay `peerId` to the
  same secp256k1 root
- `orbitdb-relay` can now do the same when publisher key `B` is
  supplied
- wallet-signed v2 records are accepted by default

### Target Signing Model

The intended next model is a **dual-key relay bootstrap record**.

Roles:

- owner key `A`: the deployment wallet that creates or sponsors the Aleph VM
- relay key `B`: a separate key held by the running relay VM

Target proof chain:

1. owner key `A` signs an authorization statement for relay key `B`
2. relay key `B` signs the current bootstrap record payload
3. the bootstrap `POST` is published by relay key `B`
4. readers verify both signatures before trusting the record

This gives the relay enough autonomy to refresh its own bootstrap record while
still preserving a cryptographic relationship to the original deployment
wallet.

Important design note:

- this is intentionally a **dual-key** model
- it replaces earlier ideas about reusing the deployer wallet directly or
  relying on Aleph-specific publish-on-behalf delegation as the primary long
  term design
- if the relay peer identity is later made compatible with the same signing
  key material, that can simplify verification further, but the baseline plan
  is still dual-key authorization plus relay-side signing

### Current Transport Reality

Today, `relay-button` submits those signed Aleph `POST` messages
through Aleph's HTTP/Core Channel Node gateway.

Aleph's platform documentation also describes peer-to-peer message broadcast as
another supported transport, but the practical first-party integration surface
we found for that path is Aleph's separate `p2p-service` bridge rather than a
browser-ready TypeScript SDK.

That means the current implementation should be understood as:

- decentralized at the wallet-signing layer
- gateway-based at submission time
- public and REST-queryable at read time

## App Discovery

Typical discovery looks like this:

```ts
import { createLibp2pAlephBootstrap } from '@le-space/aleph-bootstrap'

const alephBootstrap = await createLibp2pAlephBootstrap()
```

If an app wants only the raw multiaddr list, call:

```ts
import { discoverAlephBootstrapMultiaddrs } from '@le-space/aleph-bootstrap'

const list = await discoverAlephBootstrapMultiaddrs()
```

By default, discovery:

- queries `/api/v0/posts.json` on `https://api.aleph.im`, and on
  `https://api2.aleph.im` and `https://api3.aleph.im` when the one before cannot
  be reached, answers 408, 429 or 5xx, or is silent for 4 s (`apiHosts` sets
  another list, `apiHost` a single host). A page with a Content-Security-Policy
  has to allow each of them in `connect-src`
- loads only `relay-bootstrap-v2` posts
- skips a legacy `relay-bootstrap` record, or one of another type, and reads
  on; `onUnsupportedPost` is told which record was skipped and why
- skips entries older than 24 hours (`maxAgeMs`)
- takes, per relay identity, the newest fresh record that passes the checks
  the caller asked for; see the implementation detail below
- reads the list in pages of 50 (`pagination`), at most 5 (`maxPages`), and
  stops at the first page after which it has a relay to return; see
  [Pages](#pages)
- sorts fetched records by recency client-side, even though Aleph currently
  returns page 1 newest-first for this query
- deduplicates the returned multiaddrs
- verifies dual-key records when they are present

Important caveat:

- the 24-hour cutoff is our application-level freshness rule
- we still do not have source-backed proof from Aleph's public docs about when
  ordinary bootstrap `POST` messages are automatically pruned, if ever
- relays should eventually republish and forget their own old bootstrap records
  instead of assuming network-side cleanup

Current implementation detail:

- discovery checks first and chooses afterwards: of the fresh records that
  carry one `registrationId`, it takes the newest that is in the requested
  scope (`profile`, `registrationId`) and passes the trust checks the caller
  asked for
- a newer record that fails a check therefore does not stand in for an older
  one that passes; the older one is taken
- records without a `registrationId` are grouped per sender address and chosen
  the same way
- invalid dual-key records are ignored during discovery
- wallet-signed v2 records are accepted by default

#### Pages

The choice is made among the records of the pages that were read, not among
all records of the list. Discovery reads page 1, chooses, and returns as soon
as the pages read so far yield at least one address; it reads the next page
only when they yield none, up to `maxPages`.

So "a newer record that fails a check does not stand in for an older one that
passes" holds within the pages read:

- when the older record that passes is on a later page and the pages before it
  yield no relay at all, discovery reads on and finds it
- when another registration on an earlier page already yields a relay,
  discovery returns that relay and does not read the page the older record is
  on; that registration is then missing from the result, and no record that
  failed a check is returned in its place
- a record beyond page `maxPages` (by default the 250 newest posts) is not
  read at all

A reader that wants one registration and not whichever comes first scopes the
read with `registrationId`, which makes every earlier page that does not hold
it yield nothing, so reading continues to the page that does. A larger
`pagination` (for example 200) reads more records with the first request.

Current UI state handling also relies on `registrationId`:

- the Relay Button panel marks registrations that match a live instance as
  confirmed instance-linked registrations
- registrations for the current wallet that no longer match any instance are
  shown as orphan bootstrap registrations
- deleting an instance now forgets the instance and its linked bootstrap
  registration records together
- orphan registrations can be forgotten independently from the panel

Discovery can be tightened further with:

- `verifyDualKeyAttestation: true`
  This is the default behavior for posts that already carry dual-key proof
  objects.
- `requireDualKeyAttestation: true`
  This rejects wallet-signed records and only accepts dual-key-attested
  relay registrations.
- `trustedOwnerAddresses: '0x…'` (one address or a list)
  This names the owner or owners the reader trusts. A record then counts only
  when its dual-key attestation verifies and the address recovered from the
  signature of its owner authorization is one of them.

Example:

```ts
import { discoverAlephBootstrapMultiaddrs } from '@le-space/aleph-bootstrap'

const list = await discoverAlephBootstrapMultiaddrs({
  requireDualKeyAttestation: true,
})
```

### Naming the owner a reader trusts

```ts
const list = await discoverAlephBootstrapMultiaddrs({
  profile: 'orbitdb-relay',
  trustedOwnerAddresses: ['0xYourOwnerAddress'],
})
```

How `trustedOwnerAddresses` behaves:

- the owner is the address recovered from the signature of the owner
  authorization; the `ownerAddress` fields of a record say who the owner is
  meant to be and do not make a record count on their own
- naming owners requires the attestation and its verification, whatever
  `requireDualKeyAttestation` and `verifyDualKeyAttestation` are set to
- addresses are compared without regard to letter case
- an entry that is not an EVM address (`0x` and 40 hex digits) is skipped;
  nothing throws
- an empty list, or a list with no valid address, restricts nothing: it counts
  as the option not being set, and records of every owner are accepted as
  without it. A mistyped address therefore leaves the reader without an owner
  restriction, not without relays
- values that look right and restrict nothing: several addresses joined with
  commas in one string (`'0xAb…,0xCd…'`; pass a list instead), an address
  written without its `0x`, and a value that is neither a string nor an array,
  such as a `Set` of addresses (pass `[...set]`)
- the authorization has to be for this record. Whatever of `registrationId`,
  `profile` and `instanceItemHash` the owner signed has to be that of the
  record that carries the authorization, so an authorization given for one
  registration does not count under another. The registration id has to be
  equal, not only begin the same. The instance is compared with the item hash
  the registration id ends in. The version is not compared
- an authorization counts for as much as it names. One that names no
  registration, profile or instance counts for any registration of that
  publisher and peer ID. One that names only the instance counts for any
  registration id that ends in that item hash. A signer that means one
  registration names its `registrationId` in the authorization
- an authorization whose `expiresAt` has passed does not verify
- `alephBootstrapDiscovery` writes one line to its libp2p log
  (`le-space:aleph-bootstrap`) when entries were skipped, and one when the
  list names no valid address; the other functions report nothing
- combined with the order above: when a trusted owner's record and newer
  records of the same registration from elsewhere are both listed, the trusted
  owner's record is the one taken

The same option is on `discoverAlephBootstrapRecords`,
`discoverAlephBootstrapMultiaddrsCached`, `alephBootstrapDiscovery`,
`createAlephRelayCache` and, for a single record,
`verifyRelayBootstrapDualKeyContent(content, { trustedOwnerAddresses })`.
Remembered records go through the same checks when they are loaded: cached
discovery applies `requireDualKeyAttestation`, `verifyDualKeyAttestation` and
`trustedOwnerAddresses` to what the cache returns before any address is handed
out, including for a cache the caller made itself.

### Dual-Key Helpers

The package now also exposes low-level helpers for dual-key record creation and
verification:

- `signRelayBootstrapAuthorization(...)`
- `signRelayBootstrapProof(...)`
- `verifyRelayBootstrapAuthorization(...)`
- `verifyRelayBootstrapProof(...)`
- `verifyRelayBootstrapDualKeyContent(...)`
- `recoverRelayBootstrapOwnerAddress(...)`: the address that signed an owner
  authorization
- `selectTrustedRelayBootstrapPosts(...)`: the choice discovery makes, for
  records a caller fetched itself
- `relayBootstrapTrustMode(...)`

## Validation

The shared monorepo now has two validation layers for this flow:

- local unit coverage in `packages/aleph-bootstrap/test` and
  `packages/core/test/bootstrap-registration.test.ts`
- an opt-in live round-trip script at `scripts/test-aleph-bootstrap-live.mjs`

Run the deterministic local checks with:

```bash
pnpm --filter @le-space/aleph-bootstrap test
pnpm --filter @le-space/core test
```

Run the live Aleph round-trip with a funded or otherwise valid wallet key:

```bash
ALEPH_BOOTSTRAP_TEST_PRIVATE_KEY=0xyourkey pnpm test:aleph-bootstrap:live
```

The live check:

- publishes dummy public multiaddrs into Aleph as a `relay-bootstrap-v2` `POST`
- republishes the same relay identity with refreshed public multiaddrs
- requests `FORGET` for the older bootstrap record
- polls `posts.json` until the refreshed post is visible
- re-runs discovery through `discoverAlephBootstrapMultiaddrs()`
- verifies that private and localhost multiaddrs were filtered out
- verifies that discovery selects the refreshed browser bootstrap addrs instead
  of the older ones

An optional variant also uses a fresh random ephemeral wallet key:

```bash
ALEPH_BOOTSTRAP_TEST_USE_EPHEMERAL_KEY=true pnpm test:aleph-bootstrap:live
```

In our live testing, that ephemeral-key mode was also accepted by Aleph for the
same bootstrap `POST` and `FORGET` lifecycle. For this bootstrap flow, that is
strong evidence that public write access is effectively open to arbitrary valid
keys, which reinforces the need for consumer-side anti-spam handling.

## Periodic Refresh

Two refresh paths now exist:

- external `@le-space/node` `refresh-bootstrap` mode
- in-guest periodic refresh from the relay VM itself

`@le-space/node` now supports:

```bash
ALEPH_VM_MODE=refresh-bootstrap
```

Expected environment inputs:

- `ALEPH_VM_PRIVATE_KEY`
- `ALEPH_VM_NAME`
- `ALEPH_VM_PROFILE`
- `ALEPH_VM_RELAY_PEER_ID`
- `ALEPH_VM_PROBE_MULTIADDRS_JSON`
- `ALEPH_VM_BROWSER_BOOTSTRAP_MULTIADDRS_JSON`
- optional `ALEPH_VM_ROOTFS_VERSION`
- optional `ALEPH_VM_BOOTSTRAP_REGISTRATION_ID`
- optional `ALEPH_VM_BOOTSTRAP_FORGET_PREVIOUS`
- optional `ALEPH_VM_PUBLISHER_PRIVATE_KEY`
- optional `ALEPH_VM_OWNER_PRIVATE_KEY`

That mode republishes the relay bootstrap registration and, by default,
forgets older self-owned records for the same registration ID.

Current dual-key behavior in external `refresh-bootstrap`:

- if only `ALEPH_VM_PRIVATE_KEY` is set, refresh behaves like the legacy
  wallet-signed model
- if `ALEPH_VM_PUBLISHER_PRIVATE_KEY` is set, the relay bootstrap `POST` is
  published by that publisher identity
- if `ALEPH_VM_OWNER_PRIVATE_KEY` is also set, the refresh path embeds the
  owner authorization plus relay proof objects automatically

This external mode remains useful for one-off repair or manual refresh, but it
is no longer the only heartbeat path.

Current in-guest refresh behavior:

- deploy/configure stores `ALEPH_BOOTSTRAP_PUBLISHER_PRIVATE_KEY`,
  `ALEPH_BOOTSTRAP_REGISTRATION_ID`, and a base64-encoded
  `ALEPH_BOOTSTRAP_OWNER_AUTHORIZATION_B64` record in the relay VM env file
- both relay profiles can additionally store a precomputed libp2p secp256k1
  identity derived from publisher key `B`, so the runtime `peerId` is known
  before the relay first starts
- if `orbitdb-relay` is deployed without publisher key `B`, it still
  generates owner authorization after the real relay `peerId` is known and
  writes it back into the guest with a second `no_start` configure call
- the guest runs a systemd timer:
  - `uc-go-peer-bootstrap-refresh.timer`
  - `orbitdb-relay-bootstrap-refresh.timer`
- the timer invokes a local Python refresher that:
  - calls the profile-specific `*-describe.py` helper
  - signs the relay proof with publisher key `B`
  - republishes the bootstrap `POST`
  - forgets older self-owned records for the same registration ID

This keeps the owner key `A` out of the long-lived guest state once the
authorization record has been minted.

## Live Validation Requirements

Requirements and caveats for validating publish and discovery end to end
against the real network:

- an EVM private key available as `ALEPH_BOOTSTRAP_TEST_PRIVATE_KEY` or
  `ALEPH_PRIVATE_KEY`
- small indexing delay on Aleph before a newly published `POST` appears in
  `posts.json`
- dedicated `channel` and `ref` values if you want isolation from the shared
  `simple-todo` namespace during testing
- browser consumers still need their own project-level checks because bootstrap
  discovery can be correct while unrelated app type errors still exist

## Known Limits

**Attestation is opt-in.** `requireDualKeyAttestation` defaults to `false`, so
a consumer that does not ask for it will accept legacy wallet-signed records.
The default cannot flip until every relay producer emits an attested record —
tracked in
[#108](https://github.com/NiKrause/relay-button/issues/108).

Until it does, treat the shared namespace as publicly writable: consumer-side
filtering is what carries the trust, not the namespace.

**Liveness is not provable from Aleph.** A record says a relay announced these
addresses, not that they answer. Check at dial time; see
[Relay dialability timeline](./relay-dialability-timeline.md) for how that has
gone wrong in practice.

**Transport.** Publication and discovery go over Aleph's REST/CCN path. Moving
them to direct P2P libp2p flows is under investigation in
[#5](https://github.com/NiKrause/relay-button/issues/5).

## Consumer Notes

`universal-connectivity/js-peer` and `simple-todo` should use this package in
place of hardcoded bootstrap multiaddrs or direct `@libp2p/bootstrap` static
lists.
