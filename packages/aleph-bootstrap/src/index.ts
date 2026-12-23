import { bootstrap } from "@libp2p/bootstrap";
import { keccak256, recoverMessageAddress, stringToHex } from "viem";
import { peerIdFromString } from "@libp2p/peer-id";
import { multiaddr } from "@multiformats/multiaddr";

export const DEFAULT_ALEPH_API_HOST = "https://api.aleph.im";
/**
 * The API hosts a lookup asks, in this order. They hold the same messages;
 * `api3` is a node of its own, the other two share a backend.
 */
export const DEFAULT_ALEPH_API_HOSTS: readonly string[] = [
  DEFAULT_ALEPH_API_HOST,
  "https://api2.aleph.im",
  "https://api3.aleph.im",
];
/** A host silent for this long gets company: the next one is asked beside it. */
export const DEFAULT_ALEPH_HEDGE_AFTER_MS = 4_000;
/** A host is given up after this long. */
export const DEFAULT_ALEPH_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_ALEPH_BOOTSTRAP_CHANNEL = "simple-todo";
export const DEFAULT_ALEPH_BOOTSTRAP_REF = "simple-todo-bootstrap";
export const DEFAULT_ALEPH_BOOTSTRAP_POST_TYPE = "relay-bootstrap-v2";
export const DEFAULT_BOOTSTRAP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BOOTSTRAP_PAGINATION = 50;
export const DEFAULT_BOOTSTRAP_MAX_PAGES = 5;
export const DEFAULT_BOOTSTRAP_COMPACT_MULTIADDR_LIMIT = 3;
export const DEFAULT_BOOTSTRAP_SERVER_MULTIADDR_LIMIT = 2;
export const RELAY_BOOTSTRAP_SIGNATURE_SCHEME = "personal_sign";

/**
 * An optional field of a signed payload, as it was recorded.
 *
 * `null` and "left out" mean the same thing to a reader, but they are two
 * different signed texts: `{"version":null}` is not `{}`. The guest refresh
 * scripts sign with Python's `json.dumps`, which writes an unset field as
 * `null`; the helpers in this file sign with `JSON.stringify`, which leaves an
 * `undefined` one out. A reader has to hand back whichever it was given, or
 * the signature recovers somebody else's address.
 */
export type SignedOptional<T> = T | null | undefined;

export interface RelayBootstrapAuthorizationPayload {
  ownerAddress: string;
  publisherAddress: string;
  peerId: string;
  registrationId?: SignedOptional<string>;
  profile?: SignedOptional<string>;
  version?: SignedOptional<string>;
  instanceItemHash?: SignedOptional<string>;
  issuedAt: number;
  expiresAt?: SignedOptional<number>;
}

export interface RelayBootstrapAuthorizationRecord {
  scheme: string;
  payload: RelayBootstrapAuthorizationPayload;
  signature: string;
}

export interface RelayBootstrapProofPayload {
  peerId: string;
  multiaddrs?: string[];
  browserMultiaddrs?: string[];
  multiaddrsHash?: SignedOptional<string>;
  browserMultiaddrsHash?: SignedOptional<string>;
  registrationId?: SignedOptional<string>;
  profile?: SignedOptional<string>;
  version?: SignedOptional<string>;
  updatedAt: number;
}

export interface RelayBootstrapProofRecord {
  scheme: string;
  payload: RelayBootstrapProofPayload;
  signature: string;
}

export interface RelayBootstrapVerificationResult {
  ok: boolean;
  errors: string[];
}

export type RelayBootstrapProofSigner = (
  address: string,
  payload: string,
) => Promise<string>;

export interface RelayBootstrapContent {
  peerId: string;
  multiaddrs: string[];
  browserMultiaddrs?: string[];
  registrationId?: string;
  profile?: string;
  version?: string;
  ownerAddress?: string;
  publisherAddress?: string;
  authorization?: RelayBootstrapAuthorizationRecord;
  relayProof?: RelayBootstrapProofRecord;
  updatedAt: number;
}

export interface RelayBootstrapPostContent {
  type: string;
  address: string;
  ref?: string;
  content: RelayBootstrapContent;
  time: number;
}

export interface RelayBootstrapPostRecord {
  hash: string | null;
  itemHash: string | null;
  address: string | null;
  ref: string | null;
  type: string | null;
  time: number | null;
  content: RelayBootstrapContent | null;
}

/** Which Aleph API hosts to ask, and how long to wait for each. */
export interface AlephRequestOptions {
  /** Ask this host and no other. */
  apiHost?: string;
  /**
   * The hosts to ask, in order: the next one when a host cannot be reached,
   * answers 408, 429 or 5xx, or stays silent for `hedgeAfterMs`. Ignored when
   * `apiHost` is given. Default {@link DEFAULT_ALEPH_API_HOSTS}. A page with a
   * Content-Security-Policy has to allow each of them in `connect-src`.
   */
  apiHosts?: readonly string[];
  /** Default 4 s. */
  hedgeAfterMs?: number;
  /** For each host, its answer read to the end. Default 30 s. */
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
}

/** An answer from Aleph: any status but 408, 429 and 5xx, which count as no answer. */
export interface AlephJsonResponse<T = unknown> {
  /** The host that answered. */
  host: string;
  ok: boolean;
  status: number;
  /** The parsed answer; `null` when it is not `ok`. */
  body: T | null;
}

export interface DiscoverAlephBootstrapOptions extends AlephRequestOptions {
  channel?: string;
  ref?: string;
  page?: number;
  pagination?: number;
  maxPages?: number;
  maxAgeMs?: number;
  compactMultiaddrLimit?: number;
  browserDialableOnly?: boolean;
  /**
   * Keep plaintext `/ws` relays in a browser-dialable result. Defaults to
   * false so an https page never receives an address the browser will block as
   * mixed content. Set it for consumers that dial from node or a plain-http
   * origin.
   */
  allowInsecureWebSockets?: boolean;
  requireDualKeyAttestation?: boolean;
  verifyDualKeyAttestation?: boolean;
  /**
   * The owner address or addresses the caller trusts. A registration then
   * counts only when its dual-key attestation verifies and the address
   * recovered from the signature of its owner authorization is one of these.
   * The `ownerAddress` field alone does not make a record count.
   *
   * Naming owners requires the attestation and its verification, whatever
   * `requireDualKeyAttestation` and `verifyDualKeyAttestation` say. Addresses
   * are compared without regard to letter case.
   *
   * An entry that is not an EVM address (`0x` and 40 hex digits) is skipped,
   * and nothing throws. An empty list, or a list with no valid address,
   * counts as not set: it restricts nothing, and every owner is accepted as
   * without the option. {@link alephBootstrapDiscovery} says so in its log.
   */
  trustedOwnerAddresses?: string | readonly string[];
  /**
   * Restrict discovery to registrations published under this relay profile
   * (e.g. `"orbitdb-relay"`). Multiple relay implementations register in the
   * same Aleph channel; without this scope a consumer would pick up relays it
   * cannot use (an orbitdb app connecting to a `uc-go-peer` relay never gets a
   * shared circuit → `candidates: 0`). Accepts a single profile or a list.
   * When omitted, posts of every profile are returned (previous behaviour).
   */
  profile?: string | readonly string[];
  /**
   * Restrict discovery further, to the registrations published under this id
   * (e.g. `"relay:orbitdb-relay:orbitdb-relay"`). A deployed relay registers as
   * `relay:<profile>:<name>:<instance hash>`, a new hash with every deploy, so
   * an id also matches itself followed by `:` and a suffix; another name never
   * does (`…:orbitdb-relay-e2e-1` is not `…:orbitdb-relay`). Profile is not fine enough:
   * an E2E run's throwaway relays register under the same profile as the
   * production one, and a registration outlives the machine it describes. Use
   * this for anything that bakes addresses into a build or dials them on
   * start; omit it to see the whole channel.
   */
  registrationId?: string | readonly string[];
  /**
   * Called for each record discovery had to skip. Optional, and the default of
   * doing nothing is deliberate — a skipped record is not an error for the
   * consumer — but a consumer whose relay went missing wants to see this.
   */
  onUnsupportedPost?: (skipped: { hash: string | null | undefined; reason: string }) => void;
}

export interface FilterPublicMultiaddrsOptions {
  browserDialableOnly?: boolean;
  requirePeerId?: boolean;
  /**
   * Keep plaintext `/ws` addresses in the browser-dialable set. Defaults to
   * false: a page served over https cannot open a `ws://` socket, the browser
   * blocks it as mixed content, so a plaintext relay is dead weight in a
   * browser bootstrap list. Publishers pass true — a relay should still
   * announce the plaintext port it really serves, for node peers that can use
   * it.
   */
  allowInsecureWebSockets?: boolean;
}

export interface CreateRelayBootstrapPostOptions {
  sender: string;
  peerId: string;
  multiaddrs: string[];
  browserMultiaddrs?: string[];
  registrationId?: string;
  ref?: string;
  channel?: string;
  profile?: string;
  version?: string;
  ownerAddress?: string;
  publisherAddress?: string;
  authorization?: RelayBootstrapAuthorizationRecord;
  relayProof?: RelayBootstrapProofRecord;
  compactMultiaddrLimit?: number;
  /** See {@link selectServerDialableRelayBootstrapMultiaddrs}. Default 2; 0 lists none. */
  serverMultiaddrLimit?: number;
  now?: number;
  hasher: (payload: string) => Promise<string> | string;
}

export type RelayBootstrapTrustMode = "wallet-signed" | "dual-key-attested";

/**
 * The exact text the owner signed. Key order is fixed here because the
 * registry does not keep it; `null` versus "left out" is taken from the
 * payload, because `JSON.stringify` writes the first and drops the second.
 */
function serializeOwnerAuthorizationPayload(
  payload: RelayBootstrapAuthorizationPayload,
): string {
  return JSON.stringify({
    ownerAddress: payload.ownerAddress,
    publisherAddress: payload.publisherAddress,
    peerId: payload.peerId,
    registrationId: payload.registrationId,
    profile: payload.profile,
    version: payload.version,
    instanceItemHash: payload.instanceItemHash,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
  });
}

/** The exact text the publisher signed; see the owner serializer above. */
function serializeRelayProofPayload(
  payload: RelayBootstrapProofPayload,
): string {
  return JSON.stringify({
    peerId: payload.peerId,
    multiaddrs: payload.multiaddrs
      ? dedupeMultiaddrs(payload.multiaddrs)
      : undefined,
    browserMultiaddrs: payload.browserMultiaddrs
      ? dedupeMultiaddrs(payload.browserMultiaddrs)
      : undefined,
    multiaddrsHash: payload.multiaddrsHash,
    browserMultiaddrsHash: payload.browserMultiaddrsHash,
    registrationId: payload.registrationId,
    profile: payload.profile,
    version: payload.version,
    updatedAt: payload.updatedAt,
  });
}

export function relayBootstrapMultiaddrsHash(addrs: readonly string[]): string {
  return keccak256(stringToHex(JSON.stringify(dedupeMultiaddrs(addrs))));
}

