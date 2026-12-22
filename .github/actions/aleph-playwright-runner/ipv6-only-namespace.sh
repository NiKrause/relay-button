#!/usr/bin/env bash
# Runs inside the runner guest, as root, after the runner is configured.
#
# Starts a second Playwright browser server in a network namespace that has no
# IPv4 address and no IPv4 route. The run is still steered over IPv4: Caddy
# stays in the guest's own namespace and reaches this server across a veth
# pair, on the path /ipv6-only/.
#
# A firewall rule that drops IPv4 for the browser's user would be shorter, but
# the browser would still see an IPv4 address and offer it as a WebRTC
# candidate. A phone without IPv4 has none to offer.
#
# The namespace gets its IPv6 one of two ways, tried in this order:
#   routed  a second address out of the VM's own range, answered for on the
#           uplink by proxy NDP. The browser has a public address of its own.
#   nat66   a private address, rewritten to the VM's address on the way out.
# Which one worked is written to the evidence file; a run must not pass
# without it.
set -euo pipefail

NS=v6only
HOST_IF=v6o-host
NS_IF=v6o-ns
LINK_PREFIX=fd00:6f6e:6c79::/64
LINK_HOST=fd00:6f6e:6c79::1
LINK_NS=fd00:6f6e:6c79::2
SERVER_PORT=3000
UNIT=playwright-runner-ipv6-only.service
EVIDENCE=/var/lib/playwright-runner/ipv6-only-namespace.json
# Hosts that answer /cdn-cgi/trace with the caller's address, one per family.
TRACE_V6='https://[2606:4700:4700::1111]/cdn-cgi/trace'
TRACE_V4='https://1.1.1.1/cdn-cgi/trace'
# A name with an AAAA record, resolved through the namespace's own resolver.
RESOLVE_NAME=api.aleph.im

# Standard output carries one thing only, the evidence at the very end; what
# any command prints on the way goes to the log.
exec 3>&1 1>&2

log() { printf 'ipv6-only: %s\n' "$*" >&2; }

diagnostics() {
  log 'setup failed; guest state follows'
  {
    ip -6 addr || true
    ip -6 route || true
    ip -6 neigh show proxy || true
    ip netns exec "$NS" ip addr || true
    ip netns exec "$NS" ip -6 route || true
    nft list ruleset || true
    systemctl status --no-pager --full unbound.service "$UNIT" || true
    journalctl --no-pager --lines=60 -u unbound.service -u "$UNIT" || true
  } >&2 2>&1
}
on_exit() {
  local status=$?
  if [ "$status" -ne 0 ]; then diagnostics; fi
}
trap on_exit EXIT

# --- uplink -----------------------------------------------------------------

uplink="$(ip -6 route show default | awk '{for (i = 1; i < NF; i++) if ($i == "dev") {print $(i + 1); exit}}')"
gateway="$(ip -6 route show default | awk '{for (i = 1; i < NF; i++) if ($i == "via") {print $(i + 1); exit}}')"
if [ -z "$uplink" ]; then
  log 'the guest has no IPv6 default route; nothing to build on'
  exit 1
fi
uplink_cidr="$(ip -6 -o addr show dev "$uplink" scope global | awk '$0 !~ /temporary|deprecated|tentative/ {print $4; exit}')"
if [ -z "$uplink_cidr" ]; then
  log "no global IPv6 address on ${uplink}"
  exit 1
fi
log "uplink ${uplink}, address ${uplink_cidr}, gateway ${gateway:-on-link}"

# A second address out of the range the uplink address sits in: the highest
# one that is neither the VM's own nor the gateway. Empty when the range holds
# no spare address (a /127 or /128) and when the prefix is too wide to call a
# range of ours (shorter than /64).
second_address="$(UPLINK_CIDR="$uplink_cidr" GATEWAY="$gateway" node --input-type=module <<'NODE'
const [address, lengthText] = process.env.UPLINK_CIDR.split('/')
const length = Number(lengthText)
const toBigInt = (text) => {
  const [head, tail = ''] = text.split('::')
  const headParts = head ? head.split(':') : []
  const tailParts = tail ? tail.split(':') : []
  const fill = text.includes('::') ? 8 - headParts.length - tailParts.length : 0
  const parts = [...headParts, ...Array(fill).fill('0'), ...tailParts]
  if (parts.length !== 8) throw new Error(`not an IPv6 address: ${text}`)
  return parts.reduce((sum, part) => (sum << 16n) | BigInt(Number.parseInt(part, 16)), 0n)
}
const toText = (value) =>
  Array.from({ length: 8 }, (_, i) => ((value >> BigInt(16 * (7 - i))) & 0xffffn).toString(16)).join(':')
