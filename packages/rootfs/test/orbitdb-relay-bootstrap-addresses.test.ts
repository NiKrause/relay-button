import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REFRESH = fileURLToPath(
  new URL("../reference/orbitdb-relay/rootfs/orbitdb-relay-bootstrap-refresh.py", import.meta.url),
);

// Made-up peer ID and host name; the IP addresses are only examples of public ones.
const PEER = "12D3KooWAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HOST = "relay.example.com";
const PROXY_V4 = `/dns4/${HOST}/tcp/443/tls/ws/p2p/${PEER}`;
const PROXY_V6 = `/dns6/${HOST}/tcp/443/tls/ws/p2p/${PEER}`;
const AUTOTLS = `/ip4/93.186.192.85/tcp/24002/tls/sni/${HOST}/ws/p2p/${PEER}`;
const PLAIN_WS = `/ip4/93.186.192.85/tcp/24002/ws/p2p/${PEER}`;
const TCP = `/ip4/93.186.192.85/tcp/24001/p2p/${PEER}`;
const QUIC = `/ip4/93.186.192.85/udp/24004/quic-v1/p2p/${PEER}`;
const WEBRTC = `/ip4/93.186.192.85/udp/24003/webrtc-direct/certhash/uEiWebRtc/p2p/${PEER}`;

async function call(expression: string, args: unknown[], env: Record<string, string> = {}) {
  const program = `
import importlib.util, json, sys, types
# The selection signs nothing: eth-account, which the guest has, is stubbed here.
eth = types.ModuleType("eth_account")
eth.Account = object
messages = types.ModuleType("eth_account.messages")
messages.encode_defunct = lambda **_: None
eth.messages = messages
sys.modules.setdefault("eth_account", eth)
sys.modules.setdefault("eth_account.messages", messages)
spec = importlib.util.spec_from_file_location("refresh", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
args = json.loads(sys.argv[2])
print(json.dumps(eval(sys.argv[3])))
`;
  const { stdout } = await execFileAsync(
    "python3",
    ["-c", program, REFRESH, JSON.stringify(args), expression],
    { env: { ...process.env, ...env } },
  );
  return JSON.parse(stdout);
}

test("a registration lists its browser addresses, then the plain TCP address", async () => {
  // What a deployment describes: probe_multiaddrs and browser_bootstrap_multiaddrs.
  const probe = [TCP, PROXY_V4, PROXY_V6, AUTOTLS, QUIC];
  const browser = [PROXY_V4, PROXY_V6, AUTOTLS, PLAIN_WS];
  const [published, browserSelected] = await call("module.select_published_multiaddrs(*args)", [
    probe,
    browser,
  ]);
  assert.deepEqual(browserSelected, [PROXY_V4, PROXY_V6, AUTOTLS]);
  assert.deepEqual(published, [PROXY_V4, PROXY_V6, AUTOTLS, TCP]);
});

test("the browser addresses are the ones chosen without a server address", async () => {
  const browser = [PROXY_V4, PROXY_V6, AUTOTLS, PLAIN_WS, WEBRTC];
  const before = await call("module.select_compact_multiaddrs(*args)", [browser]);
  const [published, browserSelected] = await call("module.select_published_multiaddrs(*args)", [
    [TCP],
    browser,
  ]);
  assert.deepEqual(browserSelected, before);
  assert.deepEqual(published, [...before, TCP]);
});

test("without a plain TCP address the next best server address is listed, once", async () => {
  // The WebRTC direct address is a browser address already; it is not repeated.
  assert.deepEqual(
    (await call("module.select_published_multiaddrs(*args)", [[], [PROXY_V4, WEBRTC]]))[0],
    [PROXY_V4, WEBRTC],
  );
  assert.deepEqual(
    (await call("module.select_published_multiaddrs(*args)", [[QUIC], [PROXY_V4, WEBRTC]]))[0],
    [PROXY_V4, WEBRTC, QUIC],
  );
});

test("no browser address, no registration; no server address, the browser ones alone", async () => {
  assert.deepEqual(await call("module.select_published_multiaddrs(*args)", [[TCP], []]), [[], []]);
  assert.deepEqual(
    await call("module.select_published_multiaddrs(*args)", [[PROXY_V4], [PROXY_V4]]),
    [[PROXY_V4], [PROXY_V4]],
  );
});

test("the server limit is its own setting", async () => {
  const args = [[TCP, QUIC], [PROXY_V4, PLAIN_WS]];
  assert.deepEqual(
    (await call("module.select_published_multiaddrs(*args)", args, {
      ALEPH_BOOTSTRAP_SERVER_MULTIADDR_LIMIT: "0",
    }))[0],
    [PROXY_V4, PLAIN_WS],
  );
  assert.deepEqual(
    (await call("module.select_published_multiaddrs(*args)", args, {
      ALEPH_BOOTSTRAP_SERVER_MULTIADDR_LIMIT: "3",
    }))[0],
    [PROXY_V4, PLAIN_WS, TCP, QUIC],
  );
});

test("a server address is a public IP, a direct transport and the peer ID", async () => {
  const shapes = await call("[module.server_multiaddr_shape(addr) for addr in args]", [
    TCP,
    PLAIN_WS,
    QUIC,
    WEBRTC,
    `/ip6/2a01:4f9:c010:1::1/tcp/9091/p2p/${PEER}`,
    PROXY_V4,
    AUTOTLS,
    `/dns4/${HOST}/tcp/9091/p2p/${PEER}`,
    `/ip4/93.186.192.85/tcp/24002/tls/ws/p2p/${PEER}`,
    `/ip4/93.186.192.85/udp/24004/quic-v1/webtransport/certhash/uEiWt/p2p/${PEER}`,
    `/ip4/93.186.192.85/udp/24003/webrtc-direct/p2p/${PEER}`,
    "/ip4/93.186.192.85/tcp/24001",
    `/ip4/93.186.192.85/tcp/24001/p2p/12D3KooWRelay/p2p-circuit/p2p/${PEER}`,
    `/ip4/10.0.0.2/tcp/9091/p2p/${PEER}`,
    `/ip4/100.64.0.2/tcp/9091/p2p/${PEER}`,
    `/ip4/239.1.2.3/tcp/9091/p2p/${PEER}`,
    `/ip6/fd00::1/tcp/9091/p2p/${PEER}`,
    `/ip4/93.186.192.85/tcp/http/p2p/${PEER}`,
  ]);
  assert.deepEqual(shapes, [
    ["tcp"],
    ["tcp", "ws"],
    ["udp", "quic-v1"],
    ["udp", "webrtc-direct", "certhash"],
    ["tcp"],
    ...Array(13).fill(null),
  ]);
});

test("the relay proof signs the list the registration carries", async () => {
  const published = [PROXY_V4, PROXY_V6, AUTOTLS, TCP];
  const [payload, content] = await call(
    `[
      module.relay_proof_payload(args[1], args[0], [], "relay:orbitdb-relay:orbitdb-relay:x", "orbitdb-relay", None, 5),
      module.build_post_content("0xsender", args[1], args[0], [], "relay:orbitdb-relay:orbitdb-relay:x", "orbitdb-relay", None, None, None, {}, 5, 0.005, "ref", "relay-bootstrap-v2"),
    ]`,
    [published, PEER],
  );
  assert.deepEqual(payload.multiaddrs, published);
  assert.deepEqual(content.content.multiaddrs, published);
  assert.equal("browserMultiaddrs" in payload, false);
  assert.equal(content.content.browserMultiaddrs, null);
});