function browserMultiaddrPreference(addr: string): number {
  const normalized = addr.toLowerCase();
  if (normalized.includes("/tcp/443/tls/ws/")) return 0;
  if (normalized.includes("/tls/ws/")) return 1;
  if (normalized.includes("/webtransport/")) return 2;
  if (normalized.includes("/webrtc-direct/")) return 3;
  if (normalized.includes("/ws")) return 4;
  return 5;
}

function browserMultiaddrTransport(addr: string): string {
  const normalized = addr.toLowerCase();
  if (normalized.includes("/webtransport/")) return "webtransport";
  if (normalized.includes("/webrtc-direct/")) return "webrtc";
  if (normalized.includes("/ws") || normalized.includes("/wss"))
    return "websocket";
  return "other";
}

/**
 * Publish-side helper: pick the browser addresses a relay announces to the
 * registry. A browser dials every address it is given, so the list is kept to
 * the best few per transport. Plaintext `/ws` is kept here on purpose — announcing the port the relay
 * really serves is honest, and node peers can dial it. Browsers filter it out
 * again on the read side, where the https origin makes it undialable.
 */
export function selectCompactRelayBootstrapMultiaddrs(
  addrs: readonly string[],
  limit = DEFAULT_BOOTSTRAP_COMPACT_MULTIADDR_LIMIT,
): string[] {
  const entries = filterPublicMultiaddrs(addrs, {
    browserDialableOnly: true,
    allowInsecureWebSockets: true,
  }).map((addr, index) => ({
    addr,
    index,
    transport: browserMultiaddrTransport(addr),
  }));

  entries.sort((left, right) => {
    const preference =
      browserMultiaddrPreference(left.addr) -
      browserMultiaddrPreference(right.addr);
    return preference !== 0 ? preference : left.index - right.index;
  });

  const perTransportLimit = Math.max(1, Math.floor(limit));
  const selectedByTransport = new Map<string, number>();
  const result: string[] = [];

  for (const entry of entries) {
    const selected = selectedByTransport.get(entry.transport) ?? 0;
    if (selected >= perTransportLimit) continue;

    selectedByTransport.set(entry.transport, selected + 1);
    result.push(entry.addr);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Server addresses
//
// The rule below is written twice, here and in the orbitdb-relay guest's
// orbitdb-relay-bootstrap-refresh.py, and both are run over one table of
// addresses in the tests (test/server-addresses.json). Change them together.
//
// A server address is exactly
//   /ip4/<ip>/tcp/<port>/p2p/<peer id>   or   /ip4/<ip>/udp/<port>/quic-v1/p2p/<peer id>
// (or the same with /ip6/), where
// - the IP is a literal in its usual spelling: four decimal numbers 0-255
//   without leading zeros, or eight groups of one to four hex digits with at
//   most one `::`; no zone, no embedded IPv4;
// - the IP is public: not in one of the ranges listed below;
// - the port is 1-65535 in ASCII digits without a leading zero;
// - the peer ID is letters and digits;
// - the address is taken as it is: nothing is stripped, so white space or any
//   other character before or after the form makes it no server address.
// Plain TCP and QUIC are the two kinds a browser cannot dial, so a server
// address never reaches a browser reader, whatever options it reads with.
// ---------------------------------------------------------------------------

/** IPv4 ranges that are not public, as [first octets..., prefix length]. */
const NON_PUBLIC_IPV4_RANGES: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [0, 0, 0, 0, 8], // this network
  [10, 0, 0, 0, 8], // private
  [100, 64, 0, 0, 10], // shared address space
  [127, 0, 0, 0, 8], // loopback
  [169, 254, 0, 0, 16], // link-local
  [172, 16, 0, 0, 12], // private
  [192, 0, 0, 0, 24], // protocol assignments
  [192, 0, 2, 0, 24], // documentation
  [192, 88, 99, 0, 24], // 6to4 relay anycast
  [192, 168, 0, 0, 16], // private
  [198, 18, 0, 0, 15], // benchmarking
  [198, 51, 100, 0, 24], // documentation
  [203, 0, 113, 0, 24], // documentation
  [224, 0, 0, 0, 3], // multicast, reserved, broadcast
];

/**
 * IPv6: public is global unicast, 2000::/3, without these ranges inside it,
 * as [first group, second group, prefix length].
 */
const NON_PUBLIC_IPV6_RANGES: ReadonlyArray<readonly [number, number, number]> = [
  [0x2001, 0x0000, 23], // protocol assignments, Teredo among them
  [0x2001, 0x0db8, 32], // documentation
  [0x2002, 0x0000, 16], // 6to4
  [0x3fff, 0x0000, 20], // documentation
];

function parseIpv4Literal(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function parseIpv6Literal(ip: string): number[] | null {
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (half: string): number[] | null => {
    if (half === "") return [];
    const groups: number[] = [];
    for (const group of half.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const head = groupsOf(halves[0]);
  const tail = halves.length === 2 ? groupsOf(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function isPublicIpLiteral(family: string, ip: string): boolean {
  if (family === "ip4") {
    const octets = parseIpv4Literal(ip);
    if (!octets) return false;
    const value =
      octets[0] * 2 ** 24 + octets[1] * 2 ** 16 + octets[2] * 2 ** 8 + octets[3];
    return !NON_PUBLIC_IPV4_RANGES.some(([a, b, c, d, prefix]) => {
      const size = 2 ** (32 - prefix);
      const start = a * 2 ** 24 + b * 2 ** 16 + c * 2 ** 8 + d;
      return value >= start && value < start + size;
    });
  }
  if (family === "ip6") {
    const groups = parseIpv6Literal(ip);
    if (!groups) return false;
    if (groups[0] < 0x2000 || groups[0] > 0x3fff) return false;
    const value = groups[0] * 2 ** 16 + groups[1];
    return !NON_PUBLIC_IPV6_RANGES.some(([first, second, prefix]) => {
      const size = 2 ** (32 - prefix);
      const start = first * 2 ** 16 + second;
      return value >= start && value < start + size;
    });
  }
  return false;
}

function isPortNumber(port: string): boolean {
  return /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535;
}

/** The kinds of server address, in the order a registration lists them. */
const SERVER_MULTIADDR_KINDS = ["tcp", "quic-v1"] as const;

/** 0 for plain TCP, 1 for QUIC, `null` for anything else. */
function serverMultiaddrKind(addr: string): number | null {
  const parts = addr.split("/");
  if (parts[0] !== "") return null;
  let kind: number;
  if (parts.length === 7 && parts[3] === "tcp" && parts[5] === "p2p") {
    kind = 0;
  } else if (
    parts.length === 8 &&
    parts[3] === "udp" &&
    parts[5] === "quic-v1" &&
    parts[6] === "p2p"
  ) {
    kind = 1;
  } else {
    return null;
  }
  if (!isPublicIpLiteral(parts[1], parts[2])) return null;
  if (!isPortNumber(parts[4])) return null;
  if (!/^[A-Za-z0-9]+$/.test(parts[parts.length - 1])) return null;
  return kind;
}

/**
 * Whether this is an address a registration lists for servers: a public IP,
 * then plain TCP or QUIC, then the peer ID, and nothing else. No host names,
 * no TLS, and none of the transports a browser dials (WebSocket, WebRTC
 * direct, WebTransport). orbitdb-relay dials such addresses for the
 * registrations it reads to find other relays.
 */
export function isServerDialableMultiaddr(addr: string): boolean {
  return serverMultiaddrKind(addr) != null;
}

/**
 * Publish-side helper: the addresses of a relay that a server can dial by IP,
 * at most `limit` (default 2: plain TCP and QUIC where the relay has both; a
 * relay without a QUIC address lists TCP only). One address of each kind is
 * taken, TCP before QUIC, before a second of either kind; within a kind the
 * order of `addrs` decides. A registration lists them beside the browser
 * addresses of {@link selectCompactRelayBootstrapMultiaddrs}, never in place
 * of one, and no browser reader receives them.
 */
export function selectServerDialableRelayBootstrapMultiaddrs(
  addrs: readonly string[],
  limit = DEFAULT_BOOTSTRAP_SERVER_MULTIADDR_LIMIT,
): string[] {
  const seenOfKind = new Array<number>(SERVER_MULTIADDR_KINDS.length).fill(0);
  const ranked: { addr: string; nth: number; kind: number; index: number }[] = [];
  // Nothing is stripped: an address with anything before or after the exact
  // form is not a server address. Equal addresses count once.
  [...new Set(addrs)].forEach((addr, index) => {
    const kind = typeof addr === "string" ? serverMultiaddrKind(addr) : null;
    if (kind == null) return;
    ranked.push({ addr, nth: seenOfKind[kind], kind, index });
    seenOfKind[kind] += 1;
  });
  return ranked
    .sort(
      (left, right) =>
        left.nth - right.nth || left.kind - right.kind || left.index - right.index,
    )
    .slice(0, Math.max(0, Math.floor(limit)))
    .map((entry) => entry.addr);
}

/**
 * What a registration lists: the compact browser addresses, then the server
 * addresses, which are taken from `multiaddrs`. The post content and the relay
 * proof both take their list from here, so the proof always covers what is
 * published.
 */
function selectPublishedRelayBootstrapMultiaddrs(args: {
  multiaddrs: readonly string[];
  browserMultiaddrs?: readonly string[];
  compactMultiaddrLimit?: number;
  serverMultiaddrLimit?: number;
}): string[] {
  const fullMultiaddrs = filterPublicMultiaddrs(args.multiaddrs);
  const fullBrowserMultiaddrs = args.browserMultiaddrs
    ? filterPublicMultiaddrs(args.browserMultiaddrs, {
        browserDialableOnly: true,
        allowInsecureWebSockets: true,
      })
    : [];
  const browserSelected = selectCompactRelayBootstrapMultiaddrs(
    fullBrowserMultiaddrs.length > 0 ? fullBrowserMultiaddrs : fullMultiaddrs,
    args.compactMultiaddrLimit,
  );
  if (browserSelected.length === 0) return [];
  return [
    ...browserSelected,
    ...selectServerDialableRelayBootstrapMultiaddrs(
      args.multiaddrs,
      args.serverMultiaddrLimit,
    ),
  ];
}

async function recoverAddressForSignature(
  payload: string,
  signature: string,
): Promise<string> {
  return recoverMessageAddress({
    message: payload,
    signature: signature as `0x${string}`,
  });
}

type AlephPostsResponse = {
  posts?: unknown[];
};

function asTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Read an optional field of a signed payload without changing what was signed.
 *
 * Folding a recorded `null` into `undefined` looked harmless and made every
 * registration the guest refresh scripts publish unverifiable: they sign
 * `"version":null`, the reader rebuilt the text without the field, and the
 * proof recovered a different address. Measured on 2026-11-20, when discovery
 * returned one production relay of three for exactly this reason.
 */
function asSignedOptionalString(value: unknown): SignedOptional<string> {
  if (value === null) return null;
  return asTrimmedString(value) ?? undefined;
}

function asSignedOptionalNumber(value: unknown): SignedOptional<number> {
  if (value === null) return null;
  return asNumber(value) ?? undefined;
}

/** `null` and "left out" are one value once the signature has been checked. */
function sameOptional(left: unknown, right: unknown): boolean {
  return (left ?? undefined) === (right ?? undefined);
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}

function normalizeAddress(address: string): string {
  return address.trim().toLowerCase();
}

function normalizeSignature(signature: string): string {
  const trimmed = signature.trim();
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

function splitMultiaddr(addr: string): string[] {
  return addr.split("/").filter(Boolean);
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }

  if (parts[0] === 10) return true;
  if (parts[0] === 127) return true;
  if (parts[0] === 0) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;

  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  return (
    normalized === "::1" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb")
  );
}

function isLocalHostname(host: string): boolean {
  const normalized = normalizeHost(host);
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local")
  );
}

function hasPeerId(addr: string): boolean {
  return splitMultiaddr(addr).includes("p2p");
}

/**
 * Whether a WebSocket multiaddr terminates TLS, i.e. whether it maps to a
 * `wss://` URL rather than a `ws://` one. `/wss` is the legacy spelling of
 * `/tls/ws`; `/tls/sni/<host>/ws` is the form the relay announces when Caddy
 * fronts it. A bare `/ws` is plaintext.
 */
function isSecureWebSocketMultiaddr(addr: string): boolean {
  const parts = splitMultiaddr(addr.toLowerCase());
  if (parts.includes("wss")) return true;
  const wsIndex = parts.indexOf("ws");
  return wsIndex > 0 && parts.lastIndexOf("tls", wsIndex) >= 0;
}

function isWebSocketMultiaddr(addr: string): boolean {
  const parts = splitMultiaddr(addr.toLowerCase());
  return parts.includes("ws") || parts.includes("wss");
}

export function isBrowserDialableMultiaddr(
  addr: string,
  options: Pick<FilterPublicMultiaddrsOptions, "allowInsecureWebSockets"> = {},
): boolean {
  const normalized = addr.toLowerCase();
  if (
    normalized.includes("/webtransport") ||
    normalized.includes("/webrtc-direct")
  ) {
    return normalized.includes("/certhash/");
  }
  if (!isWebSocketMultiaddr(addr)) return false;
  return (
    (options.allowInsecureWebSockets ?? false) ||
    isSecureWebSocketMultiaddr(addr)
  );
}

export function dedupeMultiaddrs(addrs: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const value of addrs) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }

  return result;
}

export function isPublicMultiaddr(addr: string): boolean {
  const parts = splitMultiaddr(addr);
  for (let index = 0; index < parts.length; index += 1) {
    const protocol = parts[index];
    const value = parts[index + 1];

    if (protocol === "ip4" && value) {
      return !isPrivateIpv4(value);
    }
    if (protocol === "ip6" && value) {
      return !isPrivateIpv6(value);
    }
    if (
      (protocol === "dns4" || protocol === "dns6" || protocol === "dnsaddr") &&
      value
    ) {
      return !isLocalHostname(value);
    }
  }

  return false;
}

export function filterPublicMultiaddrs(
  addrs: readonly string[],
  options: FilterPublicMultiaddrsOptions = {},
): string[] {
  return dedupeMultiaddrs(addrs).filter((addr) => {
    if (!isPublicMultiaddr(addr)) return false;
    if (options.requirePeerId !== false && !hasPeerId(addr)) return false;
    if (
      options.browserDialableOnly &&
      !isBrowserDialableMultiaddr(addr, {
        allowInsecureWebSockets: options.allowInsecureWebSockets,
      })
    ) {
      return false;
    }
    return true;
  });
}

function normalizeRelayBootstrapContent(
  value: unknown,
): RelayBootstrapContent | null {
  if (!value || typeof value !== "object") return null;
  const content = value as Record<string, unknown>;
  const peerId = asTrimmedString(content.peerId);
  const updatedAt = asNumber(content.updatedAt);
  if (!peerId || updatedAt == null) return null;

  const multiaddrs = Array.isArray(content.multiaddrs)
    ? content.multiaddrs.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  const browserMultiaddrs = Array.isArray(content.browserMultiaddrs)
    ? content.browserMultiaddrs.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : undefined;

  return {
    peerId,
    multiaddrs: dedupeMultiaddrs(multiaddrs),
    browserMultiaddrs: browserMultiaddrs
      ? dedupeMultiaddrs(browserMultiaddrs)
      : undefined,
    registrationId: asTrimmedString(content.registrationId) ?? undefined,
    profile: asTrimmedString(content.profile) ?? undefined,
    version: asTrimmedString(content.version) ?? undefined,
    ownerAddress: asTrimmedString(content.ownerAddress) ?? undefined,
    publisherAddress: asTrimmedString(content.publisherAddress) ?? undefined,
    authorization:
      normalizeRelayBootstrapAuthorizationRecord(content.authorization) ??
      undefined,
    relayProof:
      normalizeRelayBootstrapProofRecord(content.relayProof) ?? undefined,
    updatedAt,
  };
}

function normalizeRelayBootstrapAuthorizationPayload(
  value: unknown,
): RelayBootstrapAuthorizationPayload | null {
  if (!value || typeof value !== "object") return null;
  const payload = value as Record<string, unknown>;
  const ownerAddress = asTrimmedString(payload.ownerAddress);
  const publisherAddress = asTrimmedString(payload.publisherAddress);
  const peerId = asTrimmedString(payload.peerId);
  const issuedAt = asNumber(payload.issuedAt);
  const expiresAt = asSignedOptionalNumber(payload.expiresAt);
  if (!ownerAddress || !publisherAddress || !peerId || issuedAt == null) {
    return null;
  }

  return {
    ownerAddress,
    publisherAddress,
    peerId,
    registrationId: asSignedOptionalString(payload.registrationId),
    profile: asSignedOptionalString(payload.profile),
    version: asSignedOptionalString(payload.version),
    instanceItemHash: asSignedOptionalString(payload.instanceItemHash),
    issuedAt,
    expiresAt,
  };
}

function normalizeRelayBootstrapAuthorizationRecord(
  value: unknown,
): RelayBootstrapAuthorizationRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const scheme = asTrimmedString(record.scheme);
  const signature = asTrimmedString(record.signature);
  const payload = normalizeRelayBootstrapAuthorizationPayload(record.payload);
  if (!scheme || !signature || !payload) return null;
  return { scheme, signature, payload };
}

function normalizeRelayBootstrapProofPayload(
  value: unknown,
): RelayBootstrapProofPayload | null {
  if (!value || typeof value !== "object") return null;
  const payload = value as Record<string, unknown>;
  const peerId = asTrimmedString(payload.peerId);
  const updatedAt = asNumber(payload.updatedAt);
  if (!peerId || updatedAt == null) return null;
  const multiaddrs = Array.isArray(payload.multiaddrs)
    ? payload.multiaddrs.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  const browserMultiaddrs = Array.isArray(payload.browserMultiaddrs)
    ? payload.browserMultiaddrs.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : undefined;

  return {
    peerId,
    multiaddrs:
      multiaddrs.length > 0 ? dedupeMultiaddrs(multiaddrs) : undefined,
    browserMultiaddrs: browserMultiaddrs
      ? dedupeMultiaddrs(browserMultiaddrs)
      : undefined,
    multiaddrsHash: asSignedOptionalString(payload.multiaddrsHash),
    browserMultiaddrsHash: asSignedOptionalString(
      payload.browserMultiaddrsHash,
    ),
    registrationId: asSignedOptionalString(payload.registrationId),
    profile: asSignedOptionalString(payload.profile),
    version: asSignedOptionalString(payload.version),
    updatedAt,
  };
}

function normalizeRelayBootstrapProofRecord(
  value: unknown,
): RelayBootstrapProofRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const scheme = asTrimmedString(record.scheme);
  const signature = asTrimmedString(record.signature);
  const payload = normalizeRelayBootstrapProofPayload(record.payload);
  if (!scheme || !signature || !payload) return null;
  return { scheme, signature, payload };
}

function normalizeRelayBootstrapPostRecord(
  value: unknown,
): RelayBootstrapPostRecord | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Record<string, unknown>;
  return {
    hash: asTrimmedString(entry.hash),
    itemHash: asTrimmedString(entry.item_hash),
    address: asTrimmedString(entry.address),
    ref: asTrimmedString(entry.ref),
    type: asTrimmedString(entry.type),
    time: asNumber(entry.time),
    content: normalizeRelayBootstrapContent(entry.content),
  };
}