if (length >= 64 && length <= 126) {
  // Never look further than 16 addresses: that is the range a VM is given.
  const span = 1n << BigInt(Math.min(128 - length, 4))
  const own = toBigInt(address)
  const base = own - (own % span)
  const taken = new Set([own, base])
  const gateway = process.env.GATEWAY || ''
  if (gateway && !gateway.startsWith('fe80')) taken.add(toBigInt(gateway))
  for (let candidate = base + span - 1n; candidate > base; candidate--) {
    if (!taken.has(candidate)) {
      process.stdout.write(toText(candidate))
      break
    }
  }
}
NODE
)"
log "second address for the namespace: ${second_address:-none}"

# --- resolver ---------------------------------------------------------------
# Written before the package is installed, so its first start already uses it.

upstream_file=/etc/resolv.conf
if [ -s /run/systemd/resolve/resolv.conf ]; then upstream_file=/run/systemd/resolve/resolv.conf; fi
mapfile -t upstreams < <(awk '$1 == "nameserver" && $2 !~ /^127\./ && $2 != "::1" {print $2}' "$upstream_file")

mkdir -p /etc/unbound/unbound.conf.d "/etc/netns/${NS}"
{
  printf 'server:\n'
  printf '    interface: %s\n' "$LINK_HOST"
  printf '    ip-freebind: yes\n'
  printf '    access-control: %s allow\n' "$LINK_PREFIX"
  if [ -n "$second_address" ]; then printf '    access-control: %s/128 allow\n' "$second_address"; fi
  # Answers are passed on as the guest's own resolver gives them; a forwarder
  # that strips signatures would otherwise turn every name into a failure.
  printf '    module-config: "iterator"\n'
  if [ "${#upstreams[@]}" -gt 0 ]; then
    printf 'forward-zone:\n    name: "."\n'
    for upstream in "${upstreams[@]}"; do printf '    forward-addr: %s\n' "$upstream"; done
  fi
} >/etc/unbound/unbound.conf.d/ipv6-only.conf
printf 'nameserver %s\n' "$LINK_HOST" >"/etc/netns/${NS}/resolv.conf"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends iproute2 nftables unbound >/dev/null

# --- namespace --------------------------------------------------------------

systemctl stop "$UNIT" 2>/dev/null || true
ip netns del "$NS" 2>/dev/null || true
ip link del "$HOST_IF" 2>/dev/null || true
nft delete table ip6 ipv6only 2>/dev/null || true

ip netns add "$NS"
ip link add "$HOST_IF" type veth peer name "$NS_IF"
ip link set "$NS_IF" netns "$NS"
ip addr add "${LINK_HOST}/64" dev "$HOST_IF" nodad
ip link set "$HOST_IF" up
ip -n "$NS" link set lo up
ip -n "$NS" addr add "${LINK_NS}/64" dev "$NS_IF" nodad
ip -n "$NS" link set "$NS_IF" up
ip -n "$NS" -6 route add default via "$LINK_HOST" dev "$NS_IF"

# Forwarding makes the kernel stop listening to router advertisements unless
# the uplink is told to keep doing so; without that the default route expires.
sysctl -q -w "net.ipv6.conf.${uplink}.accept_ra=2"
sysctl -q -w net.ipv6.conf.all.forwarding=1

systemctl restart unbound.service

# The address the outside sees for a request made inside the namespace.
seen_from_outside() {
  ip netns exec "$NS" curl -6 --silent --show-error --max-time 8 "$TRACE_V6" 2>/dev/null | awk -F= '$1 == "ip" {print $2}'
}

mode=''
seen=''
if [ -n "$second_address" ]; then
  ip -n "$NS" addr add "${second_address}/128" dev "$NS_IF" nodad
  ip -6 route replace "${second_address}/128" dev "$HOST_IF"
  sysctl -q -w "net.ipv6.conf.${uplink}.proxy_ndp=1"
  ip -6 neigh replace proxy "$second_address" dev "$uplink"
  for _ in 1 2 3 4; do
    seen="$(seen_from_outside || true)"
    if [ -n "$seen" ]; then mode=routed; break; fi
    sleep 3
  done
  if [ -z "$mode" ]; then
    log "no answer from ${second_address}; falling back to address rewriting"
    ip -6 neigh del proxy "$second_address" dev "$uplink" 2>/dev/null || true
    ip -6 route del "${second_address}/128" dev "$HOST_IF" 2>/dev/null || true
    ip -n "$NS" addr del "${second_address}/128" dev "$NS_IF" 2>/dev/null || true
  fi
fi
if [ -z "$mode" ]; then
  nft add table ip6 ipv6only
  nft 'add chain ip6 ipv6only postrouting { type nat hook postrouting priority 100 ; }'
  nft add rule ip6 ipv6only postrouting ip6 saddr "$LINK_PREFIX" oifname "$uplink" masquerade
  for _ in 1 2 3 4; do
    seen="$(seen_from_outside || true)"
    if [ -n "$seen" ]; then mode=nat66; break; fi
    sleep 3
  done
fi
if [ -z "$mode" ]; then
  log 'the namespace reaches nothing over IPv6, by its own address or by rewriting'
  exit 1
