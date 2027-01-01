---
title: Check a relay from a phone
description: Open one page on a phone to see whether its network reaches your relay, over which address, and whether two devices find each other through it.
---

# Check a relay from a phone

A relay can answer on your desk and stay out of reach on a phone: on a mobile
network a phone often has no IPv4 address of its own, and a host an app depends
on may not load there. The
[phone connection test](https://nikrause.github.io/relay-button/phone-test/)
shows where it stops. It is a web page with two buttons, so there is nothing to
install, and it runs the same js-libp2p an app runs in the browser.

Opened as it is, it tests the relays Le Space runs. It looks them up on Aleph,
as an app does.

## Test your own relay

1. Open `https://<name>.2n6.me/multiaddrs`, the
   [address document](../reference/rootfs-contract.md#address-document) of your
   relay.
2. Pick addresses that contain both `/tls/` and `/ws`; the page can dial only
   these. One of each kind is enough: the `2n6.me` name, and the relay's own
   IPv4 and IPv6 address under `libp2p.direct`.
3. Append them to the page's address, separated by commas, and open that link
   on the phone:

   ```text
   https://nikrause.github.io/relay-button/phone-test/?relay=<address>,<address>
   ```

Switch Wi-Fi off first if the mobile network is what you want to know about.

## Read the result

**Test this device** prints one line per check:

| Line | What it tells you |
| --- | --- |
| `IPv4 address written out`, `name with an IPv4 record only`, and the same for IPv6 | What the network lets through. One of the two families missing is normal. If the IPv4 name is reached and the IPv4 address is not, the network translates names only. |
| `api.aleph.im`, `api2.aleph.im`, `api3.aleph.im` | Whether an app can look relays up. One of them is enough for an app on `@le-space/aleph-bootstrap` 0.13.4 or newer. |
| `WebRTC addresses offered` | Fails when the phone learns no address under which others could reach it. A direct connection to a second device is then unlikely. |
| `registered on Aleph` | The relays found, each by the end of its peer ID. If Aleph does not answer, the page says so and tries the relays that ran when it was built. |
| `relay …, proxy name` or `own address over IPv4` / `IPv6` | `connected, reservation granted` means an app can use the relay this way. Otherwise the line names the step that failed. |

The steps of a relay line, in order:

- `websocket`: the network, the name or the certificate. Nothing of libp2p has
  happened yet.
- `handshake`, `identify`, `ping`: something answered, and no working libp2p
  connection came of it. Either it is not the relay with this peer ID, or the
  connection was cut.
- `reservation`: the relay is there and gave the phone no slot, so nobody can
  reach the phone through it.

One way in that works is enough. The relay's own IPv6 address often fails at
`websocket` while the others work: whether it can be reached is up to the
firewall of the node the relay runs on, see
[Raw IPv6 for an orbitdb-relay](../reference/github-action.md#raw-ipv6-for-an-orbitdb-relay).
If the other addresses fail from every network as well, look at the relay: see the [dialability timeline](../reference/relay-dialability-timeline.md)
for a new relay, and [Bring back a relay that came back blank](./relay-recovery.md)
for one that worked before.

## Test two devices with each other

Press **Test with a second device** on one device and open the code it shows on
the other. Put them on different networks: in the same Wi-Fi they may find a
short way to each other that they do not have elsewhere. They exchange a note
twice:

- `other device through the relay`: if this fails, the two cannot meet.
- `other device directly (WebRTC)`: if only this fails, everything they
  exchange has to go through the relay.

## Pass the result on

**Copy the result** copies the lines with the time and the browser's name. It
names kinds of addresses, not the phone's own. To run the checks the page
contacts the relays, Aleph, Cloudflare (`1.1.1.1`, `icanhazip.com`) and
Google's STUN server, and these see the phone's address like any site it opens.

## An example

In December 2026 an app on an iPhone found no relay in a mobile network, while
it worked in Wi-Fi. A test page reached the relay from that phone and network, so
the relay was not the problem: the app's one request to `api.aleph.im`, for the
relay's address, had failed. Since then a lookup goes on to two more hosts
([#292](https://github.com/NiKrause/relay-button/pull/292)).