export function buildRelayBootstrapPostContent(args: {
  sender: string;
  peerId: string;
  multiaddrs: string[];
  browserMultiaddrs?: string[];
  registrationId?: string;
  ref?: string;
  profile?: string;
  version?: string;
  ownerAddress?: string;
  publisherAddress?: string;
  authorization?: RelayBootstrapAuthorizationRecord;
  relayProof?: RelayBootstrapProofRecord;
  compactMultiaddrLimit?: number;
  serverMultiaddrLimit?: number;
  now?: number;
}): RelayBootstrapPostContent {
  const now = args.now ?? Date.now() / 1000;
  const updatedAt = args.now ?? Date.now();
  const compactMultiaddrs = selectPublishedRelayBootstrapMultiaddrs(args);

  return {
    type: DEFAULT_ALEPH_BOOTSTRAP_POST_TYPE,
    address: args.sender,
    ...(args.ref ? { ref: args.ref } : {}),
    content: {
      peerId: args.peerId,
      multiaddrs: compactMultiaddrs,
      browserMultiaddrs: undefined,
      registrationId: args.registrationId,
      profile: args.profile,
      version: args.version,
      ownerAddress: args.ownerAddress,
      publisherAddress: args.publisherAddress,
      authorization: args.authorization,
      relayProof: args.relayProof,
      updatedAt: Math.round(updatedAt),
    },
    time: now,
  };
}

export async function createRelayBootstrapPost(
  args: CreateRelayBootstrapPostOptions,
): Promise<{
  channel: string;
  sender: string;
  chain: "ETH";
  type: "POST";
  time: number;
  item_type: "inline";
  item_content: string;
  item_hash: string;
}> {
  const nowMillis = args.now ?? Date.now();
  const nowSeconds = nowMillis / 1000;
  const itemContent = buildRelayBootstrapPostContent({
    sender: args.sender,
    peerId: args.peerId,
    multiaddrs: args.multiaddrs,
    browserMultiaddrs: args.browserMultiaddrs,
    registrationId: args.registrationId,
    ref: args.ref ?? DEFAULT_ALEPH_BOOTSTRAP_REF,
    profile: args.profile,
    version: args.version,
    ownerAddress: args.ownerAddress,
    publisherAddress: args.publisherAddress,
    authorization: args.authorization,
    relayProof: args.relayProof,
    compactMultiaddrLimit: args.compactMultiaddrLimit,
    serverMultiaddrLimit: args.serverMultiaddrLimit,
    now: nowMillis,
  });
  itemContent.time = nowSeconds;
  const serialized = JSON.stringify(itemContent);
  const itemHash = await args.hasher(serialized);

  return {
    channel: args.channel ?? DEFAULT_ALEPH_BOOTSTRAP_CHANNEL,
    sender: args.sender,
    chain: "ETH",
    type: "POST",
    time: nowSeconds,
    item_type: "inline",
    item_content: serialized,
    item_hash: itemHash,
  };
}

