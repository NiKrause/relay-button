import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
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

const published = async (probe: string[], browser: string[], env: Record<string, string> = {}) =>
  (await call("module.select_published_multiaddrs(*args)", [probe, browser], env)) as [string[], string[]];
const serverOf = async (values: string[], env: Record<string, string> = {}) =>
  (await call("module.select_server_multiaddrs(*args)", [values], env)) as string[];
const limit = (value: number) => ({ ALEPH_BOOTSTRAP_SERVER_MULTIADDR_LIMIT: String(value) });

const TCP_2 = `/ip4/93.186.192.86/tcp/24001/p2p/${PEER}`;
const QUIC_2 = `/ip4/93.186.192.86/udp/24004/quic-v1/p2p/${PEER}`;

test("a registration lists its browser addresses, then plain TCP and QUIC", async () => {
  // What a deployment describes: probe_multiaddrs and browser_bootstrap_multiaddrs.
  const probe = [TCP, PROXY_V4, PROXY_V6, AUTOTLS, QUIC];
  const browser = [PROXY_V4, PROXY_V6, AUTOTLS, PLAIN_WS];
  const [list, browserSelected] = await published(probe, browser);
  assert.deepEqual(browserSelected, [PROXY_V4, PROXY_V6, AUTOTLS]);
  assert.deepEqual(list, [PROXY_V4, PROXY_V6, AUTOTLS, TCP, QUIC]);
  // The order does not follow the order the relay describes them in.
  assert.deepEqual((await published([QUIC, PROXY_V4, TCP], browser))[0], list);
});