fi
log "IPv6 out of the namespace works (${mode}); the outside sees ${seen}"

# --- prove the cut, from the shell ------------------------------------------
# The browser repeats this from inside a page; this is the same statement
# without a browser in the way.

ipv4_addresses="$(ip -n "$NS" -4 -o addr show scope global | awk '{print $4}' | paste -sd, -)"
ipv4_routes="$(ip -n "$NS" -4 route show | paste -sd';' -)"
if [ -n "$ipv4_addresses" ] || [ -n "$ipv4_routes" ]; then
  log "the namespace has IPv4 after all: addresses [${ipv4_addresses}] routes [${ipv4_routes}]"
  exit 1
fi
if ip netns exec "$NS" curl -4 --silent --max-time 6 --output /dev/null "$TRACE_V4"; then
  log 'a request to an IPv4 address succeeded from inside the namespace'
  exit 1
fi
# The same request from the guest's own namespace has to work, or the failure
# above says nothing about the cut.
if curl -4 --silent --max-time 10 --output /dev/null "$TRACE_V4"; then ipv4_control=reachable; else ipv4_control=unreachable; fi

resolved="$(ip netns exec "$NS" env LINK_HOST="$LINK_HOST" RESOLVE_NAME="$RESOLVE_NAME" node --input-type=module <<'NODE' || true
import { Resolver } from 'node:dns/promises'
const resolver = new Resolver({ timeout: 4000, tries: 2 })
resolver.setServers([process.env.LINK_HOST])
const answers = await resolver.resolve6(process.env.RESOLVE_NAME)
process.stdout.write(answers[0] ?? '')
NODE
)"
if [ -z "$resolved" ]; then
  log "the namespace's resolver did not answer for ${RESOLVE_NAME}"
  exit 1
fi

# --- browser server ---------------------------------------------------------

ip_bin="$(command -v ip)"
setpriv_bin="$(command -v setpriv)"
cat >"/etc/systemd/system/${UNIT}" <<UNIT_FILE
[Unit]
Description=Playwright 1.61.1 browser server without IPv4
After=network-online.target unbound.service playwright-runner.service

[Service]
Type=simple
Environment=PLAYWRIGHT_BROWSERS_PATH=/opt/playwright-browsers
Environment=HOME=/var/lib/playwright-runner
WorkingDirectory=/opt/playwright-runner
ExecStart=${ip_bin} netns exec ${NS} ${setpriv_bin} --reuid=playwright-runner --regid=playwright-runner --init-groups --no-new-privs /opt/playwright-runner/node_modules/.bin/playwright run-server --host ${LINK_NS} --port ${SERVER_PORT}
Restart=on-failure
RestartSec=2
StandardOutput=journal
StandardError=journal
UNIT_FILE
systemctl daemon-reload
systemctl restart "$UNIT"

listening=false
for _ in $(seq 1 20); do
  if curl --silent --max-time 3 --output /dev/null "http://[${LINK_NS}]:${SERVER_PORT}/"; then listening=true; break; fi
  sleep 1
done
if [ "$listening" != true ]; then
  log 'the browser server inside the namespace did not start listening'
  exit 1
fi

# --- evidence ---------------------------------------------------------------

MODE="$mode" UPLINK="$uplink" UPLINK_CIDR="$uplink_cidr" GATEWAY="$gateway" \
  SECOND_ADDRESS="$second_address" SEEN="$seen" IPV4_CONTROL="$ipv4_control" \
  RESOLVE_NAME="$RESOLVE_NAME" RESOLVED="$resolved" LINK_HOST="$LINK_HOST" \
  NS_ADDRESSES="$(ip -n "$NS" -6 -o addr show scope global | awk '{print $4}' | paste -sd, -)" \
  EVIDENCE="$EVIDENCE" node --input-type=module >&3 <<'NODE'
import { writeFile } from 'node:fs/promises'
const env = process.env
const evidence = {
  mode: env.MODE,
  uplink: { interface: env.UPLINK, address: env.UPLINK_CIDR, gateway: env.GATEWAY || null },
  namespace: {
    ipv6Addresses: env.NS_ADDRESSES.split(',').filter(Boolean),
    ownPublicAddress: env.MODE === 'routed' ? env.SECOND_ADDRESS : null,
    ipv4Addresses: [],
    ipv4Routes: [],
  },
  shellChecks: {
    ipv6AddressSeenFromOutside: env.SEEN,
    ipv4RequestFromNamespace: 'failed',
    ipv4RequestFromGuest: env.IPV4_CONTROL,
    resolver: env.LINK_HOST,
    resolvedName: env.RESOLVE_NAME,
    resolvedTo: env.RESOLVED,
  },
}
await writeFile(env.EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
process.stdout.write(`${JSON.stringify(evidence)}\n`)
NODE
log "evidence written to ${EVIDENCE}"