export function relayBootstrapTrustMode(
  content: RelayBootstrapContent | null | undefined,
): RelayBootstrapTrustMode {
  if (
    content?.authorization &&
    content?.relayProof &&
    content.authorization.payload.publisherAddress &&
    content.relayProof.payload.peerId
  ) {
    return "dual-key-attested";
  }
  return "wallet-signed";
}

export async function signRelayBootstrapAuthorization(args: {
  ownerAddress: string;
  publisherAddress: string;
  peerId: string;
  registrationId?: string;
  profile?: string;
  version?: string;
  instanceItemHash?: string;
  issuedAt?: number;
  expiresAt?: number;
  signer: RelayBootstrapProofSigner;
}): Promise<RelayBootstrapAuthorizationRecord> {
  const payload: RelayBootstrapAuthorizationPayload = {
    ownerAddress: args.ownerAddress,
    publisherAddress: args.publisherAddress,
    peerId: args.peerId,
    registrationId: args.registrationId,
    profile: args.profile,
    version: args.version,
    instanceItemHash: args.instanceItemHash,
    issuedAt: args.issuedAt ?? Date.now(),
    expiresAt: args.expiresAt,
  };
  const serialized = serializeOwnerAuthorizationPayload(payload);
  const signature = await args.signer(args.ownerAddress, serialized);

  return {
    scheme: RELAY_BOOTSTRAP_SIGNATURE_SCHEME,
    payload,
    signature: normalizeSignature(signature),
  };
}

export async function signRelayBootstrapProof(args: {
  publisherAddress: string;
  peerId: string;
  multiaddrs: string[];
  browserMultiaddrs?: string[];
  registrationId?: string;
  profile?: string;
  version?: string;
  updatedAt?: number;
  compactMultiaddrLimit?: number;
  serverMultiaddrLimit?: number;
  signer: RelayBootstrapProofSigner;
}): Promise<RelayBootstrapProofRecord> {
  const compactMultiaddrs = selectPublishedRelayBootstrapMultiaddrs(args);
  const payload: RelayBootstrapProofPayload = {
    peerId: args.peerId,
    multiaddrs: undefined,
    browserMultiaddrs: undefined,
    multiaddrsHash: relayBootstrapMultiaddrsHash(compactMultiaddrs),
    registrationId: args.registrationId,
    profile: args.profile,
    version: args.version,
    updatedAt: args.updatedAt ?? Date.now(),
  };
  const serialized = serializeRelayProofPayload(payload);
  const signature = await args.signer(args.publisherAddress, serialized);

  return {
    scheme: RELAY_BOOTSTRAP_SIGNATURE_SCHEME,
    payload,
    signature: normalizeSignature(signature),
  };
}

/**
 * The trusted owners a caller named, read leniently: entries that are not EVM
 * addresses are skipped and counted. `owners` is `null` when the option is
 * not set, and also when no valid address is left, so an empty list restricts
 * nothing.
 */
function readTrustedOwnerAddresses(
  value: unknown,
): { owners: Set<string> | null; given: number; skipped: number } {
  if (value == null) return { owners: null, given: 0, skipped: 0 };
  const entries: unknown[] = Array.isArray(value) ? value : [value];
  const owners = new Set<string>();
  let skipped = 0;
  for (const entry of entries) {
    const address = typeof entry === "string" ? normalizeAddress(entry) : "";
    if (/^0x[0-9a-f]{40}$/.test(address)) owners.add(address);
    else skipped += 1;
  }
  return {
    owners: owners.size > 0 ? owners : null,
    given: entries.length,
    skipped,
  };
}

function normalizeTrustedOwnerAddresses(value: unknown): Set<string> | null {
  return readTrustedOwnerAddresses(value).owners;
}

/**
 * The address that signed an owner authorization, recovered from its
 * signature, or `null` when there is none to recover. This is who the owner
 * is; the `ownerAddress` fields only say who it is meant to be.
 */
export async function recoverRelayBootstrapOwnerAddress(
  authorization: RelayBootstrapAuthorizationRecord | null | undefined,
): Promise<string | null> {
  if (!authorization) return null;
  if (authorization.scheme !== RELAY_BOOTSTRAP_SIGNATURE_SCHEME) return null;
  try {
    return await recoverAddressForSignature(
      serializeOwnerAuthorizationPayload(authorization.payload),
      authorization.signature,
    );
  } catch {
    return null;
  }
}

export async function verifyRelayBootstrapAuthorization(
  authorization: RelayBootstrapAuthorizationRecord | null | undefined,
  options: { now?: number } = {},
): Promise<RelayBootstrapVerificationResult> {
  const { errors } = await checkRelayBootstrapAuthorization(authorization, options);
  return { ok: errors.length === 0, errors };
}

/**
 * The checks of {@link verifyRelayBootstrapAuthorization}, with the address
 * its one signature recovery found, so a caller that needs the owner does not
 * recover it a second time.
 */
