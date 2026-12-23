# Roadmap

## 0.13.4 — relays are found when Aleph's first host is not, and the widget builds in a Vite app again

**One failed request no longer leaves an app without a relay** (#292). An
iPhone on a mobile network could not load `api.aleph.im` ("Load failed") and
found no relay on 2026-12-23, while a test page on the same phone reached the
relay itself. `@le-space/aleph-bootstrap` asked one host, once.

- Every lookup now goes on to `api2.aleph.im` and `api3.aleph.im` when a host
  fails, and asks the next one beside a host that is silent for 4 s. A page with
  a Content-Security-Policy has to allow all three in `connect-src`; without
  that, it behaves as before. `apiHost` still asks one host only.
- `alephBootstrapDiscovery` repeats a lookup that failed or found no relay, with
  growing pauses, and at once when the device comes online or the page is shown
  again.
- It gives a relay's dial time for each of its addresses. libp2p stops after
  10 s in all, so two addresses that hang kept the ones behind them, the relay's
  own IPv6 address among them, from being tried.
- `fetchAlephJson` is exported for an app's own reads of Aleph's API.

**The widget builds in a Vite app again** (#290). Every `@le-space/ui` from
0.13.0 to 0.13.3 breaks a Vite app's production build:
`"isIPv4" is not exported by "__vite-browser-external"`. The widget's
bundles inline core, browser and aleph-bootstrap. tsup builds for Node unless
told otherwise, so it took the `node` variant of everything it inlined. Since
aleph-bootstrap reads multiaddrs (#275), that includes `@chainsafe/is-ip`,
which imports Node's `net`. It also included the Node variants of
`uint8arrays`, `multiformats`' sha2 and `@libp2p/crypto`'s ed25519 and
secp256k1 keys, which import `buffer` and `crypto`. An app polyfilling those
two built, but ran browserify shims where WebCrypto belongs. Measured in
simple-todo's main chapter on 2026-12-22.

`build:publish` for `@le-space/ui` now passes `--platform browser`. The
bundles import only `react`, `react/jsx-runtime` and `viem`.
`test/browser-bundle.test.mjs` fails a build whose bundles load a Node builtin
or a package `@le-space/ui` does not declare. The Node tests did not catch it
before, because Node has `net`.

**An instance's own alert no longer ends the deployment wait** (#289). The
Playwright testkit took any error shown in the panel for a failed deployment,
the one an instance shows while a node does not answer among them, and gave up
on deployments that went on to succeed. Only the panel's own error is fatal
now; an instance's is reported through `onInstanceAlert`.

**A page that shows how far a phone gets with a relay** (#291), at
`/phone-test/` beside the handbook. The runner action also takes `crn_hash`, to
place the runner on a named node, and stops at once when a node reports a
private host address.

## 0.13.3 — an orbitdb-relay is on IPv6 again, on its own address

Since 0.12.8 an orbitdb-relay kept off raw IPv6, because inbound IPv6 did not
reach its ports on the nodes measured then. That is a property of the node,
not of Aleph (#284): the node software opens forwarded ports for IPv4 only,
and for IPv6 the node operator's firewall decides. On
`dv5dla.deepvalley.cloud` every port tried reached the guest on 2026-12-22.

**On by default.** The relay listens on IPv6 again and announces the VM's
IPv6 address on its guest ports, the AutoTLS WebSocket address among them:
the one way in that needs neither IPv4 nor the proxy. That holds for every
way of deploying it, the widget included, once the image is this one.

**A place in the registration.** A registration lists at most three WebSocket
addresses, and the proxy name and the IPv4 AutoTLS address fill them. The
secure WebSocket on the relay's own IPv6 address now gets a fourth place, so
a browser that has not reached the relay yet can learn it.

**A switch to keep it off.** On a node that drops inbound IPv6 to the relay's
ports, these addresses are dead ones, and the deploy cannot tell: GitHub
runners have no IPv6. `announce_public_ipv6: false` (action input;
`ALEPH_VM_ANNOUNCE_PUBLIC_IPV6=false` for the CLI; `vm_announce_public_ipv6`
in the reusable and the publish workflow, which now also takes `vm_crn_hash`)
keeps a relay off raw IPv6, and its registration is then the one from before.
In the guest it is `orbitdb-relay-configure.sh --no-announce-public-ipv6`,
set from `announce_public_ipv6` in the `/configure` payload or
`runtime.announcePublicIpv6` in the pulled record
(`configureOrbitdbRelaySetup({ announcePublicIpv6: false })` in
`@le-space/core`).

**A browser without IPv4, to test with** (#285). The runner action
(`aleph-playwright-runner`) takes `ipv6_only_browser: true` and then starts a
second browser server on the runner VM, in a network namespace with an IPv6
route and no IPv4 address; its endpoint is the output `ipv6_only_ws_endpoint`.
`playwright-runner-live-validation.yml` uses it with `ipv6_only` and
`relay_multiaddrs`: it proves the cut from inside a page, then dials each
relay address on its own and reports how far it got. The runner's proxy asks
for the Bearer credential on every path, `/version` included.

Not in this release: finding out by measurement whether a node passes IPv6
(#284). `uc-go-peer` is unchanged.

## 0.13.2 — credits in dollars and euros, with the source of each figure

**`@le-space/ui`: `pricingSummary.money`.** Aleph prices in credits, and the
panel showed credits only: a person could not judge whether a relay costs
cents or euros a day. `state.pricingSummary.money` now carries the required
and the available credits in US dollars and in euros, and the place each
number comes from: Aleph's pricing aggregate (`pricingSource`), the ratio of
credits to dollars (`creditsPerUsd`, `creditsPerUsdSource`) and the rate used
for euros (`eurRate`: the rate, its day and the address it was read at). The
panels of `SponsorRelayFab` show the figures after the credits, as
`(≈ $0.34 · €0.29)`.

1,000,000 credits are one US dollar. Aleph's API has no field for that ratio,
so it is a constant, with a link to the line in Aleph's own command-line tool
that states it.

The euro rate is read in the same refresh as the prices, from
`exchangeRateUrl` (new prop; by default the ECB reference rate at
`https://api.frankfurter.dev`). `null` or an empty string asks nobody, and
the summary carries dollars only. A failed read is not an error: the euro
fields stay `null`, or keep the last rate read. A page with a
Content-Security-Policy has to allow that host in `connect-src`.

**`@le-space/browser`: `money`.** What the summary is made of, for a host
that draws its own panel: `creditsToUsd`, `usdToEur`, `fetchUsdEurRate`,
`parseUsdEurRate`, `pricingSourceUrl`, `CREDITS_PER_USD` and its source.

**Reusable deploy workflow.** `aleph-rootfs-build-publish-deploy.yml` waits
until Aleph's 2n6.me gateway reports the route of a new VM as active
(`two_n6_route_wait_seconds`, default 600) and probes a required address
that did not answer again (`probe_retry_window_ms`, `probe_retry_interval_ms`).
While the route is not active yet, the `proxy-wss` probe warns and does not
fail the run. Before, a deploy was red although the VM answered on every
other path.

**Deploys: a node that refuses says so, and nodes nobody measured come
last** (#280; this section was written before it was merged and named it
only afterwards). A compute node that has no room for a VM now ends the wait
on it: since aleph-vm 2.2.0 an execution carries an `allocation` block, and
`describeRuntimeAvailability` (`@le-space/core`) reports a failed one as
`allocation-failed`, with the node's code and sentence. `waitForVmRuntime`
stops on the codes aleph-vm documents as final for that node
(`insufficient_capacity`, `unsupported`) and keeps waiting on the others.
When no candidate had room, the deploy fails with `DeployCapacityError`
(`@le-space/node`), which names the size, and `gh-runner up` says so in one
line. `filterDeployableCrns` and `rankCandidateCrns` put nodes that reported
a version and their usage first; most entries of the list are ones its
poller never reached, and three of them had been tried first in a failed
deploy.

## 0.13.1 — a second window leaves a running build alone

**`@le-space/sealed-image`: `build-lock`.** An app notes the builder it
started and forgets it at its next opening, so that a closed window leaves
nothing running. The note did not say whether the window was closed, so
opening the app in a second tab during a build forgot the builder the first
tab was working on, and that build failed.

`runBuildExclusively` holds a Web Lock while a window builds and refuses a
second build for the same owner (`BuildRunningError`, `building-here` or
`building-elsewhere`). `cleanUpLeftBuild` forgets a noted builder only when
its window is gone: at once in the same browser, after 90 minutes when the
note comes from another browser or device. `noteOf` adds what both need to the
note. The build functions are unchanged; an app has to wrap its build and its
clean-up in these two.

## 0.13.0 — a registration lists TCP and QUIC for servers; readers check before they choose and can name the owner they trust

**`@le-space/aleph-bootstrap`, `@le-space/rootfs` (`orbitdb-relay` guest):
addresses for servers.** A relay's registration listed browser addresses
only: host names and TLS WebSockets, at most three per transport. A reader
that is not a browser, such as a relay that reads the list to find other
relays, dials by public IP and found nothing in it that it could use.

A registration now lists its browser addresses as before, followed by up to
two server addresses: plain TCP, `/ip4/<ip>/tcp/<port>/p2p/<peer id>`, then
QUIC, `/ip4/<ip>/udp/<port>/quic-v1/p2p/<peer id>`. A deployment of today goes
from three addresses to five. TCP comes first because it is the address a
deploy checks from outside as required. A relay without a public QUIC address
lists TCP only, and a registration without a browser address is still not
published.

A server address is one of these two kinds only, on a public IP literal, with
a port from 1 to 65535 and nothing before or after the exact form. The rule
and its IP ranges are written out in the guest script, in the package and in
the reference page (`reference/aleph-bootstrap.md`), and one table of
addresses runs through both implementations in the tests. New in the
package: `isServerDialableMultiaddr`,
`selectServerDialableRelayBootstrapMultiaddrs` and the option
`serverMultiaddrLimit` (default 2; 1 lists TCP only, 0 none). On a guest the
number is `ALEPH_BOOTSTRAP_SERVER_MULTIADDR_LIMIT` in the environment of the
refresh process.

Browser readers get the addresses they got before: a server address is never
of a kind a browser dials, so discovery with `browserDialableOnly` at its
default returns the same list, with and without `allowInsecureWebSockets`.
Records written by the new guest script verify with 0.12.15, and records
written by the previous script verify with 0.13.0.

**`@le-space/aleph-bootstrap`: check first, then choose.** Discovery took the
newest record of each registration and checked it afterwards, so a newer
record that failed a check stood in for an older one that passed, and the
registration was left out. It now takes, of the current records of one
registration, the newest that is in scope (`profile`, `registrationId`) and
passes the trust checks the caller asked for.
`selectTrustedRelayBootstrapPosts` makes this choice for records a caller
fetched itself; `selectCurrentRelayBootstrapPosts` is unchanged and stays the
unchecked view of the channel.

The choice is made among the pages discovery reads: it still stops at the
first page that yields a relay and reads at most `maxPages` pages. The
reference has a section, Pages, on what that means.

**`@le-space/aleph-bootstrap`: `trustedOwnerAddresses`.** A reader can name the
owner address or addresses it trusts, on discovery, cached discovery,
`alephBootstrapDiscovery`, `createAlephRelayCache` and
`verifyRelayBootstrapDualKeyContent`. A record then counts only when its
dual-key attestation verifies and the address recovered from the signature of
its owner authorization is one of the named ones. Naming owners requires the
attestation; addresses are compared without regard to letter case;
`recoverRelayBootstrapOwnerAddress` returns the signer of an authorization.

The list is read leniently. An entry that is not an EVM address is skipped and
nothing throws, and an empty list, or one with no valid address, restricts
nothing. Values that look right and restrict nothing are several addresses
joined with commas in one string, an address without its `0x`, and a `Set` in
place of an array. `alephBootstrapDiscovery` writes one line to its libp2p log
when entries were skipped and one when the list names no valid address.

Remembered records go through the same checks when they are loaded: cached
discovery applies `requireDualKeyAttestation`, `verifyDualKeyAttestation` and
`trustedOwnerAddresses` to what any cache returns.

**`@le-space/aleph-bootstrap`: an owner authorization counts for the
registration it names.** `verifyRelayBootstrapDualKeyContent` compared the
authorization's publisher and peer ID with the record, and nothing else of
what the owner signed. Whatever of `registrationId`, `profile` and
`instanceItemHash` the authorization carries now has to be that of the record
that carries it; the instance is compared with the item hash the registration
id ends in. An authorization that names none of the three counts for any
registration of that publisher and peer ID, so a signer that means one
registration names it. Measured read-only on the public list on 2026-12-14
(250 newest posts): 117 dual-key records, 111 verify with 0.12.15 and the same
111 verify with this check.

**Reading costs less with trusted owners named.** A record is checked once in
a read, the owner is recovered once, and a record that names another owner
needs no signature work. One registration with 249 newer records of another
owner before the trusted one: 3014 ms before, 6 ms after, in Node.

**Docs.** The reference listed defaults the code does not have. It now says
what is true: the host is `api.aleph.im`, a record of another type is skipped
and reported, and a registration is current for 24 hours. The pages that said
7 days were wrong about the code, which has used 24 hours
(`DEFAULT_BOOTSTRAP_MAX_AGE_MS`) all along; no window changed in this release.

**`@le-space/ui`, `@le-space/browser`: deploy the newest recorded
deployment.** The deploy button needed a `rootfs-manifest.json` that somebody
kept up to date by hand, and `orbitdb-relay` publishes none. A deploy workflow
that ends well already records what it deployed in an Aleph aggregate under
the address that deploys. The new prop `latestDeploymentFrom` reads that
record: of the entries with the given `vmName` it takes the newest by
`deployed_at` (run id and attempt, compared as numbers), passes over an entry
whose rootfs `STORE` is not `processed` for the newest one that is, and builds
the manifest the panel deploys. Ports, image size and guest configuration are
those of the profile; for `orbitdb-relay` they are built in and equal its
reference contract.

The order of sources is `manifestJson`, then `latestDeploymentFrom`, then
`manifestUrl`. When the record cannot be read or holds nothing deployable, the
panel reads `manifestUrl` and says so. It now shows the image and its version,
for example `orbitdb-relay v0.11.2`, and which source it came from
(`manifestVersionLabel` and `manifestSource` in the controller state). The
address is the host's choice: none is built into the packages. Without the
prop nothing changes. `@le-space/browser` exports `loadLatestDeploymentManifest`
and its parts for hosts that do not use the panel.

Unchanged, and worth knowing: `requireDualKeyAttestation` still defaults to
`false` ([#108](https://github.com/NiKrause/relay-button/issues/108)), and
without `trustedOwnerAddresses` every owner is accepted as before. The
`uc-go-peer` guest publishes its three best browser addresses as before.

### Moving from `^0.12` to `^0.13`

A `^0.12` range does not take 0.13.0; the dependency has to be raised. For an
app that only reads the list with default options, nothing else changes.
What to look at:

- **A reader with `browserDialableOnly: false`** now also receives the TCP
  and QUIC addresses of relays that list them. That is the point for a
  server; a reader that expected WebSocket addresses only filters them itself.
- **A caller of `verifyRelayBootstrapDualKeyContent`**, or a reader that
  requires the attestation, no longer accepts an authorization under another
  registration, profile or instance than the one it names. Records of the
  `orbitdb-relay` guest and of `publishRelayBootstrapRegistration` are not
  affected.
- **A publisher that signs with `signRelayBootstrapProof` and builds the post
  with `createRelayBootstrapPost` or `buildRelayBootstrapPostContent`** has to
  take both from the same version: the proof now covers the browser addresses
  and the server addresses. `@le-space/core` does.
- **A reader that relied on the newest record of a registration being taken
  whether or not it passed** gets the newest that passes. A registration that
  was missing from a result because its newest record failed a check can now
  appear.
- **An app that wants only its own relays** can pass `trustedOwnerAddresses`.
  Nothing requires it.
- **A host of the deploy button** can drop its hand-kept manifest:
  `latestDeploymentFrom={{ address: '0x…', vmName: 'orbitdb-relay' }}`, with
  the address whose deployments it trusts. `manifestUrl` stays as the
  fallback.

A relay lists the server addresses once it runs an image built with this
version. Running relays keep the script of their image until they are
redeployed.

## 0.12.15 — a relay's registration is found again after it was redeployed

**`@le-space/aleph-bootstrap`.** `registrationId` matched only an identical
id. A deployed relay registers as `relay:<profile>:<name>:<instance hash>`,
with a new hash on every deploy, so the documented scope
`registrationId: 'relay:orbitdb-relay:orbitdb-relay'` found no production relay
at all, and a consumer that named a full id lost the relay with the next
deploy. An id now also matches itself followed by `:` and a suffix: the name
finds the relay on whatever instance it runs, while another name
(`…:orbitdb-relay-e2e-1:…`, `…:smoke-orbitdb-relay-1:…`) still never does, and
a full id still names one instance. This reaches `alephBootstrapDiscovery()`
and the relay cache too, whose scope is set the same way.

## 0.12.14 — apps remember their relays, and a deploy forgets the attempts Aleph rejected

**`@le-space/aleph-bootstrap`.** An app found its relays only after Aleph
answered, on every start. The relays found on one start are now remembered
and dialled at once on the next, while Aleph is asked in the background
(#266). `alephBootstrapDiscovery()` is a libp2p peer discovery service that
announces the remembered relays, tags and dials them, and announces what Aleph
lists later; `discoverAlephBootstrapMultiaddrsCached()` does the same without
libp2p and reports what a refresh `added` and `removed`. `refresh` decides when
Aleph is asked: when the cache is empty, older than six hours or none of its
relays answers within 10 s (`'stale'`, the default), on every start
(`'always'`) or never. The cache holds the signed registration records in
`localStorage` (in memory where there is none), under a key that names the
discovery's scope; every record is verified again when it is loaded, a relay
that fails three dials in a row is dropped, and a failed or empty refresh
keeps what was there. `discoverAlephBootstrapRecords()` returns the verified
records behind `discoverAlephBootstrapMultiaddrs()`.

Unchanged, and worth knowing: `discoverAlephBootstrapMultiaddrs()` and
`createLibp2pAlephBootstrap()` still ask Aleph on every call and remember
nothing.

**`@le-space/node`, `aleph-vm-deploy`.** On 2026-11-19 the daily relay smoke
left eight INSTANCE messages running on its account. Aleph answered every
attempt `rejected` (error 6) within a second of the broadcast, and the deploy
moved on to the next CRN, as it should — keeping no hash of a rejected attempt,
because a rejected message was taken to be gone. Aleph processed all eight
afterwards. The smoke's cleanup step had no hash to forget, reported success,
and the instances kept running on credits. A rejected attempt is now forgotten
like any other failed one before the next CRN is tried: both when the rootfs
STORE was not visible yet and when a placement is given up. A FORGET for a
rejection that was final finds nothing to remove.

**`Aleph Smoke Sweep`.** A new hourly workflow forgets the instances named
`smoke-<profile>-<run id>-<attempt>` on the smoke account whose GitHub run has
finished and that are at least a quarter of an hour old, with the cleanup the
smoke itself uses. A forget sent the moment Aleph says `rejected` can arrive
before Aleph processes the message; the sweep is what bounds that to an hour.
Dispatched with `dry_run`, it lists and forgets nothing.

Unchanged, and worth knowing: the browser deploy reports a rejection to the
user and stops. An attempt Aleph processes after rejecting it is not forgotten
there, and the user is not told it is running.

**`@le-space/rootfs`.** The orbitdb-relay guest named its owner
(`ownerAddress`) in its registration whenever an owner was configured, also
without an owner authorization for its current peer ID and publisher. Apps
that trust relays by owner verify that authorization, so such a registration
was only ignored. The owner and its authorization are now named together or
not at all, and the guest warns when it leaves the owner out (#264).

**`@le-space/sealed-image`.** The Belege bridge's builder publication now
names the plain image of Le-Space/belege v0.56.0, after v0.50.0 and v0.52.0
(#262, #263, #265).

**`@le-space/node`.** `@libp2p/crypto` 5.1.22.

## 0.12.13 — relays that sign a null are found again

**`@le-space/aleph-bootstrap`.** On 2026-11-20
`discoverAlephBootstrapMultiaddrs()` returned one production relay of three.
The guest refresh scripts sign their relay proof with Python's `json.dumps`,
which writes an unset version as `"version":null`. The reader folded that
`null` away and rebuilt the signed text without the field, so the signature
recovered another address and the registration was dropped. Optional fields of
the two signed payloads are now read back as recorded: `null` stays `null`, a
missing field stays missing (#259). Registrations already in the registry
verify again; nothing has to be republished.

Those fields are typed `SignedOptional<T>` (`T | null | undefined`) now:
`registrationId`, `profile`, `version`, `instanceItemHash`, `expiresAt` and the
multiaddr hashes of an authorization or proof payload. A consumer that passes
a read record into a type of its own declaring one of them without `null` no
longer compiles; `@le-space/ui` had two such helpers. `RelayBootstrapContent`
is unchanged.

Unchanged, and worth knowing: a record without an owner authorization is still
accepted unchecked unless `requireDualKeyAttestation` is set, and the guest
scripts still sign `null`, so a reader older than this version cannot verify
their proofs.

**`@le-space/sealed-image`.** The Belege bridge's builder publication now names
the plain image of Le-Space/belege with the relay fix (#258).

## 0.12.12 — keys, checks and measurements in the build's picture

**`@le-space/build-journey`.** The picture of what flows where showed dots,
whatever they carried. Now the passphrase that seals the image and the key
that unlocks a started VM travel as a key, an attestation report as a shield,
and `marksNow()` puts what happened on the places: the measurement at the
node and the browser's check of it (red when it is not a pinned value), the
key in the node, the fetch's connections checked, the STORE signed and
stored, a start station's VM measured, checked and unlocked (#256). On a
narrow screen the notes stand as a list under the picture. New text keys:
`flow.unlockKey`, `marks.*`.

## 0.12.11 — the build of a sealed image as a journey, in one package

**`@le-space/build-journey`, new.** Paperless anywhere's first start and the
Belege bridge's own image showed the same full-screen view while
`@le-space/sealed-image` builds an image, from two copies. The package holds
it once (#251): a pure model (the build's five stations and a start station an
app may add, the facts reported on the way kept only when they look like what
they claim, share done and time left with the fetch measured by its bytes and
speed, small steps, what flows where, and the evidence with links: source
commit, plain image, expected and measured measurement with "matches" only
for a pinned value, V-PROGRAM, node, relay, content address, STORE) and a
Svelte 5 view of it. Every word comes from the app through `text(key, vars)`;
stations, places, pins, link bases and callbacks are props. The model is
tested in Node, the view bundled for a browser and checked in Chromium; CI
installs Chromium for it. It ships as source, like aleph-vm and sealed-image,
and is promoted with the rest (#249 adds those two to the promotion).

## 0.12.10 — a site is proven on any Aleph gateway, or on an API node

On 2026-11-17 three Le-Space landing sites failed to publish, each after
three uploads and about 50 minutes: `https://<CID>.ipfs.aleph.sh`
(157.90.32.77) accepted connections and never answered, while
`https://ipfs.aleph.cloud/ipfs/<CID>/` served the same CID. Those runs pinned
0.12.3, before 0.12.6 started asking the path gateways too. Now the check also
asks `ipfs.aleph.cloud` by default, and the raw-storage route of each
endpoint pair's API node (`<apiHost>/api/v0/storage/raw/<CID>`), which
answers a tar of the site from another host. The proof there is the tar's
first entry, a directory named by the CID; the rest is not downloaded.
The log names the URL that proved the site and what each URL before it
answered; a check that fails lists every URL with its last answer, and
`fetch failed` carries its cause (`ECONNRESET`, `ECONNREFUSED`, …).

## 0.12.9 — relays that can be brought back, and an image build that no longer hangs

**A relay that came back blank can be configured again.** When an account
runs out of credits, aleph-vm retires the execution and purges its disk; the
instance comes back from its parent image, unconfigured, on new ports. This
took down the only attest relay paperless-anywhere could find on 2026-11-15.
`pnpm relay-button relay-reconfigure prepare --instance <hash>` reads the CRN's
current mapping, generates the relay's keys and prints the owner authorization
to sign; `apply --signature 0x…` configures the guest, closes its setup server
and waits for the new registration (#234, guide "Bring back a relay that came
back blank"). A daily workflow now warns, one issue per account, while fewer
than seven days of credits are left (#237). The plan to make recovery automatic
is #233.

**The setup endpoint takes its configuration only from the deployer.** Each
deployment attempt generates a setup secret and puts only its SHA-256 next to
the SSH key (`aleph-setup:<owner>:<sha256>`); an orbitdb-relay guest with that
marker accepts `POST /configure` with the secret in `X-Aleph-Setup-Secret`, or
with an owner authorization for the publisher key it installs (#235).

**Relays deployed from CI name their owner.** The reusable workflow takes an
optional `ALEPH_VM_BOOTSTRAP_OWNER_PRIVATE_KEY`, so registrations carry
`ownerAddress` and consumers that trust relays by owner find them (#239); the
owner authorization now also reaches the guest, which keeps its setup server
open for it (`GET /metadata?keep_open=1`, #242). The first configure pass sends the
registration ID with the instance hash.

**IPv6, continued.** uc-go-peer stops announcing IPv6 on mapped ports that do
not exist on IPv6 (#229; go-peer's own listeners in
NiKrause/universal-connectivity#17), and an orbitdb-relay kept off IPv6 drops
its IPv6 AutoTLS addresses too, whose `libp2p.direct` name resolves to the
same unreachable address (#236). A correction to 0.12.8: the claim that
nothing answered over IPv6 "on other CRNs" rested on one relay that was also
down over IPv4. Measured since, NodeCity3 behaves like AlephVision4 (22 and 443
reach the VM, the relay ports do not); in July (#57) port 9092 did answer on
the CRN tested then. `ANNOUNCE_PUBLIC_IPV6=1` remains the switch for a CRN
that passes IPv6.

**Image builds no longer hang.** Since Debian's kernel 6.1.0-55 reached
bookworm on 2026-11-16, the libguestfs appliance hung in `virt-customize`'s
first `--run-command`, silently, until the job was cancelled. Every rootfs
builder pins 6.1.0-54 (#241), and every download in the orbitdb-relay
image bootstrap has a time limit and a step marker, so a hang fails within
minutes and names its step (#240). The github-runner image goes to an API
node's `add_file` with its STORE instead of an IPFS host (#238).

**Attest relay limits for image builders.** An attest relay can give listed
image builders (by workload root hash) larger limits; the list is baked into
the orbitdb-relay image from the `ATTEST_RELAY_BUILDER_ROOTHASHES` repository
variable (#230–#232).

**New packages:** `@le-space/aleph-vm` (Aleph reads and broadcasts, the
confidential INSTANCE lifecycle, a one-run V-PROGRAM, an attested channel over
attest relays) and `@le-space/sealed-image` (sealing on a measured builder,
attested fetch with resume, the STORE upload, the previous image as the way
back), with the sealed image builder they serve (#225, #243); the Belege
bridge has its own builder publication (#244).

**Widget:** a GitHub mark next to the version links to the source; `sourceUrl`
points it at a fork or hides it (#245).

## 0.12.8 — an orbitdb-relay announces only IPv6 addresses that answer

An orbitdb-relay announced its VM's IPv6 address on the relay's internal
ports (#57), on the assumption that IPv6 reaches an Aleph VM directly. Measured
on 2026-11-15 inside a running relay on `vm4.alephvision.eu`: the relay
listened on `[::]:9091` and `[::]:9092`, the guest had no firewall, and tcpdump
on `ens3` saw IPv6 SYNs for 22 and 443 arrive while those for 9090, 9091 and
9092 never did. On other CRNs nothing answered over IPv6 at all. GitHub runners
have no IPv6, so the deploy probe reported these addresses as "not checked"
and never caught it. Raw IPv6 is now opt-in (`ANNOUNCE_PUBLIC_IPV6=1`): by
default the configure script leaves the `/ip6` entries out of
`VITE_APPEND_ANNOUNCE` and sets `RELAY_DISABLE_IPV6=1`, because libp2p
announces the global IPv6 of every interface it listens on. Browsers keep
their IPv6 path through the 2n6 proxy (`/dns6/<name>.2n6.me/tcp/443/tls/ws`).
The change is in the rootfs, so it reaches relays deployed from an image built
after this release (#227).

## 0.12.7 — a CAR upload that hangs moves on to the next host

On 2026-11-15 a Paperless anywhere release uploaded its CAR to api2, which
took the request and never answered; the release hung there for an hour,
until the job's timeout, without trying api or api3. Each authenticated CAR
upload is now bounded by `ALEPH_SITE_UPLOAD_TIMEOUT_MS` (5 min), after which
the next endpoint pair is tried. A host that has not answered after
`ALEPH_SITE_UPLOAD_HEDGE_MS` (90 s) gets the next pair's upload alongside it;
the first answer wins and the others are aborted (`0`: all at once, `off`:
one after the other). All hosts get the same signed STORE envelope, so this
stays one STORE on Aleph and never pays twice.

## 0.12.6 — a site is checked on every gateway, and over libp2p when none answers

On 2026-11-14 a Belege release uploaded its CAR through api2, Aleph processed
the STORE, and the check that followed asked only
`https://<CID>.ipfs.aleph.sh`, which did not answer for over half an hour
while `ipfs.aleph.sh/ipfs/<CID>/`, `ipfs-2.aleph.im` and `ipfs.aleph.cloud`
served the same CID. The publisher now asks the subdomain gateway and then
the path gateway of each endpoint pair and of `ipfs.aleph.sh`, each request
bounded by `ALEPH_SITE_GATEWAY_FETCH_TIMEOUT_MS` (20 s), and keeps whichever
serves the site first. When none does within the gateway wait, it fetches the
site from the IPFS network with Helia (`fetchDagOverLibp2p`, until now only
with `ALEPH_SITE_VERIFY=libp2p`); `ALEPH_SITE_VERIFY_LIBP2P_FALLBACK=false`
turns that off. The output `verified_via` names the URL or `libp2p`. A check
that still fails says `Site verification failed after the STORE was
processed`, so a workflow can tell it from a failed upload and does not upload
and pay for the same files again.

## 0.12.5 — the runner gets in over IPv6, and large answers cross the attested channel

On 2026-11-02, from about 14:30 UTC, every GitHub runner VM came up but
its forwarded SSH port never did: the VM answered on its own IPv6 on port
22 while the CRN's IPv4 port stayed "connection refused", measured on
NodeCity3, AlephVision4 and NtS1 with the port-forwarding aggregate in
place on api2 and api3. `gh-runner up` now tries the forwarded port and
the VM's IPv6 in turn and keeps whichever answers first; the deploy result
carries the IPv6 into the VM record for that. The SSH wait is
`GH_RUNNER_SSH_WAIT_ATTEMPTS` × 5 s (60 by default), with a line every
minute while it waits (#220).

The Playwright runner janitor takes `keep_name_prefixes`: long-lived VMs a
wallet funds on purpose are never swept and no longer count as unswept. Since
2026-11-02 the production relay `relay-main-ekb` runs from the same account as
simple-todo's E2E VMs, and with `fail_on_unswept` on, every janitor run there
was red for it while nothing was wrong. A keep prefix that a sweep prefix also
matches is refused (#221).

`attest-wasm` takes an answer larger than 16 KiB over the attested channel.
rustls keeps at most 16 KiB of decrypted data unread and then refuses to
read further TLS ("received plaintext buffer full"); `pushIncoming` read
every record of one delivery before the JS took the plaintext, so an answer
that a relay handed over in one larger delivery failed. Unlocks and
attestation reports are small enough that it never showed; fetching a file
from a guest through the attest relay did (Paperless anywhere, 2026-11-13).
The client now takes what was decrypted after every record (#222).

## 0.12.4 — a 2n6 wait that says how long it takes, and Svelte tabs that switch

While the widget waits for a relay's 2n6.me HTTPS route, it used to show
`2n6 activation 15/120: still pending`, a counter that read like a countdown
toward a failure. It now shows the time spent so far and says that activation
is usually done within 4 minutes, can take up to 10 when Aleph's 2n6 service
is busy, and that the deploy continues on its own; once active it reports how
long it took (#213). The wait itself is unchanged (120 × 5 s).

In the Svelte build, a click on a deployment card's Multiaddresses or Health
tab did nothing until the next state update happened to redraw the card: the
selected tab lived in a `let` that the markup only read through a helper, and
Svelte's legacy mode does not track that. The template reads it directly now.
The panel's `max-height` also left out its padding and border, so it ran 34px
past its budget — above the window in inline mode, under the launcher in
floating mode. It uses `border-box` like the React build, and `dvh` so mobile
browser bars do not cover its bottom (#215).

`@le-space/node`'s relay probe can retry required addresses that failed:
`PROBE_RETRY_WINDOW_MS` and `PROBE_RETRY_INTERVAL_MS` (default 30 s) probe them
again until the window closes. Without the window, one round decides, as
before (#214). The daily relay smoke test uses a 10-minute window, and before
probing it waits until `api.2n6.me` reports the new instance's route active,
because Aleph's 2n6.me gateway picks up new instances on a periodic sync of up
to about 5 minutes (#216).

## 0.12.3 — api3.aleph.im is a fallback again

On 2026-11-01 every site publish of Le-Space/landing failed in the CAR upload:
`api2.aleph.im` answered `HTTP 502 Failed to import CAR into IPFS: malformed
NDJSON line` for a 1 KB site as for a 10 MB one — pyaleph could not read what
its own kubo returned from `dag/import`. `api.aleph.im` is a load balancer in
front of the same backend and failed the same way; `api3.aleph.im`, a core
channel node of its own, took the same signed CAR in 52 s and processed it,
and both Aleph gateways served the result. The node package had rejected api3
since July (#31, without a stated reason); it is accepted again, and the site
runner's default host list is api2, api.aleph.im, api3 — one endpoint pair per
host (the legacy pairing used to keep only the first host next to a single
gateway). Retention, the STORE wait and the website aggregate follow the host
that accepted the upload, as before.

## 0.12.2 — a slow domain is a warning, not a failed deploy

`site-domain-link` published the site, linked the domain, and then failed
when Aleph still served the previous build five minutes later – measured on
Le-Space/landing on 2026-10-25 and 2026-10-27, with the link in place each
time. The custom-domain wait now has its own budget of 20 minutes
(`ALEPH_SITE_DOMAIN_WAIT_ATTEMPTS` × `ALEPH_SITE_DOMAIN_WAIT_DELAY_MS`; the
DNSLink wait's default is 20 minutes too), and running out of it is a
`::warning::` with `domain_verified=false` in the outputs and a note in the
summary. `ALEPH_SITE_DOMAIN_VERIFY_ON_TIMEOUT=fail` restores the failure.

## 0.12.1 — confidential rootfs images publish again

Since 2026-10-26 Aleph's IPFS hosts (`ipfs.aleph.cloud`, `ipfs-2.aleph.im`,
`ipfs.aleph.im`) answer every `/api/v0/` call with 404, so
`aleph-confidential-rootfs` could not publish an image. It now sends the image
and its signed STORE message in one request to an API node's
`/api/v0/ipfs/add_file`, which takes up to 1 GiB that way and keeps the file
in the same call. The CID is computed first, the way `ipfs add` does, because
the node checks it (#203). Tested with an 867 MB confidential rootfs: the CIDs
matched and the STORE was processed at once.

The places that still name the dead hosts (default upload URLs, the rootfs
manifest upload in the reusable workflow, the profiles' build scripts) are
listed in #204.

## 0.12.0 — a GitHub runner that removes itself after one job

Private repositories on GitHub Free get 2000 hosted Actions minutes a month;
once they are used up, every job stays queued. Self-hosted runners are not
affected. 0.12.0 runs them on plain Aleph VMs: one command starts a VM, it
takes one job, and then it forgets its own INSTANCE (#191, #192, #195).

```bash
pnpm relay-button gh-runner up --repo owner/name
```

Setup, step by step: [Run GitHub Actions jobs on Aleph](https://nikrause.github.io/relay-button/docs/guides/aleph-github-runner/) (#193).

### The image

`@le-space/rootfs` gains the `github-runner` profile:

- Ubuntu 24.04, the system of GitHub's own `ubuntu-24.04` runners, with
  `actions-runner` 2.338.0 (pinned, sha256-checked, updates off), Node.js 24,
  Docker and rootfs build tools. It carries no credential.
- The published STORE is
  `7bbfc481b7292d370ac660cf7cd864e6873694a711561a4727a90278bb4a823b`
  (16 November 2026). The first one,
  `9ddeabdb5a6ec23f5b6676f034a84d73a2bb3b2c912d3f736bab932fe33951cd`
  (963 MiB, close to Aleph's 1 GiB upload limit), was forgotten on
  14 November 2026 in a clean-up of image-builder volumes; since then a
  runner start with it fails with error 301.
- Debian 12 lacked the glibc (2.38) the aleph CLI release binary needs.
  Debian 13's cloud image looped in GRUB on Aleph. Growing the root partition
  with `virt-resize` produced an image that never came up, so it is grown in
  place with `growpart`. The published image was booted under QEMU to a
  login prompt before it was uploaded; the build workflow does not do that
  yet.

### One job, then gone

- The launcher asks GitHub for a **just-in-time config**: one runner, one
  job, unable to register another. The guest deletes it as soon as the
  runner has read it. A just-in-time runner gets only the labels it is
  given, so the launcher always adds `self-hosted`, `Linux` and `X64`.
- After the job the VM sends FORGET for its own INSTANCE on behalf of the
  runner wallet and powers off. Measured: the FORGET came 8 seconds after the
  job, and the scheduler showed the allocation gone.
- The poweroff always comes, also when FORGET fails. A TTL timer runs from
  boot, so a VM that never gets a config still powers off.
- `janitor` erases and forgets what is left, and deregisters offline runners
  on GitHub. A failed `up` removes INSTANCEs of its name. Aleph can still
  place one later, once credits free up, which the janitor then catches.

### What Aleph requires, measured

- **The forget key needs `INSTANCE` as well as `FORGET`.** Aleph lets a
  delegate forget only messages it could have created itself; with `FORGET`
  alone the VM's FORGET was rejected. Job code can read the key, so the
  runner VMs belong to a dedicated wallet with a small balance.
- **A day of credits per running VM.** Aleph accepts a new VM only while the
  wallet could pay a day of runtime for every VM it runs. A default runner
  costs about 28,500 credits an hour, so each concurrent runner needs about
  684,000 credits in reserve. Only the time a VM runs is charged.

### Proven on a real workflow

A private repository's backup-and-restore round trip ran on two of these
runners while its hosted minutes were blocked. It started two confidential
VMs, backed up to Filecoin Calibration and restored with a piece-CID check.
Both runner VMs forgot themselves and nothing was left.

### Docs

- Social preview cards for shared links: a site card, and one for the runner
  pages (#194).
- The launcher is the repository CLI (`pnpm relay-button gh-runner`, in
  `scripts/aleph-github-runner.mjs`), used from a checkout. It is not an npm
  binary, and `@le-space/node` does not export its helpers. On npm, the
  `github-runner` profile ships in `@le-space/rootfs` under `reference/`.

## 0.11.0 — a deploy check that checks each transport

The relay probe that decides whether a deployment is healthy only ever
dialed the first address it was given (#187). It probed every address on one
libp2p node, and `dial()` hands back an existing connection to the same peer.
In two real universal-connectivity deploys, IPv4 TCP was dialed in 388 and
465 ms. Everything after it reported success in 0–1 ms over that same TCP
connection: IPv6 TCP, both proxy-wss addresses, both webtransport addresses
and both webrtc-direct addresses. Several of this autumn's relay defects
(#135, #137, #140) lived in exactly the transports that were never tested.

Each address is now judged on its own connection (#188). Connections to the
peer are closed before and after every dial, and the connection that comes
back must run over the transport that was requested. Against 32 registered
addresses, every family that used to report 0–1 ms is now dialed in 220–593
ms over its own transport.

Two things a Node-based probe cannot check get explicit handling instead of
passing by accident:

- **webtransport.** Node has no WebTransport transport. uc-go-peer serves
  `quic-v1` and `quic-v1/webtransport` from the same QUIC listener, so the
  probe dials that port over libp2p QUIC. That proves the port is forwarded
  and the listener answers. It does not exercise HTTP/3 or compare the
  certhash with the served certificate. The result says this in a new `note`
  field.
- **IPv6.** When the probing host has no global IPv6 address, `ip6` and
  `dns6` addresses are reported as not checked and not required, rather than
  failing a deploy because of the runner. `PROBE_IPV6=true|false` overrides
  the detection.

**For consumers:** universal-connectivity's required families
(`relay-probe-policy.json`) are now actually tested. A deploy can fail on a
real defect that used to pass, so the first deploy after upgrading deserves
attention.

Not changed: when a required address dials but then fails its ping, the
result is still `ok: true`, with the failure recorded in `error`.

### One libp2p stack in @le-space/node

`@le-space/node` carried libp2p 2 for the relay probe next to libp2p 3 for
Helia, which it reached through npm aliases (`@le-space/libp2p-*`,
`libp2p-helia`). The probe now runs on libp2p 3, the aliases are gone, and
68 package versions with them (#186, which was merged into a stale branch
and re-landed in #188). multiaddr 13 removed `protoNames()` and
`getPeerId()`. Their replacements match multiaddr 12 on 35 addresses,
including relayed ones. A relay's peer id is derived from its EVM key, and
that derivation is unchanged; a test pins the value computed on the old
stack.

### No React Native in @le-space/node

`@libp2p/webrtc` depends on `react-native-webrtc`, whose `react-native` peer
is not optional, so pnpm installed React Native into a Node deploy tool:
98 package versions, including Metro and Hermes (#185). Node never loads
that code. A `packageExtensions` entry now marks the peer optional.
**Projects that install `@le-space/node` from npm still get React Native**,
because npm installs non-optional peers too. `--legacy-peer-deps` avoids it.

### Dependencies and advisories

- 38 npm advisories closed through override floors, every target inside its
  current major (#184), plus `@libp2p/peer-store` 11 through the stack change.
- All overrides now live in `pnpm-workspace.yaml`. 16 of them used to be
  only in `package.json`, which pnpm 11 no longer reads.
- Four `rustls-webpki` advisories in `attest-wasm` were dismissed as
  not reachable. The flagged copy is pulled in for algorithm constants only,
  and the RA-TLS path uses its own certificate verifier (#183).
- 9 advisories remain, each either without a published fix or needing a
  major bump (`tinypool`, `katex`, `postcss-selector-parser` 6).
- `core`, `node` and `shared-types` no longer carry `"private": true`.
  They are published, and the flag never reached npm.

## 0.10.0 — a confidential VM the browser checks for itself

Relay Button can now start an AMD SEV-SNP confidential VM on Aleph. The person
deploying doesn't have to trust the node operator, a server of ours or GitHub
Actions with the image's passphrase. Their own browser checks the VM against
AMD before anything secret leaves it (#154, #169).

How a start from the widget runs:

1. The browser fetches the network's SNP runtime, checks it against its
   manifest, and **computes the launch measurements for the connected
   wallet**. The INSTANCE message carries them in
   `environment.trusted_execution` and points at an encrypted rootfs.
2. Once the node runs it, the browser opens an RA-TLS connection to the
   guest through an attest relay. The relay forwards TLS records it cannot
   read. The browser verifies the guest's report against AMD's certificate
   chain, the pinned measurements and policy, and a fresh nonce. The
   verifier is aleph-rs's, compiled to WebAssembly.
3. Only then does the wallet sign the unlock. The rootfs passphrase and the
   SSH key carrying the deployment's bootstrap token go to the guest over
   that attested channel.

A failed attestation counts as a failed attempt on that node: the instance is
forgotten and the next node is tried. A node whose chip AMD has no certificate
for is tried last on later starts (#179).

What's new, by package:

- **`@le-space/attest-wasm` (new on npm).** Report verification, the RA-TLS
  client, the owner-signed secret injection and the launch measurement
  computation, all in WASM with pure-Rust crypto. `unlockInstance` and
  `confidentialTrustedExecution` are the two calls the widget makes
  (#170, #171, #173, #175).
- **`@le-space/ui`.** The confidential switch shows only SEV-SNP nodes with a
  recent aleph-vm, quotes the confidential price, and starts a confidential
  VM when the site sets `confidentialStart` (`rootfsItemHash`, `relayUrl`,
  `loadWasm`). It refuses when the site has not set it (#156, #176, #177).
- **The attest relay.** Every orbitdb-relay image serves it at
  `wss://<proxy hostname>/attest`, behind its Caddy. There is no default
  relay: a site names its own. It runs on its own too, see the *Attest relay*
  page (#172, #178).
- **`aleph-vm-deploy` and the reusable workflow.** They get a confidential
  mode: one encrypted image per version, a measured launch, attestation and
  unlock with Aleph's CLI, then the usual setup. A failed start forgets its
  instance. Phase timings show where the time goes (#162–#167).
- **Confidential rootfs.** The measured init chroots into the image and runs
  no systemd. A small systemctl replacement starts the units. Caddy runs as
  `Type=simple` with low ports opened, and the filesystem grows to the
  disk (#162, #177).

Verified on real SEV-SNP nodes:

- The CLI path.
- Debian with Docker and a multi-container web stack in a confidential VM (#159, #160).
- The relay profile.
- A Playwright E2E that deploys from the widget with an injected test wallet,
  attests, unlocks, waits for the relay's registration, and attests once more
  through that relay's own `/attest` (*Aleph Confidential Widget E2E*).

Also in this release:

- **The wallet helpers moved into `@le-space/browser`** (#147).
- **Bootstrap posts are published, awaited and reconciled in one channel**
  (#165).
- **undici 6.28.1** (#152).

Encrypted images are built per version with the operator's passphrase.
Images per visitor are still open (#169).

## 0.9.9 — a site keeps its newest uploads, and lets the rest go

Every static-site publish adds a STORE message, and Aleph bills each one for
as long as it is kept. Nothing ever forgot the old ones. Retention existed,
but it had three problems:

- It matched STOREs on a `ref` that uploads have not carried since the
  authenticated CAR upload.
- It was off unless configured.
- It read a single page of 100 messages.

Measured on 2026-09-17, on the address that publishes the le-space.de sites:
569 STOREs for 13 websites, 557 of them stale, billed at 2,845 credits an
hour. When the credits ran low, `add_car` answered `HTTP 402 Payment
Required`, and a production deploy failed twice. A second address held 342
STOREs for four live sites.

Retention now follows `ALEPH_SITE_NAME` (#144). The runner already records
each upload under `websites[name]`, together with the history of the earlier
ones. From that history retention:

- keeps the newest `ALEPH_SITE_RETENTION_KEEP_COUNT` uploads, three unless
  configured, and forgets the rest in batches of 50
- never forgets an upload that the address's `websites` or `domains`
  aggregate still points to, so a domain whose link job did not run keeps its
  site
- skips uploads Aleph has already forgotten

A failure shows in the step summary and in the new `retention_forgotten`
output instead of failing the publish. `ALEPH_SITE_REF` is ignored, the
action's `site_ref` input is deprecated, and `retention_keep_count` now
defaults to 3.

The first publish after upgrading forgets every older upload of that site
beyond the newest three. Without `ALEPH_SITE_NAME`, retention does nothing.

Also in this release:

- **`ALEPH_SITE_VERIFY=libp2p` (#142).** It checks a published site by
  fetching every block over libp2p into an empty Helia node, instead of
  requesting it from Aleph's HTTP gateway. `ALEPH_SITE_DOMAIN_VERIFY=dnslink`
  checks a linked domain through its `_dnslink` record. `helia` is now a
  dependency of `@le-space/node` and loads when the runner is imported. The
  built packages were installed with npm into an empty prefix, as consumer
  workflows install them, and the runner imported cleanly on Node 22.21.
- **The AutoTLS certificate is checked on the port the listener is bound to
  (#140).** A relay advertises an AutoTLS address only after a TLS handshake
  proves the certificate serves. That loopback handshake dialled the announced
  port, which exists only on the host's NAT, so the address was never
  advertised.
- **The `qs` override is raised to `^6.16.0` (#139)**, past the advisory.

## 0.9.8 — a relay publishes its websocket address the moment it has one

A relay refreshes its bootstrap registration on a timer: once about twenty
minutes after boot, then every six hours. AutoTLS issues the certificate on
its own schedule. Nothing connected the two. A certificate that arrived after
that first refresh sat unpublished for up to six hours.

Measured on the live relay 65.108.233.158: booted 07:02:24, AutoTLS ready
07:04:14, registration refreshed 07:30:27, next refresh 13:36. A relay
deployed three and a half hours earlier had published two webtransport
addresses and one webrtc-direct, and no websocket at all, because it had none
to publish when its turn came.

That set cannot be verified by the thing that consumes it.
`select_compact_multiaddrs` keeps the three best browser-dialable addresses,
ranking proxy wss first, AutoTLS wss second, webtransport and webrtc-direct
after. With neither of the top two ranks available, all three slots go to
transports Node cannot dial, and js-peer's `bootstrap:resolve` — which proves
a peer is alive by connecting to it over a websocket — reports "no
Node-dialable address proved this peer is live" and refuses to bake a list it
could not verify.

Both relay profiles now start their bootstrap refresh from the AutoTLS
refresh's `ExecStartPost`. `--no-block` is not optional: both units are
`Type=oneshot`, and starting one synchronously from inside the other's
`ExecStartPost` deadlocks systemd. `ucan-store` is deliberately untouched —
its AutoTLS unit is a `/bin/true` placeholder and it has no periodic refresh
to trigger.

How thin the margin was: a run at 07:50 discovered six relays and exactly one
of them offered a websocket address that answered. One other had a proxy
address whose host no longer connects. The build that depends on these relays
was passing on the health of a single peer.

## 0.9.7 — the relay's websocket address points at a port that is open

Four of the five address families a uc-go-peer relay announces used the port
Aleph published it on. The AutoTLS websocket used the port the relay binds
inside the guest. Measured on the live relay `65.108.233.158`: 9097 filtered
from the internet, 24013 open, both the same listener — and 9097 was the one
being advertised.

Browsers discard an address they cannot reach, so the published registration
carried no wss entry at all. The `direct-wss` probe family then had nothing to
try, its required probe failed, and `bootstrap:resolve` in js-peer refused to
bake a bootstrap list it could not verify. One wrong port number, and the
build that consumes these relays could not go green.

`uc-go-peer-configure.sh` had translated the port correctly all along. The
address is rewritten a second time by the AutoTLS refresh, which waits for the
certificate, scans the journal for the concrete SNI hostname, and re-emitted
the matched log line verbatim — carrying the internal port back out with it.
It only ever looked right because the log is where the true hostname is.

`orbitdb-relay` reads `EXTERNAL_RELAY_WS_PORT` and raises when it is missing,
which is why its relays have always published a reachable wss address and
uc-go-peer's never did. The two profiles now agree, though uc-go-peer falls
back to the backend port with a line on stderr rather than refusing to boot.

The logic sat inside `main()`, between a `journalctl` call and a `systemctl
restart`, where no test could reach it — which is the reason it survived this
long. It now lives in two pure functions, and three of the six tests covering
them fail against the previous release.

Also: a stale `.pyc` had been committed before `__pycache__` was ignored, so
every published tarball shipped bytecode for a script it no longer matched.

## 0.9.6 — the guest can be asked what it is waiting for

A relay deployed from universal-connectivity sat idle for hours: the relay
process dead, the setup endpoint alive on port 80, and a journal containing
one line — "Started uc-go-peer-bootstrap.service". Nothing else, in five
hours.

That silence is the release. The setup servers had no logging at all, their
HTTP handlers silenced their own, and every failure path swallowed its
exception. So a guest that never found its locator, one whose aggregate query
returned 404, one handed a record it could not use, and one nobody ever asked
to do anything all produced the same empty journal. "The relay VM did not
confirm that it applied the Aleph bootstrap config" was therefore not a
diagnosis — it was the only thing anyone could say. Both `uc-go-peer` and
`orbitdb-relay` now say which of those four states they are in, once per state
rather than every five seconds (#133).

Also in this release, the security overrides that had been stuck on a
conflicting branch since 23 July: esbuild, dompurify, js-yaml,
webpack-dev-server, http-proxy-middleware, brace-expansion, ws and eight more
move to patched versions. The branch was rebuilt rather than merged — its
lockfile had diverged 800 lines against a tree that has since moved through
five releases (#132).

**For universal-connectivity:** this is the version its rootfs builder needs.
It pins `@le-space/node` at 0.9.0, so every image it has built since carries
none of the diagnostics above — including the browser-side ones from 0.9.5.
Raising that pin is what makes the next failed deployment explain itself.

## 0.9.5 — two failures that could not be read, and one that could not be seen

A deployment from universal-connectivity failed on all five compatible CRNs
and said, five times over, `[object Object]`. The nodes were fine — all five
answered `/about/executions/list` with HTTP 200 — and so was the rootfs the
manifest pointed at, and the credit balance. One systemic cause, repeated five
times, and the widget threw the only description of it away:
`new Error(String(error))` on a rejection that was an object rather than an
`Error`, which is what an Aleph or CRN response rejected as `{ code, message }`
is. `describeThrown` now takes the message the thrower meant to send, follows
the `cause` chain to the request that actually failed, and falls back to a
truncated dump rather than to nothing (#127).

Discovery could be blinded by a single record it did not like. The reader
ended with `posts.forEach(assertSupportedRelayBootstrapPost)`, so one legacy
v1 post threw and took the whole page with it. The bootstrap channel is public
and append-only: the offending record belongs to somebody else, nobody can
FORGET it, and every consumer polls the same page — so that would have been a
permanent blackout for all of them. This is the failure aleph-rs hit in
production on 2026-08-30, where a page-strict message iterator left the
scheduler unable to see new v-programs at all; their answer was to yield per
item and carry on, and this is ours. Unusable records are skipped and reported
through `onUnsupportedPost` (#128).

And this release publishes itself. A merged "Cut" already bumps every package
and writes the section these notes come from, but publishing still waited for
somebody to dispatch a workflow and untick a `dry_run` that defaults to true.
Nobody did, twice, for 0.9.4. A push to main now publishes exactly when it
changed the version — under `next` only, because promotion to `latest` has
been gated on manual testing since 0.7.0 and 0.9.2 is the argument for keeping
that gate (#129).

**Before promoting to `latest`:** exercise the relay button in
universal-connectivity's `js-peer` once it is on this version. That app is
still on 0.9.0, which is where the unreadable failure was reported from, and
it is the consumer this release exists for.

## 0.9.4 — the drag nobody could do, and the scope nobody could ask for

0.9.2 shipped a draggable launcher and said so. In the Svelte build it did not
work at all: `initPlacement()` sat behind `await controller.init()`, so
`placement` stayed null for as long as Aleph took to answer the manifest and
instance queries — and `handleDragStart` returns early on a null placement.
Measured in simple-todo: still immovable twenty seconds after the app was
ready, with `pointerdown`, eight `pointermove`s and `pointerup` all arriving at
the button. Placement needs no network; it reads storage and the viewport. It
now runs first.

The React build never had this — it resolves placement in its own effect,
which is also why the defect survived: the two builds disagreed and nothing
compared them.

Also in this release, and the reason the number is 0.9.4 rather than 0.9.3:
`@le-space/aleph-bootstrap` can be scoped by `registrationId` (#121), so a
consumer sees its own registrations rather than the whole channel — its own
erased E2E relays included, which is what left a browser probe wave spending
its stream budget on corpses. That work landed after 0.9.3 had already been
published from this repo, so it has never been on npm. Publishing the set at
0.9.4 is what gets it there and keeps every package on one number.

That is the point of the other half. `RelayButtonDriver` gains
`dragLauncherBy`, `tapLauncherWithWobble` and `launcherBox` (#117), so a
consumer verifies a drag without rebuilding the pointer sequence against
behaviour that is not its own — the ~6 px threshold, the clamping, a storage
that throws. The 0.9.2 notes asked for a manual check before promoting to
`latest`; that check never happened, and it would have failed. This replaces
it with one that runs.

## 0.9.2 — a relay button the user can move out of the way

The launcher and the panel each positioned themselves with hardcoded corner
offsets, so a consumer could not place either (#113). Wrapping the launcher
does not help and the failure is instructive: it is `position: fixed`, so it is
out of flow, so the wrapper collapses to 0×0 — no box to position, none to
drag. That left `:global()` against private class names. On a phone the button
sat on top of content with no way out.

Three additive props: `position` picks a starting corner, `draggable` lets the
user move it, `positionStorageKey` remembers where they put it. Defaults leave
the render unchanged.

The panel now follows the launcher. It was never "above the button" — it was
`bottom: 11.5rem` next to the launcher's `5.8rem`, two constants that happened
to agree, so anything moving one would have separated them. It anchors to the
measured launcher and flips its open direction near an edge.

Patch rather than minor on purpose. It adds exports, but a caret range on a 0.x
version locks the minor, so `^0.9.1` picks up 0.9.2 and would *not* pick up
0.10.0 — shipping the fix as a patch is what gets it to consumers without a
bump PR in each of them.

Also in this release, from the docs audit: a quick start that told readers to
install a build from July, an HTTP surface (`/multiaddrs`, `/describe`) that no
page defined, first reference pages for `@le-space/core` and
`@le-space/browser`, proposals moved out of the reference and into the tracker,
and a `docs:check` CI job that fails when the docs fall behind the code.

**Before promoting to `latest`:** exercise the drag by hand in simple-todo.
The geometry has unit tests, but real pointer input has no harness in this
package.

## 0.9.1 — a cleanup that stops failing on something it never owned

`cleanupRelay` waited for the relay's bootstrap registration to be
deregistered and threw when it was not — a wait that could never succeed
(#103). A relay publishes its own `relay-bootstrap-v2` POST signed with the
*relay's* key, and Aleph honours a FORGET only from the original sender, so
the account running cleanup was never able to forget it. `cleanupRelay` did
not put the registration in its own FORGET either, so even a registration the
account did own stayed unforgotten and the wait stayed unreachable. Erasing
the VM also denies the relay the graceful shutdown in which it would
deregister itself. Every cleanup therefore burned the full timeout and threw.

The sender is now resolved first. A registration this account cannot forget is
skipped with the reason reported, because it is not a cleanup failure and
nothing about it bills; one the account does own is added to the FORGET *and*
waited for, so the wait can succeed. An unreadable sender is skipped and kept
out of the FORGET — an unowned hash makes Aleph reject the whole request,
which would take the INSTANCE cleanup down with it and leave a billing VM.

Downstream this is what kept NiKrause/simple-todo's "Relay button E2E"
permanently red while every functional assertion in it passed: provisioning
and two-browser replication succeeded, and only the teardown reported failure.

Also: the Multiaddresses and Health tabs share one `/multiaddrs` request, so a
single transport failure blanked both and left Chrome's raw "signal is aborted
without reason" on screen, naming neither the timeout nor the far more common
real cause (#102).

**Note for whoever publishes this.** `release-packages` defaults to
`npm_tag: next`, so 0.8.0 and 0.9.0 went out under `next` and the `latest`
dist-tag still points at 0.7.0 — a plain `npm i @le-space/playwright` installs
a version from July. Run `promote-npm-dist-tag` after this release.

## 0.9.0 — CRN discovery without a single point of failure

The deploy path no longer dies with `crns-list.aleph.sh` (#92). When that
service fails or returns nothing, both the Actions and the browser path read
the CRN candidates from the `corechannel` aggregate instead — the on-chain
registry `crns.json` is itself derived from, served by every Aleph API host.
In the browser the outage did not even look like one: the gateway's 502 page
carries no CORS header, so the UI reported a CORS failure.

The aggregate carries no liveness signal, so aggregate-sourced candidates are
probed against `GET /about/executions/list` before they cost a deployment
attempt — partial credit on #83. The browser probe distinguishes a dead node
from a request that never arrived, keeping candidates whose failure is our
own origin's problem.

`crns.json` stays the default: it is the only source carrying `qemu_support`
and free capacity, and defaulting to the aggregate would trade a rare outage
for a permanent rise in failed first attempts. The reasoning, and what would
change it, is written up in
[CRN discovery](docs/docusaurus/docs/reference/crn-discovery.md).

Minor rather than patch because this adds public surface: new exported
functions and types in `@le-space/core` and `@le-space/browser`, a new client
method, a new `crnSource` prop and state field, a new `crn_source` action
input, and a new `DeployPlan` field.

The source is selectable on every surface — `crn_source` /
`ALEPH_VM_CRN_SOURCE` for Actions, the `crnSource` prop for the widget, and
`localStorage.LE_SPACE_CRN_SOURCE` as a runtime switch so the fallback can be
exercised against the real network without a rebuild.

Gated on manual testing of the widget in both consumer repos (simple-todo and
universal-connectivity `js-peer`) against `0.9.0@next` before promotion to
`latest`, same as 0.8.0.

## Shipped: 0.8.0 — deployment addresses on the card

The deployment card gains Multiaddresses and Health tabs (#96): each
deployment shows the addresses its own endpoint reports, grouped by
transport, every row individually copyable. Nothing is ranked — the card
shows what the relay said rather than computing a "best" address, which is
why it is unaffected by the `best.websocket` defect in #93/#94.

`uc-go-peer` now answers `/multiaddrs` and `/describe` through its HTTPS
proxy, making that one path across the libp2p profiles. The React build gains
its first clipboard affordance.

Gated on manual testing of the widget in both consumer repos (simple-todo and
universal-connectivity `js-peer`) against `0.8.0@next` before promotion to
`latest`, same as 0.7.0.

Not covered: `ucan-store`'s address document, and the four data-quality
findings against `orbitdb-relay` listed in #96.

## Shipped: 0.7.0 — Relay Button branding

First release shipping the new brand system (#80): Le-Space palette,
JetBrains Mono/Inter typography, brand-lockup launcher, re-themed Svelte +
React widgets and Docusaurus theme.

Gated on manual testing of the widget in both consumer repos
(simple-todo `main`/`collab01` and universal-connectivity `js-peer`)
against `0.7.0@next` before promotion to `latest`. Also folds in the
`package-version.ts` staleness fix so the docs version badge stays
truthful.

Tracking issue with the full checklist and release flow:
[#81](https://github.com/NiKrause/relay-button/issues/81)

## Shipped

- **0.6.41 / 0.6.42** — fresh-relay browser dialability hardening for
  `orbitdb-relay` and `uc-go-peer` (symmetric certificate gate, registration
  publish retry). See the
  [dialability timeline](docs/docusaurus/docs/reference/relay-dialability-timeline.md)
  and the release notes of
  [v0.6.41](https://github.com/NiKrause/relay-button/releases/tag/v0.6.41) /
  [v0.6.42](https://github.com/NiKrause/relay-button/releases/tag/v0.6.42).
- **0.6.37–0.6.40** — HTTPS-origin deploys via guest config pull over Aleph
  aggregates, no-secrets-over-HTTP guard, browser-dialable-address invariant
  with CRN failover.
