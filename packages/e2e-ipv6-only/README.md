# A browser without IPv4 and the relay

Phones on a mobile network often have no IPv4 of their own. This run puts a
browser in that position and has it dial an orbitdb-relay, to find out whether
a libp2p connection comes about over IPv6 alone.

It needs IPv6, which neither a GitHub runner nor most development machines
have, so the browsers run on an Aleph VM: the `playwright-runner` RootFS with
the runner action's `ipv6_only_browser: true`. That gives two browser servers
on one VM, the usual one and one in a network namespace without IPv4. This
package steers both from wherever it is started; nothing it does itself has
to travel over IPv6.

## What a run does

1. **Proves the cut.** Each browser navigates to four targets that answer
   over one address family only. The run goes on only if the browser without
   IPv4 reaches both IPv6 targets and neither IPv4 target, and the browser
   beside it reaches the IPv4 ones. The second half is what makes a failure
   mean "cut off" and not "target down".
2. **Records the WebRTC candidates** each browser offers. Measured, not
   judged.
3. **Dials each relay address on its own**, from a page that has dialled
   nothing else, and reports how far it got: WebSocket open, handshake,
   identify, ping, reservation. A way in passes only with a reservation.

4. **Has two browsers talk through the relay**, over each way in that passed.
   Both hold a slot on the relay; one dials the other, sends a note and gets
   an answer, first through the relay and then over a direct WebRTC
   connection the relay only introduces. Three pairs: the browser without
   IPv4 dials, the browser without IPv4 is dialled, and two browsers with IPv4
   as control.

The page runs js-libp2p with secure WebSocket, circuit relay and WebRTC. The
run serves it to the browser itself, so nothing is hosted.

## The two ways in

| Way | Address |
| --- | --- |
| Proxy name | `/dns6/<name>.2n6.me/tcp/443/tls/ws/p2p/<peer>` |
| The relay's own address | `/ip6/<address>/tcp/9092/tls/sni/<address with dashes>.<peer>.libp2p.direct/ws/p2p/<peer>` |

A way no address was given for is reported as `not checked`. It does not fail
the run, and it is never shown as passed.

A browser opens `/dns4/<name>/…` and `/dns6/<name>/…` as the same URL and
picks the address family itself. That the proxy name was reached over IPv6
follows from the cut, not from the address. For the relay's own address the
evidence also holds the address the relay saw the browser come from.

When the control browser cannot complete a dial either, the result is
`relay not reachable at all`, so a relay that is down is not read as an IPv6
finding.

## Two browsers

A pair passes when the note and its answer went through the relay. When the
control pair fails as well, the result is `fails with IPv4 too`.

The direct connection is measured, not judged. Both browsers run on one VM, so
they may find a short way to each other that two devices in different networks
do not have. The evidence holds the pair of addresses the connection settled
on and the candidates either side offered; a browser hides its own local
addresses, and those show as `hidden`.

The run hands the dialled browser's peer id to the other one, as an app does
in an invitation. STUN servers are the ones `@libp2p/webrtc` uses when an app
names none.

## Running it

`playwright-runner-live-validation.yml` with `ipv6_only` ticked and
`relay_multiaddrs` filled in deploys the VM, runs this, and erases the VM.
The evidence is in the run's artifact as `ipv6-only.json` and in its summary.

| Variable | Meaning |
| --- | --- |
| `WS_ENDPOINT` | The usual browser server |
| `IPV6_ONLY_WS_ENDPOINT` | The browser server without IPv4 |
| `RUNNER_SECRET` | Bearer credential for both |
| `RELAY_MULTIADDRS` | Addresses to dial, separated by commas |
| `NAMESPACE_EVIDENCE_PATH` | The guest's own measurements, copied into the result |
| `OUTPUT_PATH` | Where the JSON result goes |

## On a phone

`pnpm phone-page` writes `dist/phone.html`, one file that puts the same probe
behind two buttons. It has to be served over https; the docs site carries one at
[/relay-button/phone-test/](https://nikrause.github.io/relay-button/phone-test/),
built by `docs-pages.yml`. The handbook explains it in
[Check a relay from a phone](../../docs/docusaurus/docs/guides/phone-connection-test.md).

- **Test this device**: what the network lets through, which WebRTC addresses
  the browser offers, and how far it gets with each relay address.
- **Test with a second device**: one device waits and shows a code, the other
  opens it. They exchange a note through the relay, then directly.

The relays it dials, in this order:

1. the ones `?relay=<multiaddr>` names, separated by commas;
2. the ones registered on Aleph under the accounts in `src/find-relays.ts`;
3. when Aleph does not answer, the ones it listed while the page was built.
   This happens: an iPhone on a mobile network reached the relay and not
   `api.aleph.im` ([#292](https://github.com/NiKrause/relay-button/pull/292)).

The result can be copied; it names kinds of addresses, not the addresses.

## Tests

`pnpm test` covers how results are judged and which registered relays count.
`pnpm test:browser` runs the page in a real Chromium against a relay on the same
machine: from a socket to a reservation, a note between two browsers, and the
phone page with and without an answer from Aleph. It says nothing about IPv6.

## What a green run does not show

- That an iPhone connects. The browser is Chromium on Linux.
- What a phone on a network with a translator for IPv4 hosts sees. Here there
  is no translator: a name with only an IPv4 record does not resolve to
  anything reachable.
- That two browsers find each other without being told whom to dial. Apps do
  that over a pubsub topic the relay has to be part of.
- That a direct connection comes about between two devices in different
  networks.