test("the browser addresses are the ones chosen without a server address", async () => {
  const browser = [PROXY_V4, PROXY_V6, AUTOTLS, PLAIN_WS, WEBRTC];
  const before = await call("module.select_compact_multiaddrs(*args)", [browser]);
  for (const probe of [[TCP, QUIC], [TCP], [QUIC], [], [TCP, TCP_2, QUIC, QUIC_2]]) {
    for (const value of [0, 1, 2, 10]) {
      const [list, browserSelected] = await published(probe, browser, limit(value));
      assert.deepEqual(browserSelected, before);
      assert.deepEqual(list.slice(0, before.length), before);
      // What follows is plain TCP or QUIC only: nothing a browser dials comes back in.
      for (const extra of list.slice(before.length)) {
        assert.match(extra, /^\/ip4\/[0-9.]+\/(tcp\/\d+|udp\/\d+\/quic-v1)\/p2p\//);
      }
    }
  }
});

test("a relay without QUIC lists TCP only, and one without either nothing more", async () => {
  // The plain WebSocket that the three-per-transport cut left out stays out.
  assert.deepEqual((await published([TCP], [PROXY_V4, PROXY_V6, AUTOTLS, PLAIN_WS]))[0], [
    PROXY_V4,
    PROXY_V6,
    AUTOTLS,
    TCP,
  ]);
  assert.deepEqual((await published([TCP], [PROXY_V4, WEBRTC]))[0], [PROXY_V4, WEBRTC, TCP]);
  assert.deepEqual((await published([QUIC], [PROXY_V4]))[0], [PROXY_V4, QUIC]);
  assert.deepEqual((await published([PROXY_V4], [PROXY_V4, PLAIN_WS, WEBRTC]))[0], [PROXY_V4, WEBRTC, PLAIN_WS]);
  assert.deepEqual(await serverOf([PROXY_V4, AUTOTLS, PLAIN_WS, WEBRTC], limit(10)), []);
});

test("server addresses are taken from the probe list, not from the browser list", async () => {
  assert.deepEqual((await published([PROXY_V4], [PROXY_V4, TCP, QUIC]))[0], [PROXY_V4]);
});

test("no browser address, no registration; no server address, the browser ones alone", async () => {
  assert.deepEqual(await published([TCP, QUIC], []), [[], []]);
  assert.deepEqual(await published([PROXY_V4], [PROXY_V4]), [[PROXY_V4], [PROXY_V4]]);
});

test("the server limit is its own setting: 2 by default, 1 lists TCP only, 0 none", async () => {
  const probe = [QUIC, TCP];
  const browser = [PROXY_V4, PLAIN_WS, WEBRTC];
  assert.deepEqual((await published(probe, browser, limit(0)))[0], [PROXY_V4, WEBRTC, PLAIN_WS]);
  assert.deepEqual((await published(probe, browser, limit(1)))[0], [PROXY_V4, WEBRTC, PLAIN_WS, TCP]);
  assert.deepEqual((await published(probe, browser))[0], [PROXY_V4, WEBRTC, PLAIN_WS, TCP, QUIC]);
  assert.deepEqual((await published(probe, browser, limit(10)))[0], [PROXY_V4, WEBRTC, PLAIN_WS, TCP, QUIC]);
});

test("one server address of each kind comes before a second, and the given order decides within a kind", async () => {
  assert.deepEqual(await serverOf([TCP, TCP_2, QUIC]), [TCP, QUIC]);
  assert.deepEqual(await serverOf([TCP, TCP_2, QUIC], limit(3)), [TCP, QUIC, TCP_2]);
  assert.deepEqual(await serverOf([QUIC_2, TCP_2, QUIC, TCP], limit(4)), [TCP_2, QUIC_2, TCP, QUIC]);
  assert.deepEqual(await serverOf([TCP_2, TCP]), [TCP_2, TCP]);
  assert.deepEqual(await serverOf([TCP_2, TCP], limit(1)), [TCP_2]);
  // Equal addresses count once; one with white space around it is not of the form.
  assert.deepEqual(await serverOf([TCP, TCP, ` ${TCP} `, QUIC], limit(3)), [TCP, QUIC]);
  assert.deepEqual(await serverOf([` ${TCP}`, `${QUIC}\n`, TCP_2], limit(3)), [TCP_2]);
});

type TableRow = { addr: string; kind: "tcp" | "quic-v1" | null; why: string };

test("the guest script and the package follow one table of server addresses", async () => {
  const table = JSON.parse(
    await readFile(new URL("../../aleph-bootstrap/test/server-addresses.json", import.meta.url), "utf8"),
  ) as TableRow[];
  assert.ok(table.length > 80);
  const { isServerDialableMultiaddr } = await import("../../aleph-bootstrap/src/index.ts");

  const fromScript = (await call(
    "[(lambda kind: None if kind is None else module.SERVER_MULTIADDR_KINDS[kind])(module.server_multiaddr_kind(addr)) for addr in args]",
    table.map((row) => row.addr),
  )) as Array<string | null>;
  // The selection takes each address as it is, in both: listed or not, unchanged.
  const { selectServerDialableRelayBootstrapMultiaddrs } = await import("../../aleph-bootstrap/src/index.ts");
  const selectedByScript = (await call(
    "[module.select_server_multiaddrs([addr]) for addr in args]",
    table.map((row) => row.addr),
  )) as string[][];
  table.forEach((row, index) => {
    const expected = row.kind != null ? [row.addr] : [];
    assert.deepEqual(selectedByScript[index], expected, `script selection, ${row.why}: ${JSON.stringify(row.addr)}`);
    assert.deepEqual(
      selectServerDialableRelayBootstrapMultiaddrs([row.addr]),
      expected,
      `package selection, ${row.why}: ${JSON.stringify(row.addr)}`,
    );
    assert.equal(fromScript[index], row.kind, `script, ${row.why}: ${row.addr}`);
    assert.equal(isServerDialableMultiaddr(row.addr), row.kind != null, `package, ${row.why}: ${row.addr}`);
  });
});

test("the guest script and the package pick the same server addresses in the same order", async () => {
  const { selectServerDialableRelayBootstrapMultiaddrs } = await import(
    "../../aleph-bootstrap/src/index.ts"
  );
  const lists = [
    [PROXY_V4, WEBRTC, PLAIN_WS, QUIC, TCP],
    [QUIC, TCP],
    [PLAIN_WS, WEBRTC, TCP],
    [TCP, TCP_2, QUIC, QUIC_2, PLAIN_WS],
    [QUIC_2, QUIC, WEBRTC],
    [QUIC_2, TCP_2, QUIC, TCP],
    [PROXY_V4, AUTOTLS],
    [`/ip4/10.0.0.2/tcp/9091/p2p/${PEER}`, `/ip4/203.0.113.10/tcp/9091/p2p/${PEER}`, QUIC],
    [` ${TCP}`, `\ufeff${TCP_2}`, `\u001c${QUIC}`, `${QUIC_2}\u0085`, `${TCP}\t`],
    [`${TCP} `, TCP, TCP, QUIC, QUIC],
  ];
  for (const value of [0, 1, 2, 3, 5]) {
    const fromScript = await call(
      "[module.select_server_multiaddrs(values) for values in args]",
      lists,
      limit(value),
    );
    const fromPackage = lists.map((values) => selectServerDialableRelayBootstrapMultiaddrs(values, value));
    assert.deepEqual(fromScript, fromPackage, `limit ${value}`);
  }
  // And with neither told a limit, the default of both.
  assert.deepEqual(
    await call("[module.select_server_multiaddrs(values) for values in args]", lists),
    lists.map((values) => selectServerDialableRelayBootstrapMultiaddrs(values)),
  );
});

test("the deployer's own registration lists the same addresses in the same order as the guest's", async () => {
  const { publishRelayBootstrapRegistration } = await import("../../core/src/bootstrap-registration.ts");
  const cases: Array<[string[], string[]]> = [
    [[TCP, PROXY_V4, PROXY_V6, AUTOTLS, QUIC], [PROXY_V4, PROXY_V6, AUTOTLS, PLAIN_WS]],
    [[QUIC, TCP], [PROXY_V4, PLAIN_WS, WEBRTC]],
    [[TCP], [PROXY_V4, PROXY_V6, AUTOTLS, PLAIN_WS]],
    [[PROXY_V4], [PROXY_V4, WEBRTC]],
    [[TCP_2, TCP, QUIC_2, QUIC], [PROXY_V4]],
  ];
  for (const [probe, browser] of cases) {
    const result = await publishRelayBootstrapRegistration({
      sender: "0xabc",
      signer: async () => "signed",
      hasher: async () => "hash",
      peerId: PEER,
      multiaddrs: probe,
      browserMultiaddrs: browser,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    } as Parameters<typeof publishRelayBootstrapRegistration>[0]);
    const [fromScript, browserPart] = await published(probe, browser);
    assert.deepEqual(result.publishedMultiaddrs, fromScript);
    assert.deepEqual(result.publishedBrowserMultiaddrs, browserPart);
  }
});

/**
 * One real `attempt_publish`: the describe script, the signatures and Aleph
 * are stood in for, everything between them runs as on a guest.
 */
async function attemptPublish(metadata: Record<string, unknown>, env: Record<string, string> = {}) {
  const program = `
import hashlib, importlib.util, json, sys, tempfile, types
fake_sign = lambda key, text: "0x" + hashlib.sha256((key + "|" + text).encode()).hexdigest()
class Account:
    @staticmethod
    def from_key(key):
        return types.SimpleNamespace(address="0x" + hashlib.sha256(key.encode()).hexdigest()[:40])
eth = types.ModuleType("eth_account")
eth.Account = Account
messages = types.ModuleType("eth_account.messages")
messages.encode_defunct = lambda text: text
eth.messages = messages
sys.modules["eth_account"] = eth
sys.modules["eth_account.messages"] = messages
spec = importlib.util.spec_from_file_location("refresh", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.sign_personal_message = fake_sign
module.subprocess.run = lambda *a, **k: types.SimpleNamespace(stdout=sys.argv[2])
module.PUBLISHED_STATE_FILE = tempfile.mkdtemp() + "/published.json"
posted = []
module.post_json = lambda url, body: (posted.append(body) or (200, {}))
module.get_json = lambda url: {"posts": []}
key = "0x" + "11" * 32
result = module.attempt_publish({}, key, Account.from_key(key).address, "relay:orbitdb-relay:orbitdb-relay:x",
    "channel", "ref", module.POST_TYPE, "https://aleph.invalid", True)
again = module.attempt_publish({}, key, Account.from_key(key).address, "relay:orbitdb-relay:orbitdb-relay:x",
    "channel", "ref", module.POST_TYPE, "https://aleph.invalid", True)
content = json.loads(posted[0]["message"]["item_content"])["content"] if posted else None
proof = content["relayProof"] if content else None
print(json.dumps({
    "result": result, "again": again, "posts": len(posted), "content": content,
    "proofSignatureCoversPayload": bool(proof) and proof["signature"] == fake_sign(key, module.json_dumps(proof["payload"])),
}))
`;
  const { stdout } = await execFileAsync("python3", ["-c", program, REFRESH, JSON.stringify(metadata)], {
    env: { ...process.env, ...env },
  });
  return JSON.parse(stdout);
}

test("attempt_publish posts the whole list and signs it in the relay proof", async () => {
  const out = await attemptPublish({
    peer_id: PEER,
    probe_multiaddrs: [TCP, PROXY_V4, PROXY_V6, AUTOTLS, QUIC],
    browser_bootstrap_multiaddrs: [PROXY_V4, PROXY_V6, AUTOTLS, PLAIN_WS],
  });
  const list = [PROXY_V4, PROXY_V6, AUTOTLS, TCP, QUIC];
  assert.equal(out.posts, 1);
  assert.equal(out.result.status, "published");
  assert.deepEqual(out.content.multiaddrs, list);
  assert.deepEqual(out.content.relayProof.payload.multiaddrs, list);
  assert.equal(out.proofSignatureCoversPayload, true);
  assert.equal(out.content.browserMultiaddrs, null);
  assert.equal("browserMultiaddrs" in out.content.relayProof.payload, false);
  assert.deepEqual(out.result.publishedMultiaddrs, list);
  assert.deepEqual(out.result.publishedBrowserMultiaddrs, [PROXY_V4, PROXY_V6, AUTOTLS]);
  // The same registration is not posted again while it is fresh.
  assert.equal(out.again.status, "unchanged");
  assert.deepEqual(out.again.publishedMultiaddrs, list);
});

test("attempt_publish waits while no secure browser address exists, whatever servers could dial", async () => {
  const out = await attemptPublish({
    peer_id: PEER,
    probe_multiaddrs: [TCP, QUIC],
    browser_bootstrap_multiaddrs: [PLAIN_WS],
  });
  assert.equal(out.posts, 0);
  assert.equal(out.result, null);
});

test("attempt_publish with the server limit at 0 posts the browser addresses alone", async () => {
  const out = await attemptPublish(
    {
      peer_id: PEER,
      probe_multiaddrs: [TCP, PROXY_V4, QUIC],
      browser_bootstrap_multiaddrs: [PROXY_V4],
    },
    limit(0),
  );
  assert.deepEqual(out.content.multiaddrs, [PROXY_V4]);
  assert.deepEqual(out.content.relayProof.payload.multiaddrs, [PROXY_V4]);
});

// A relay on a node that passes inbound IPv6, deployed with raw IPv6 on (#284).
const AUTOTLS_V6 = `/ip6/2a0e:97c0:3e3:2b2::1/tcp/9092/tls/sni/${HOST}/ws/p2p/${PEER}`;
const PLAIN_WS_V6 = `/ip6/2a0e:97c0:3e3:2b2::1/tcp/9092/ws/p2p/${PEER}`;
const TCP_V6 = `/ip6/2a0e:97c0:3e3:2b2::1/tcp/9091/p2p/${PEER}`;

test("the secure WebSocket on the relay's own IPv6 address gets a place beside the three", async () => {
  const browser = [PROXY_V4, PROXY_V6, AUTOTLS, AUTOTLS_V6, PLAIN_WS, PLAIN_WS_V6];
  const [list, browserSelected] = await published([TCP, TCP_V6, QUIC], browser);
  // The proxy name and the IPv4 AutoTLS address fill the three, as before.
  assert.deepEqual(browserSelected, [PROXY_V4, PROXY_V6, AUTOTLS, AUTOTLS_V6]);
  assert.deepEqual(list, [PROXY_V4, PROXY_V6, AUTOTLS, AUTOTLS_V6, TCP, QUIC]);
});

test("a relay without an IPv6 address of its own lists what it listed before", async () => {
  // A plain WebSocket on IPv6 is not a way in from an https page.
  const [, browserSelected] = await published([TCP], [PROXY_V4, PROXY_V6, AUTOTLS, PLAIN_WS, PLAIN_WS_V6]);
  assert.deepEqual(browserSelected, [PROXY_V4, PROXY_V6, AUTOTLS]);
  // Chosen within the three already: listed once.
  assert.deepEqual((await published([], [PROXY_V4, AUTOTLS_V6]))[1], [PROXY_V4, AUTOTLS_V6]);
  // An address that is not public stays out, here as everywhere.
  const local = `/ip6/fd00::1/tcp/9092/tls/sni/${HOST}/ws/p2p/${PEER}`;
  assert.deepEqual((await published([], [PROXY_V4, PROXY_V6, AUTOTLS, local]))[1], [PROXY_V4, PROXY_V6, AUTOTLS]);
});