async function checkRelayBootstrapAuthorization(
  authorization: RelayBootstrapAuthorizationRecord | null | undefined,
  options: { now?: number } = {},
): Promise<{ errors: string[]; recovered: string | null }> {
  const errors: string[] = [];
  let recovered: string | null = null;
  if (!authorization) {
    errors.push("Missing owner authorization.");
    return { errors, recovered };
  }

  if (authorization.scheme !== RELAY_BOOTSTRAP_SIGNATURE_SCHEME) {
    errors.push(
      `Unsupported owner authorization scheme: ${authorization.scheme}`,
    );
    return { errors, recovered };
  }

  const payload = authorization.payload;
  const serialized = serializeOwnerAuthorizationPayload(payload);
  try {
    recovered = await recoverAddressForSignature(
      serialized,
      authorization.signature,
    );
    if (
      normalizeAddress(recovered) !== normalizeAddress(payload.ownerAddress)
    ) {
      errors.push(
        "Owner authorization signature does not recover the owner address.",
      );
    }
  } catch (error) {
    errors.push(
      `Owner authorization signature could not be recovered: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const now = options.now ?? Date.now();
  if (payload.expiresAt != null && now > payload.expiresAt) {
    errors.push("Owner authorization has expired.");
  }

  return { errors, recovered };
}

export async function verifyRelayBootstrapProof(
  proof: RelayBootstrapProofRecord | null | undefined,
  options: {
    expectedPublisherAddress?: string;
    expectedPeerId?: string;
  } = {},
): Promise<RelayBootstrapVerificationResult> {
  const errors: string[] = [];
  if (!proof) {
    errors.push("Missing relay proof.");
    return { ok: false, errors };
  }

  if (proof.scheme !== RELAY_BOOTSTRAP_SIGNATURE_SCHEME) {
    errors.push(`Unsupported relay proof scheme: ${proof.scheme}`);
    return { ok: false, errors };
  }

  const payload = proof.payload;
  const serialized = serializeRelayProofPayload(payload);
  try {
    const recovered = await recoverAddressForSignature(
      serialized,
      proof.signature,
    );

    if (
      options.expectedPublisherAddress &&
      normalizeAddress(recovered) !==
        normalizeAddress(options.expectedPublisherAddress)
    ) {
      errors.push(
        "Relay proof signature does not recover the expected publisher address.",
      );
    }
  } catch (error) {
    errors.push(
      `Relay proof signature could not be recovered: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (options.expectedPeerId && payload.peerId !== options.expectedPeerId) {
    errors.push("Relay proof peer ID does not match the expected peer ID.");
  }

  return { ok: errors.length === 0, errors };
}

/**
 * The instance a registration id names: the item hash it ends in
 * (`relay:<profile>:<name>:<64 hex digits>`), in lower case. An item hash
 * anywhere else in the id is not the instance.
 */
function registrationInstanceItemHash(
  registrationId: string | null | undefined,
): string | null {
  const match = /(?:^|:)([0-9a-fA-F]{64})$/.exec(registrationId ?? "");
  return match ? match[1].toLowerCase() : null;
}

/**
 * Verify a dual-key record: the owner authorization, the relay proof, and
 * that both describe this content. With `trustedOwnerAddresses`, the address
 * recovered from the authorization signature must also be one of them.
 */
export async function verifyRelayBootstrapDualKeyContent(
  content: RelayBootstrapContent | null | undefined,
  options: {
    now?: number;
    trustedOwnerAddresses?: string | readonly string[];
  } = {},
): Promise<RelayBootstrapVerificationResult> {
  const errors: string[] = [];
  const trustedOwners = normalizeTrustedOwnerAddresses(
    options.trustedOwnerAddresses,
  );
  if (!content) {
    errors.push("Missing relay bootstrap content.");
    return { ok: false, errors };
  }

  // With trusted owners named, a record whose authorization names another
  // owner cannot pass, whatever its signatures say. It is turned away here,
  // before any signature is recovered: on an open list most records are of
  // that kind, and recovery is the expensive part.
  const untrusted = "Owner authorization is not signed by a trusted owner.";
  if (trustedOwners) {
    const claimed = content.authorization?.payload.ownerAddress;
    if (!claimed || !trustedOwners.has(normalizeAddress(claimed))) {
      return { ok: false, errors: [untrusted] };
    }
  }

  const authorization = await checkRelayBootstrapAuthorization(
    content.authorization,
    options,
  );
  errors.push(...authorization.errors);
  // The owner is who signed: the address recovered above, once.
  if (
    trustedOwners &&
    !(
      authorization.recovered &&
      trustedOwners.has(normalizeAddress(authorization.recovered))
    )
  ) {
    // Nothing the relay proof says can change this; it is not recovered.
    errors.push(untrusted);
    return { ok: false, errors };
  }

  const expectedPublisherAddress =
    content.publisherAddress ??
    content.authorization?.payload.publisherAddress ??
    undefined;
  const proof = await verifyRelayBootstrapProof(content.relayProof, {
    expectedPublisherAddress,
    expectedPeerId: content.peerId,
  });
  errors.push(...proof.errors);

  if (content.ownerAddress && content.authorization) {
    if (
      normalizeAddress(content.ownerAddress) !==
      normalizeAddress(content.authorization.payload.ownerAddress)
    ) {
      errors.push(
        "Content ownerAddress does not match the owner authorization payload.",
      );
    }
  }

  if (expectedPublisherAddress && content.authorization) {
    if (
      normalizeAddress(expectedPublisherAddress) !==
      normalizeAddress(content.authorization.payload.publisherAddress)
    ) {
      errors.push(
        "Content publisherAddress does not match the owner authorization payload.",
      );
    }
  }

  if (
    content.authorization &&
    content.authorization.payload.peerId !== content.peerId
  ) {
    errors.push(
      "Owner authorization peer ID does not match the bootstrap content peer ID.",
    );
  }

  // An authorization is for the registration it names. Whatever of
  // registration, profile and instance it carries has to be that of this
  // content; one that carries none of them is for the publisher and peer ID
  // alone, as before. The version is not compared: a relay keeps its
  // authorization across upgrades.
  const authorized = content.authorization?.payload;
  if (authorized) {
    if (
      authorized.registrationId != null &&
      authorized.registrationId !== content.registrationId
    ) {
      errors.push(
        "Owner authorization registrationId does not match the bootstrap content.",
      );
    }
    if (authorized.profile != null && authorized.profile !== content.profile) {
      errors.push(
        "Owner authorization profile does not match the bootstrap content.",
      );
    }
    if (
      authorized.instanceItemHash != null &&
      authorized.instanceItemHash.toLowerCase() !==
        registrationInstanceItemHash(content.registrationId)
    ) {
      errors.push(
        "Owner authorization instanceItemHash does not match the registration of the bootstrap content.",
      );
    }
  }

  const proofPayload = content.relayProof?.payload;
  if (proofPayload) {
    // The content is not part of the signed text, so its own `null`s are
    // still folded away on read; compare by meaning, not by spelling.
    if (!sameOptional(proofPayload.registrationId, content.registrationId)) {
      errors.push(
        "Relay proof registrationId does not match the bootstrap content.",
      );
    }
    if (!sameOptional(proofPayload.profile, content.profile)) {
      errors.push("Relay proof profile does not match the bootstrap content.");
    }
    if (!sameOptional(proofPayload.version, content.version)) {
      errors.push("Relay proof version does not match the bootstrap content.");
    }
    if (proofPayload.updatedAt !== content.updatedAt) {
      errors.push(
        "Relay proof updatedAt does not match the bootstrap content.",
      );
    }
    if (proofPayload.multiaddrsHash) {
      if (
        proofPayload.multiaddrsHash !==
        relayBootstrapMultiaddrsHash(content.multiaddrs)
      ) {
        errors.push(
          "Relay proof multiaddrs hash does not match the bootstrap content.",
        );
      }
    } else if (
      JSON.stringify(dedupeMultiaddrs(proofPayload.multiaddrs ?? [])) !==
      JSON.stringify(dedupeMultiaddrs(content.multiaddrs))
    ) {
      errors.push("Relay proof multiaddrs do not match the bootstrap content.");
    }
    if (proofPayload.browserMultiaddrsHash) {
      if (
        proofPayload.browserMultiaddrsHash !==
        relayBootstrapMultiaddrsHash(content.browserMultiaddrs ?? [])
      ) {
        errors.push(
          "Relay proof browserMultiaddrs hash does not match the bootstrap content.",
        );
      }
    } else if (proofPayload.browserMultiaddrs || content.browserMultiaddrs) {
      if (
        JSON.stringify(
          dedupeMultiaddrs(proofPayload.browserMultiaddrs ?? []),
        ) !== JSON.stringify(dedupeMultiaddrs(content.browserMultiaddrs ?? []))
      ) {
        errors.push(
          "Relay proof browserMultiaddrs do not match the bootstrap content.",
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function alephHosts(options: AlephRequestOptions): readonly string[] {
  if (options.apiHost) return [options.apiHost];
  return options.apiHosts?.length ? options.apiHosts : DEFAULT_ALEPH_API_HOSTS;
}

/**
 * GET a path of Aleph's API as JSON, from the first host that answers.
 *
 * One host is not enough on every network: an iPhone on a mobile network could
 * not load `api.aleph.im` and so knew no relay, while it reached the relay
 * itself. A host that fails is followed by the next at once. One that stays
 * silent keeps its request, and the next is asked beside it, so a slow network
 * is not cut off. The first answer wins and ends the other requests.
 *
 * An answer such as 404 is an answer, and is returned. Rejects when no host
 * answered: with the error itself for a single host, else with an
 * `AggregateError` that holds one per host.
 */
export async function fetchAlephJson<T = unknown>(
  path: string,
  options: AlephRequestOptions = {},
): Promise<AlephJsonResponse<T>> {
  const fetchImpl = options.fetch ?? globalThis.fetch?.bind(globalThis);
  if (typeof fetchImpl !== "function") {
    throw new Error("A fetch implementation is required to query Aleph.");
  }
  const hosts = alephHosts(options);
  const hedgeAfterMs = options.hedgeAfterMs ?? DEFAULT_ALEPH_HEDGE_AFTER_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_ALEPH_REQUEST_TIMEOUT_MS;

  async function ask(host: string, controller: AbortController): Promise<AlephJsonResponse<T>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`${host} did not answer within ${requestTimeoutMs} ms`);
        reject(error);
        controller.abort(error);
      }, requestTimeoutMs);
    });
    const answered = (async () => {
      const response = await fetchImpl(new URL(path, host).toString(), {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        throw new Error(`${host} answered ${response.status}`);
      }
      const body = response.ok ? ((await response.json()) as T) : null;
      return { host, ok: response.ok, status: response.status, body };
    })();
    try {
      return await Promise.race([answered, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  return new Promise((resolve, reject) => {
    const errors: unknown[] = [];
    const controllers: AbortController[] = [];
    let hedge: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const askNext = (): void => {
      clearTimeout(hedge);
      const index = controllers.length;
      if (settled || index >= hosts.length) return;
      const controller = new AbortController();
      controllers.push(controller);
      if (index + 1 < hosts.length) hedge = setTimeout(askNext, hedgeAfterMs);
      ask(hosts[index], controller).then(
        (answer) => {
          if (settled) return;
          settled = true;
          clearTimeout(hedge);
          for (const other of controllers) if (other !== controller) other.abort();
          resolve(answer);
        },
        (error) => {
          if (settled) return;
          errors[index] = error;
          if (Object.keys(errors).length === hosts.length) {
            settled = true;
            reject(
              hosts.length === 1
                ? error
                : new AggregateError(errors, `No Aleph API host answered: ${errors.map(String).join("; ")}`),
            );
            return;
          }
          askNext();
        },
      );
    };
    askNext();
  });
}

export async function fetchAlephBootstrapPosts(
  options: DiscoverAlephBootstrapOptions = {},
): Promise<RelayBootstrapPostRecord[]> {
  return (await fetchAlephBootstrapPage(options)).posts;
}

/** One page of the list, and the host it came from. */
async function fetchAlephBootstrapPage(
  options: DiscoverAlephBootstrapOptions,
): Promise<{ host: string; posts: RelayBootstrapPostRecord[] }> {
  const query = new URLSearchParams({
    channels: options.channel ?? DEFAULT_ALEPH_BOOTSTRAP_CHANNEL,
    refs: options.ref ?? DEFAULT_ALEPH_BOOTSTRAP_REF,
    types: DEFAULT_ALEPH_BOOTSTRAP_POST_TYPE,
    pagination: String(options.pagination ?? DEFAULT_BOOTSTRAP_PAGINATION),
    page: String(options.page ?? 1),
  });
  const { host, ok, status, body } = await fetchAlephJson<AlephPostsResponse>(
    `/api/v0/posts.json?${query}`,
    options,
  );
  if (!ok) {
    throw new Error(`Aleph bootstrap post lookup failed: ${status}`);
  }

  const posts = (body?.posts ?? [])
    .map((entry) => normalizeRelayBootstrapPostRecord(entry))
    .filter((entry): entry is RelayBootstrapPostRecord => entry != null)
    .sort((left, right) => compareRelayBootstrapPostRecency(right, left));

  return { host, posts: usableRelayBootstrapPosts(posts, options.onUnsupportedPost) };
}

/**
 * Why this post cannot be used, or `null` if it can.
 *
 * This used to throw, and one record of the wrong type took the whole page
 * with it. The channel is public and append-only: anybody with an ETH key can
 * publish into it, nobody can FORGET somebody else's post, and every consumer
 * polls the same page. So a single legacy record — not ours, not removable —
 * would blind discovery for everyone, permanently.
 *
 * The Rust client learned this the same way and changed the same shape: after
 * a production incident on 2026-08-30, `get_messages_iterator` was page-strict
 * and one message the validator rejected failed every poll, leaving the
 * scheduler unable to see new v-programs at all (aleph-im/aleph-rs#386). The
 * answer there was to yield per message and carry on; the answer here is to
 * skip the record and say which one it was.
 */
export function unsupportedRelayBootstrapReason(
  post: RelayBootstrapPostRecord,
): string | null {
  if (post.type === "relay-bootstrap") {
    return "legacy relay-bootstrap record; only relay-bootstrap-v2 is supported";
  }
  if (post.type && post.type !== DEFAULT_ALEPH_BOOTSTRAP_POST_TYPE) {
    return `unsupported post type ${post.type}; expected ${DEFAULT_ALEPH_BOOTSTRAP_POST_TYPE}`;
  }
  return null;
}

/**
 * Drop what cannot be used, and report it rather than swallowing it.
 *
 * Silence would be the other way to get this wrong: a consumer whose relay
 * vanished from discovery deserves to know a record was skipped, not to watch
 * an empty list and guess.
 */
function usableRelayBootstrapPosts(
  posts: readonly RelayBootstrapPostRecord[],
  onUnsupportedPost?: (skipped: { hash: string | null | undefined; reason: string }) => void,
): RelayBootstrapPostRecord[] {
  return posts.filter((post) => {
    const reason = unsupportedRelayBootstrapReason(post);
    if (!reason) return true;
    onUnsupportedPost?.({ hash: post.itemHash ?? post.hash, reason });
    return false;
  });
}

function compareRelayBootstrapPostRecency(
  left: RelayBootstrapPostRecord,
  right: RelayBootstrapPostRecord,
): number {
  const leftUpdatedAt = left.content?.updatedAt ?? 0;
  const rightUpdatedAt = right.content?.updatedAt ?? 0;
  if (leftUpdatedAt !== rightUpdatedAt) return leftUpdatedAt - rightUpdatedAt;

  const leftTime = left.time ?? 0;
  const rightTime = right.time ?? 0;
  return leftTime - rightTime;
}

function relayBootstrapRecordIdentity(
  post: RelayBootstrapPostRecord,
): string | null {
  const content = post.content;
  if (!content) return null;
  if (content.registrationId) return `registration:${content.registrationId}`;
  if (post.address) return `sender:${normalizeAddress(post.address)}`;
  return content.peerId ? `peer:${content.peerId}` : null;
}

/**
 * The newest current record of each registration, unchecked: what the channel
 * says now, for a dashboard or for a publisher looking at its own records.
 * Discovery does not choose this way; see
 * {@link selectTrustedRelayBootstrapPosts}.
 */
export function selectCurrentRelayBootstrapPosts(
  posts: readonly RelayBootstrapPostRecord[],
  options: Pick<DiscoverAlephBootstrapOptions, "maxAgeMs" | "onUnsupportedPost"> & {
    now?: number;
  } = {},
): RelayBootstrapPostRecord[] {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_BOOTSTRAP_MAX_AGE_MS;
  const now = options.now ?? Date.now();
  const selected = new Map<string, RelayBootstrapPostRecord>();

  for (const post of usableRelayBootstrapPosts(posts, options.onUnsupportedPost)) {
    const content = post.content;
    if (!content) continue;
    if (now - content.updatedAt > maxAgeMs) continue;

    const identity = relayBootstrapRecordIdentity(post);
    if (!identity) continue;

    const previous = selected.get(identity);
    if (!previous || compareRelayBootstrapPostRecency(post, previous) > 0) {
      selected.set(identity, post);
    }
  }

  return [...selected.values()].sort((left, right) =>
    compareRelayBootstrapPostRecency(right, left),
  );
}

/**
 * Keep only posts whose registration profile matches the requested profile(s).
 * A missing/empty filter is a no-op so existing callers are unaffected.
 */
export function filterRelayBootstrapPostsByProfile(
  posts: readonly RelayBootstrapPostRecord[],
  profile?: string | readonly string[],
): RelayBootstrapPostRecord[] {
  const wanted = (typeof profile === "string" ? [profile] : (profile ?? []))
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (wanted.length === 0) return [...posts];
  const allowed = new Set(wanted);
  return posts.filter(
    (post) => post.content != null && allowed.has(String(post.content.profile)),
  );
}

/**
 * Keep only the registrations a consumer published for itself.
 *
 * Profile is not fine enough. Every ephemeral relay an E2E run starts
 * registers under the same profile as the production one - as
 * `relay:<profile>:<name>-e2e-*` - and a registration outlives the machine it
 * describes, because guests self-publish with generated keys and no remaining
 * key can FORGET the post. So the channel accumulates registrations that are
 * indistinguishable from the real one by profile alone, and were alive when
 * they were written.
 *
 * Measured downstream: a browser probe wave against that list exhausted its
 * outbound stream budget on dead addresses and wrote off the one healthy relay
 * along with the corpses, leaving both browsers with nothing to dial.
 *
 * A deployed relay registers as `relay:<profile>:<name>:<instance hash>`
 * (`createRelayBootstrapRegistrationId`), and every deploy brings a new hash.
 * So a wanted id matches the registration of that id and of that id followed
 * by `:<suffix>`: `relay:orbitdb-relay:orbitdb-relay` finds the production
 * relay whatever instance it runs on, and never `relay:orbitdb-relay:
 * orbitdb-relay-e2e-1:…` or `relay:orbitdb-relay:smoke-orbitdb-relay-1:…`.
 *
 * Omitting the scope returns every registration, which is the previous
 * behaviour and the right default for a consumer that wants to see the channel
 * rather than its own corner of it.
 */
export function filterRelayBootstrapPostsByRegistration(
  posts: readonly RelayBootstrapPostRecord[],
  registrationId?: string | readonly string[],
): RelayBootstrapPostRecord[] {
  const wanted = (
    typeof registrationId === "string" ? [registrationId] : (registrationId ?? [])
  )
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (wanted.length === 0) return [...posts];
  return posts.filter((post) => {
    const registrationId = post.content?.registrationId;
    if (typeof registrationId !== "string") return false;
    return wanted.some(
      (id) => registrationId === id || registrationId.startsWith(`${id}:`),
    );
  });
}

type RelayBootstrapTrustOptions = Pick<
  DiscoverAlephBootstrapOptions,
  | "requireDualKeyAttestation"
  | "verifyDualKeyAttestation"
  | "trustedOwnerAddresses"
>;

/**
 * The trust checks a caller asked for, as one test of a single record.
 * Naming trusted owners requires the attestation and its verification.
 */
function relayBootstrapTrustCheck(
  options: RelayBootstrapTrustOptions = {},
  verdicts?: RelayBootstrapVerdicts,
): (post: RelayBootstrapPostRecord) => Promise<boolean> {
  const check = uncachedRelayBootstrapTrustCheck(options);
  if (!verdicts) return check;
  return (post) => {
    let verdict = verdicts.get(post);
    if (!verdict) {
      verdict = check(post);
      verdicts.set(post, verdict);
    }
    return verdict;
  };
}

/**
 * What the trust check said about each record, kept for one read of the list:
 * discovery looks at the collected records again after every page, and a
 * record is checked once however often it is looked at.
 */
type RelayBootstrapVerdicts = WeakMap<RelayBootstrapPostRecord, Promise<boolean>>;

function uncachedRelayBootstrapTrustCheck(
  options: RelayBootstrapTrustOptions = {},
): (post: RelayBootstrapPostRecord) => Promise<boolean> {
  const trustedOwners = normalizeTrustedOwnerAddresses(
    options.trustedOwnerAddresses,
  );
  const requireDualKeyAttestation =
    trustedOwners != null || (options.requireDualKeyAttestation ?? false);
  const verifyDualKeyAttestation =
    trustedOwners != null || (options.verifyDualKeyAttestation ?? true);
  const trustedOwnerAddresses = trustedOwners ? [...trustedOwners] : undefined;

  return async (post) => {
    const content = post.content;
    if (!content) return false;
    if (relayBootstrapTrustMode(content) === "wallet-signed") {
      return !requireDualKeyAttestation;
    }
    if (!verifyDualKeyAttestation) return true;
    const verification = await verifyRelayBootstrapDualKeyContent(content, {
      trustedOwnerAddresses,
    });
    return verification.ok;
  };
}

async function filterTrustedRelayBootstrapPosts(
  posts: readonly RelayBootstrapPostRecord[],
  options: RelayBootstrapTrustOptions = {},
): Promise<RelayBootstrapPostRecord[]> {
  const passes = relayBootstrapTrustCheck(options);
  const trusted: RelayBootstrapPostRecord[] = [];
  for (const post of posts) {
    if (await passes(post)) trusted.push(post);
  }
  return trusted;
}

/**
 * Check first, then choose: of the current records of each registration, the
 * newest one that is in scope (profile, registration) and passes the trust
 * checks the caller asked for. A newer record that fails a check does not
 * stand in for an older one that passes.
 *
 * Records are checked newest first and the first that passes is taken, so a
 * registration whose newest record passes costs one verification.
 */
export async function selectTrustedRelayBootstrapPosts(
  posts: readonly RelayBootstrapPostRecord[],
  options: SelectTrustedRelayBootstrapPostsOptions = {},
): Promise<RelayBootstrapPostRecord[]> {
  return selectTrustedRelayBootstrapPostsWith(posts, options);
}

type SelectTrustedRelayBootstrapPostsOptions = Pick<
  DiscoverAlephBootstrapOptions,
  | "maxAgeMs"
  | "profile"
  | "registrationId"
  | "requireDualKeyAttestation"
  | "verifyDualKeyAttestation"
  | "trustedOwnerAddresses"
  | "onUnsupportedPost"
> & { now?: number };

async function selectTrustedRelayBootstrapPostsWith(
  posts: readonly RelayBootstrapPostRecord[],
  options: SelectTrustedRelayBootstrapPostsOptions,
  verdicts?: RelayBootstrapVerdicts,
): Promise<RelayBootstrapPostRecord[]> {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_BOOTSTRAP_MAX_AGE_MS;
  const now = options.now ?? Date.now();
  const passes = relayBootstrapTrustCheck(options, verdicts);

  const current = usableRelayBootstrapPosts(
    posts,
    options.onUnsupportedPost,
  ).filter(
    (post) => post.content != null && now - post.content.updatedAt <= maxAgeMs,
  );
  const inScope = filterRelayBootstrapPostsByRegistration(
    filterRelayBootstrapPostsByProfile(current, options.profile),
    options.registrationId,
  );

  const byIdentity = new Map<string, RelayBootstrapPostRecord[]>();
  for (const post of inScope) {
    const identity = relayBootstrapRecordIdentity(post);
    if (!identity) continue;
    const records = byIdentity.get(identity);
    if (records) records.push(post);
    else byIdentity.set(identity, [post]);
  }

  const selected: RelayBootstrapPostRecord[] = [];
  for (const records of byIdentity.values()) {
    records.sort((left, right) => compareRelayBootstrapPostRecency(right, left));
    for (const post of records) {
      if (await passes(post)) {
        selected.push(post);
        break;
      }
    }
  }

  return selected.sort((left, right) =>
    compareRelayBootstrapPostRecency(right, left),
  );
}

/**
 * The registrations discovery trusts: current, in scope (profile, registration)
 * and verified, one per registration: the newest that passes those checks
 * ({@link selectTrustedRelayBootstrapPosts}). The records keep their
 * signatures, so a cache can store them and verify them again later without
 * asking Aleph.
 */
export async function discoverAlephBootstrapRecords(
  options: DiscoverAlephBootstrapOptions = {},
): Promise<RelayBootstrapPostRecord[]> {
  const browserDialableOnly = options.browserDialableOnly ?? true;
  const pagination = options.pagination ?? DEFAULT_BOOTSTRAP_PAGINATION;
  const startPage = options.page ?? 1;
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_BOOTSTRAP_MAX_PAGES);
  const collectedPosts: RelayBootstrapPostRecord[] = [];
  const verdicts: RelayBootstrapVerdicts = new WeakMap();
  let apiHosts = alephHosts(options);

  for (let offset = 0; offset < maxPages; offset += 1) {
    const page = startPage + offset;
    const { host, posts: pagePosts } = await fetchAlephBootstrapPage({
      ...options,
      apiHosts,
      page,
      pagination,
    });
    // the next page is asked of the host that answered this one
    apiHosts = [host, ...apiHosts.filter((other) => other !== host)];
    collectedPosts.push(...pagePosts);

    const trustedPosts = await selectTrustedRelayBootstrapPostsWith(
      collectedPosts,
      {
        maxAgeMs: options.maxAgeMs,
        profile: options.profile,
        registrationId: options.registrationId,
        requireDualKeyAttestation: options.requireDualKeyAttestation,
        verifyDualKeyAttestation: options.verifyDualKeyAttestation,
        trustedOwnerAddresses: options.trustedOwnerAddresses,
      },
      verdicts,
    );
    const addrs = relayBootstrapPostsToMultiaddrs(
      trustedPosts,
      browserDialableOnly,
      options.allowInsecureWebSockets ?? false,
    );
    if (addrs.length > 0) {
      return trustedPosts;
    }

    if (pagePosts.length < pagination) {
      break;
    }
  }

  return [];
}

export async function discoverAlephBootstrapMultiaddrs(
  options: DiscoverAlephBootstrapOptions = {},
): Promise<string[]> {
  const records = await discoverAlephBootstrapRecords(options);
  return relayBootstrapPostsToMultiaddrs(
    records,
    options.browserDialableOnly ?? true,
    options.allowInsecureWebSockets ?? false,
  );
}

function relayBootstrapPostsToMultiaddrs(
  posts: readonly RelayBootstrapPostRecord[],
  browserDialableOnly: boolean,
  allowInsecureWebSockets: boolean,
): string[] {
  const addrs: string[] = [];

  for (const post of posts) {
    const content = post.content;
    if (!content) continue;

    const candidates =
      browserDialableOnly &&
      Array.isArray(content.browserMultiaddrs) &&
      content.browserMultiaddrs.length > 0
        ? content.browserMultiaddrs
        : content.multiaddrs;

    addrs.push(
      ...filterPublicMultiaddrs(candidates, {
        browserDialableOnly,
        allowInsecureWebSockets,
      }),
    );
  }

  return dedupeMultiaddrs(addrs);
}

export async function createLibp2pAlephBootstrap(
  options: DiscoverAlephBootstrapOptions & {
    timeout?: number;
    tagName?: string;
  } = {},
): Promise<ReturnType<typeof bootstrap>> {
  const list = await discoverAlephBootstrapMultiaddrs(options);
  return bootstrap({
    list,
    timeout: options.timeout,
    tagName: options.tagName,
  });
}

// ---------------------------------------------------------------------------
// Relays remembered between starts (#266)
//
// Discovery asks Aleph and verifies every proof before an app can dial
// anything: seconds in Node, up to a quarter of a minute in a browser on a slow
// network, for a list that rarely changes between two visits. The cache keeps
// the records discovery trusted, with their signatures, so the next start can
// dial them at once and ask Aleph afterwards, or not at all while the cache is
// fresh (the metadata rule of #119: talk to Aleph only when needed).
// ---------------------------------------------------------------------------

/** Where the cache keeps its JSON. `localStorage` fits; Node passes its own. */
export interface RelayCacheStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

export interface AlephRelayCacheOptions {
  /** Defaults to `globalThis.localStorage` where it can be used, else memory. */
  storage?: RelayCacheStorage | null;
  /** Defaults to {@link relayCacheKey} of the discovery scope. */
  key?: string;
  /** A record older than this (by its `updatedAt`) is dropped on load. Default: the registration max age. */
  maxAgeMs?: number;
  /** A relay that failed this many connection attempts is dropped on load. Default 3. */
  maxFailures?: number;
  /** Verify dual-key records again on load. Default true. */
  verifyDualKeyAttestation?: boolean;
  /** Load dual-key records only. Default false. */
  requireDualKeyAttestation?: boolean;
  /**
   * Load only records whose owner authorization is signed by one of these
   * addresses; see {@link DiscoverAlephBootstrapOptions.trustedOwnerAddresses}.
   */
  trustedOwnerAddresses?: string | readonly string[];
  now?: () => number;
}

export interface AlephRelayCache {
  readonly key: string;
  /** The remembered records that are still current, not failing, and pass the cache's trust checks again. */
  load(): Promise<RelayBootstrapPostRecord[]>;
  /** When the records were last saved, or null when nothing is stored. */
  savedAt(): Promise<number | null>;
  /** Replace the records with what discovery just trusted; failure counts start over. */
  save(records: readonly RelayBootstrapPostRecord[]): Promise<void>;
  recordFailure(peerId: string): Promise<void>;
  recordSuccess(peerId: string): Promise<void>;
  clear(): Promise<void>;
}

interface StoredRelayCache {
  version: 1;
  savedAt: number;
  records: RelayBootstrapPostRecord[];
  failures: Record<string, number>;
}

const RELAY_CACHE_KEY_PREFIX = "le-space:aleph-bootstrap:relays:v1";
const DEFAULT_RELAY_CACHE_MAX_FAILURES = 3;

function scopeList(value?: string | readonly string[]): string {
  const list = (typeof value === "string" ? [value] : (value ?? []))
    .map((entry) => entry.trim())
    .filter(Boolean)
    .sort();
  return list.length > 0 ? list.join(",") : "*";
}

/**
 * One cache per discovery scope, so two apps on one origin (or one app with
 * two scopes) never hand each other relays they did not ask for.
 */
export function relayCacheKey(
  options: Pick<DiscoverAlephBootstrapOptions, "channel" | "ref" | "profile" | "registrationId"> = {},
): string {
  return [
    RELAY_CACHE_KEY_PREFIX,
    options.channel ?? DEFAULT_ALEPH_BOOTSTRAP_CHANNEL,
    options.ref ?? DEFAULT_ALEPH_BOOTSTRAP_REF,
    scopeList(options.profile),
    scopeList(options.registrationId),
  ].join(":");
}

/** A storage that lives as long as the process: for Node, tests, or browsers without `localStorage`. */
export function memoryRelayCacheStorage(): RelayCacheStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

function defaultRelayCacheStorage(): RelayCacheStorage {
  try {
    const storage = (globalThis as { localStorage?: RelayCacheStorage }).localStorage;
    if (storage) {
      // private modes and blocked site data throw on use, not on access
      const probe = `${RELAY_CACHE_KEY_PREFIX}:probe`;
      storage.setItem(probe, "1");
      storage.removeItem(probe);
      return storage;
    }
  } catch {
    // fall through to memory
  }
  return memoryRelayCacheStorage();
}

function relayPeerId(record: RelayBootstrapPostRecord): string | null {
  return record.content?.peerId ?? null;
}

/**
 * Remember trusted relay records between starts.
 *
 * Relay addresses are public, so `localStorage` is a fine place for them. What
 * the cache stores are the signed records, and dual-key records are verified
 * again on every load, so an entry edited in storage is not dialled. A
 * wallet-signed record cannot be checked offline (Aleph checked the sender);
 * it is as trustworthy as the origin's storage. With
 * `requireDualKeyAttestation` or `trustedOwnerAddresses`, the remembered
 * records go through the same checks as records read from Aleph.
 *
 * The cache never throws for storage trouble: a full, blocked or corrupt store
 * reads as empty and refuses writes silently. It is an optimisation, never a
 * reason for a start to fail.
 */
export function createAlephRelayCache(options: AlephRelayCacheOptions = {}): AlephRelayCache {
  const storage = options.storage ?? defaultRelayCacheStorage();
  const key = options.key ?? relayCacheKey();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_BOOTSTRAP_MAX_AGE_MS;
  const maxFailures = options.maxFailures ?? DEFAULT_RELAY_CACHE_MAX_FAILURES;
  const now = options.now ?? Date.now;
  const trust: RelayBootstrapTrustOptions = {
    requireDualKeyAttestation: options.requireDualKeyAttestation,
    verifyDualKeyAttestation: options.verifyDualKeyAttestation ?? true,
    trustedOwnerAddresses: options.trustedOwnerAddresses,
  };
  async function read(): Promise<StoredRelayCache | null> {
    try {
      const raw = await storage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<StoredRelayCache>;
      if (parsed?.version !== 1 || !Array.isArray(parsed.records)) return null;
      return {
        version: 1,
        savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : 0,
        records: parsed.records,
        failures: parsed.failures && typeof parsed.failures === "object" ? parsed.failures : {},
      };
    } catch {
      return null;
    }
  }

  async function write(value: StoredRelayCache): Promise<void> {
    try {
      await storage.setItem(key, JSON.stringify(value));
    } catch {
      // quota or blocked storage: the next start asks Aleph instead
    }
  }

  async function changeFailures(peerId: string, change: (count: number) => number): Promise<void> {
    const stored = await read();
    if (!stored || !stored.records.some((record) => relayPeerId(record) === peerId)) return;
    const next = change(stored.failures[peerId] ?? 0);
    if (next <= 0) delete stored.failures[peerId];
    else stored.failures[peerId] = next;
    await write(stored);
  }

  return {
    key,
    async load() {
      const stored = await read();
      if (!stored) return [];
      const current = stored.records.filter((record) => {
        const content = record?.content;
        if (!content || typeof content.updatedAt !== "number") return false;
        if (unsupportedRelayBootstrapReason(record)) return false;
        if (now() - content.updatedAt > maxAgeMs) return false;
        return (stored.failures[content.peerId] ?? 0) < maxFailures;
      });
      return filterTrustedRelayBootstrapPosts(current, trust);
    },
    async savedAt() {
      return (await read())?.savedAt ?? null;
    },
    async save(records) {
      await write({ version: 1, savedAt: now(), records: [...records], failures: {} });
    },
    recordFailure: (peerId) => changeFailures(peerId, (count) => count + 1),
    recordSuccess: (peerId) => changeFailures(peerId, () => 0),
    async clear() {
      try {
        await storage.removeItem(key);
      } catch {
        // nothing to clear then
      }
    },
  };
}

/**
 * When cache-first discovery asks Aleph:
 * - `stale`: only when the cache is empty or older than `refreshAfterMs` (and,
 *   in {@link alephBootstrapDiscovery}, when no remembered relay answers)
 * - `always`: in the background on every start
 * - `never`: not at all
 */
export type RelayRefreshPolicy = "stale" | "always" | "never";

export interface DiscoverAlephBootstrapCachedOptions extends DiscoverAlephBootstrapOptions {
  /** Defaults to a {@link createAlephRelayCache} keyed by the discovery scope. */
  cache?: AlephRelayCache;
  /** Default `stale`. */
  refresh?: RelayRefreshPolicy;
  /** A cache saved longer ago than this is stale. Default 6 hours. */
  refreshAfterMs?: number;
  now?: () => number;
}

export interface RelayRefreshResult {
  /** The relays Aleph lists now. */
  addrs: string[];
  /** Addresses Aleph lists that the cache did not have. */
  added: string[];
  /** Cached addresses Aleph no longer lists. */
  removed: string[];
}

export interface CachedDiscoveryResult {
  /** The remembered relays, available without asking Aleph. */
  addrs: string[];
  fromCache: boolean;
  /**
   * The refresh from Aleph, when the policy asks for one: it updates the cache
   * and resolves with what changed. It rejects when Aleph cannot be read, and
   * the cache then stays as it was.
   */
  refreshed: Promise<RelayRefreshResult> | null;
}

export const DEFAULT_RELAY_REFRESH_AFTER_MS = 6 * 60 * 60 * 1000;

function cachedRecordsToMultiaddrs(
  records: readonly RelayBootstrapPostRecord[],
  options: DiscoverAlephBootstrapOptions,
): string[] {
  return relayBootstrapPostsToMultiaddrs(
    filterRelayBootstrapPostsByRegistration(
      filterRelayBootstrapPostsByProfile(records, options.profile),
      options.registrationId,
    ),
    options.browserDialableOnly ?? true,
    options.allowInsecureWebSockets ?? false,
  );
}

function cacheFor(options: DiscoverAlephBootstrapCachedOptions): AlephRelayCache {
  return (
    options.cache ??
    // The trust options are not handed to this cache: cached discovery puts
    // what any cache returns through them, in one place.
    createAlephRelayCache({ key: relayCacheKey(options), maxAgeMs: options.maxAgeMs, now: options.now })
  );
}

/**
 * Ask Aleph now and replace the cache with what it lists. A lookup that finds
 * nothing keeps the cache: an empty answer is more often a hiccup than every
 * relay being gone, and the remembered relays still age out on their own.
 */
export async function refreshAlephRelayCache(
  options: DiscoverAlephBootstrapCachedOptions = {},
  previous: readonly string[] = [],
): Promise<RelayRefreshResult> {
  const cache = cacheFor(options);
  const records = await discoverAlephBootstrapRecords(options);
  if (records.length === 0) return { addrs: [...previous], added: [], removed: [] };
  await cache.save(records);
  const addrs = cachedRecordsToMultiaddrs(records, options);
  const before = new Set(previous);
  const now = new Set(addrs);
  return {
    addrs,
    added: addrs.filter((addr) => !before.has(addr)),
    removed: previous.filter((addr) => !now.has(addr)),
  };
}

/**
 * Relays to dial right away, from the cache, and the refresh from Aleph as a
 * promise, so a start never waits for Aleph while it has relays it knows.
 */
export async function discoverAlephBootstrapMultiaddrsCached(
  options: DiscoverAlephBootstrapCachedOptions = {},
): Promise<CachedDiscoveryResult> {
  const cache = cacheFor(options);
  const now = options.now ?? Date.now;
  // Whatever cache the caller passed, its records go through the checks this
  // call asks for before any of them is dialled.
  const remembered = await filterTrustedRelayBootstrapPosts(
    await cache.load(),
    options,
  );
  const addrs = cachedRecordsToMultiaddrs(remembered, options);
  const savedAt = await cache.savedAt();
  const stale =
    addrs.length === 0 ||
    savedAt == null ||
    now() - savedAt > (options.refreshAfterMs ?? DEFAULT_RELAY_REFRESH_AFTER_MS);
  const policy = options.refresh ?? "stale";
  const refreshed =
    policy === "always" || (policy === "stale" && stale)
      ? refreshAlephRelayCache({ ...options, cache }, addrs)
      : null;
  return { addrs, fromCache: addrs.length > 0, refreshed };
}

// ---------------------------------------------------------------------------
// libp2p peer discovery without waiting for Aleph
// ---------------------------------------------------------------------------

// The same global symbols @libp2p/interface exports, so the service works with
// whichever libp2p version the app runs without importing its interfaces.
const PEER_DISCOVERY_SYMBOL = Symbol.for("@libp2p/peer-discovery");
const SERVICE_CAPABILITIES_SYMBOL = Symbol.for("@libp2p/service-capabilities");

export interface AlephBootstrapDiscoveryInit extends DiscoverAlephBootstrapCachedOptions {
  /** Peer store tag for the relays. Default `aleph-bootstrap`. */
  tagName?: string;
  tagValue?: number;
  tagTTL?: number;
  /**
   * With `refresh: 'stale'`: when none of the remembered relays is connected
   * this long after they were announced, ask Aleph after all. Default 10 s;
   * 0 turns it off.
   */
  refreshIfSilentMs?: number;
  /**
   * How long to wait before asking Aleph again after a lookup that failed, or
   * that left the app without any relay to dial; the last value repeats.
   * Default 2 s, 5 s, 15 s, 30 s, 60 s, then every 5 min. A pending wait ends
   * early when the device comes online or the page is shown again. An empty
   * list turns it off.
   */
  retryDelaysMs?: readonly number[];
}

export const DEFAULT_ALEPH_RETRY_DELAYS_MS: readonly number[] = [
  2_000, 5_000, 15_000, 30_000, 60_000, 300_000,
];

/**
 * libp2p dials a peer's addresses one after the other, each for up to 6 s, and
 * by default stops after 10 s in all. Two addresses that hang then use up the
 * time of the ones behind them. The time a relay gets grows with its addresses.
 */
const DIAL_TIME_PER_ADDRESS_MS = 7_000;
const MIN_DIAL_TIME_MS = 10_000;

/** What the service needs from libp2p's components. */
interface AlephBootstrapDiscoveryComponents {
  peerStore: { merge(peerId: unknown, data: unknown): Promise<unknown> };
  connectionManager: {
    openConnection(peerId: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
    getConnections(peerId?: unknown): unknown[];
  };
  logger?: { forComponent(name: string): ((...args: unknown[]) => void) & { error?: (...args: unknown[]) => void } };
}

function groupMultiaddrsByPeer(addrs: readonly string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const addr of addrs) {
    const peerId = addr.split("/p2p/").at(-1);
    if (!peerId) continue;
    groups.set(peerId, [...(groups.get(peerId) ?? []), addr]);
  }
  return groups;
}

/** The page's document, where there is one: this module also runs in Node. */
function pageDocument(): (EventTarget & { visibilityState?: string }) | undefined {
  return (globalThis as { document?: EventTarget & { visibilityState?: string } }).document;
}

class AlephBootstrapDiscovery extends EventTarget {
  readonly [PEER_DISCOVERY_SYMBOL] = this;
  readonly [SERVICE_CAPABILITIES_SYMBOL] = ["@libp2p/peer-discovery"];
  readonly [Symbol.toStringTag] = "@le-space/aleph-bootstrap-discovery";

  private started = false;
  private trustedOwnersReported = false;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private failedLookups = 0;
  private known: readonly string[] = [];
  private readonly components: AlephBootstrapDiscoveryComponents;
  private readonly init: AlephBootstrapDiscoveryInit;
  private readonly cache: AlephRelayCache;
  private readonly log: (...args: unknown[]) => void;

  // no parameter properties: consumers load this file with Node's type stripping
  constructor(components: AlephBootstrapDiscoveryComponents, init: AlephBootstrapDiscoveryInit) {
    super();
    this.components = components;
    this.init = init;
    this.cache = cacheFor(init);
    this.log = components.logger?.forComponent("le-space:aleph-bootstrap") ?? (() => {});
  }

  isStarted(): boolean {
    return this.started;
  }

  start(): void {
    this.started = true;
    globalThis.addEventListener?.("online", this.retryNow);
    pageDocument()?.addEventListener("visibilitychange", this.retryNow);
  }

  afterStart(): void {
    void this.discover().catch((error) => this.log("relay discovery failed - %s", String(error)));
  }

  stop(): void {
    this.started = false;
    clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    globalThis.removeEventListener?.("online", this.retryNow);
    pageDocument()?.removeEventListener("visibilitychange", this.retryNow);
  }

  /**
   * A `trustedOwnerAddresses` that names fewer owners than it has entries, or
   * none, is easy to overlook: nothing throws. Said once, in the log.
   */
  private reportTrustedOwners(): void {
    if (this.trustedOwnersReported) return;
    this.trustedOwnersReported = true;
    const { owners, given, skipped } = readTrustedOwnerAddresses(
      this.init.trustedOwnerAddresses,
    );
    if (skipped > 0) {
      this.log(
        "trustedOwnerAddresses: %d of %d entries are not EVM addresses and were skipped",
        skipped,
        given,
      );
    }
    if (this.init.trustedOwnerAddresses != null && owners == null) {
      this.log(
        "trustedOwnerAddresses names no valid address; relays of every owner are accepted",
      );
    }
  }

  private async discover(): Promise<void> {
    this.reportTrustedOwners();
    const options = { ...this.init, cache: this.cache };
    const { addrs, refreshed } = await discoverAlephBootstrapMultiaddrsCached(options);
    this.known = addrs;
    this.log("%d remembered relay addresses", addrs.length);
    await this.announce(addrs);
    if (refreshed) {
      this.follow(refreshed);
      return;
    }
    const silentMs = this.init.refreshIfSilentMs ?? 10_000;
    if ((this.init.refresh ?? "stale") !== "stale" || silentMs <= 0 || addrs.length === 0) return;
    this.silenceTimer = setTimeout(() => {
      if (!this.started || this.connectedToAny(addrs)) return;
      this.log("no remembered relay answered within %d ms; asking Aleph", silentMs);
      this.askAleph();
    }, silentMs);
  }

  private askAleph(): void {
    this.follow(refreshAlephRelayCache({ ...this.init, cache: this.cache }, this.known));
  }

  private follow(refresh: Promise<RelayRefreshResult>): void {
    refresh.then(
      (result) => {
        this.log("Aleph lists %d relay addresses (%d new)", result.addrs.length, result.added.length);
        if (result.addrs.length === 0) return this.retryLater();
        this.known = result.addrs;
        this.failedLookups = 0;
        return this.announce(result.addrs);
      },
      (error) => {
        this.log("refreshing relays from Aleph failed - %s", String(error));
        this.retryLater();
      },
    ).catch((error) => this.log("announcing relays failed - %s", String(error)));
  }

  /** Without this, one failed lookup at the start leaves an app without a relay until it is reloaded. */
  private retryLater(): void {
    const delays = this.init.retryDelaysMs ?? DEFAULT_ALEPH_RETRY_DELAYS_MS;
    if (!this.started || delays.length === 0) return;
    const delayMs = delays[Math.min(this.failedLookups, delays.length - 1)];
    this.failedLookups += 1;
    this.log("asking Aleph again in %d ms", delayMs);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.askAleph();
    }, delayMs);
  }

  /** The network is back, or the page is: do not sit out the wait. */
  private readonly retryNow = (): void => {
    if (this.retryTimer === undefined || pageDocument()?.visibilityState === "hidden") return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.askAleph();
  };

  private connectedToAny(addrs: readonly string[]): boolean {
    const wanted = new Set(groupMultiaddrsByPeer(addrs).keys());
    return this.components.connectionManager
      .getConnections()
      .some((connection) => wanted.has(String((connection as { remotePeer?: unknown }).remotePeer)));
  }

  private async announce(addrs: readonly string[]): Promise<void> {
    for (const [peerIdString, list] of groupMultiaddrsByPeer(addrs)) {
      if (!this.started) return;
      let id: ReturnType<typeof peerIdFromString>;
      let multiaddrs: ReturnType<typeof multiaddr>[];
      try {
        id = peerIdFromString(peerIdString);
        multiaddrs = list.map((addr) => multiaddr(addr));
      } catch (error) {
        this.log("skipping relay %s - %s", peerIdString, String(error));
        continue;
      }
      await this.components.peerStore.merge(id, {
        tags: {
          [this.init.tagName ?? "aleph-bootstrap"]: {
            value: this.init.tagValue ?? 50,
            ttl: this.init.tagTTL,
          },
        },
        multiaddrs,
      });
      if (!this.started) return;
      this.dispatchEvent(new CustomEvent("peer", { detail: { id, multiaddrs } }));
      this.components.connectionManager
        .openConnection(id, {
          signal: AbortSignal.timeout(
            Math.max(MIN_DIAL_TIME_MS, multiaddrs.length * DIAL_TIME_PER_ADDRESS_MS),
          ),
        })
        .then(() => this.cache.recordSuccess(peerIdString))
        .catch((error) => {
          this.log("could not dial relay %s - %s", peerIdString, String(error));
          return this.cache.recordFailure(peerIdString);
        });
    }
  }
}

/**
 * libp2p peer discovery from Aleph that never holds up the start: it announces
 * and dials the remembered relays at once, refreshes from Aleph according to
 * `refresh`, and announces what the refresh finds. Use it in place of awaiting
 * {@link createLibp2pAlephBootstrap}:
 *
 * ```ts
 * createLibp2p({ peerDiscovery: [alephBootstrapDiscovery({ profile: 'orbitdb-relay' })] })
 * ```
 */
export function alephBootstrapDiscovery(
  init: AlephBootstrapDiscoveryInit = {},
): (components: AlephBootstrapDiscoveryComponents) => AlephBootstrapDiscovery {
  return (components) => new AlephBootstrapDiscovery(components, init);
}
