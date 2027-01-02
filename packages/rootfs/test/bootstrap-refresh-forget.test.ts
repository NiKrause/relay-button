import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const SCRIPTS = [
  "orbitdb-relay/rootfs/orbitdb-relay-bootstrap-refresh.py",
  "uc-go-peer/rootfs/uc-go-peer-bootstrap-refresh.py",
];

// Made-up addresses.
const RELAY = "0x00000000000000000000000000000000000000D1";
const DEPLOYER = "0x00000000000000000000000000000000000000A5";
const OTHER_RELAY = "0x00000000000000000000000000000000000000D2";

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

/** A post as Aleph's posts.json lists it. */
function post(item_hash: string, sender: string, publisherAddress: string, updatedAt: number) {
  const content = { publisherAddress, peerId: "peer", registrationId: "relay", updatedAt };
  return {
    item_hash,
    sender,
    address: sender,
    item_content: JSON.stringify({ type: "relay-bootstrap-v2", content }),
  };
}

const POSTS = [
  post("own-current", RELAY, RELAY, NOW),
  post("own-recent", RELAY, RELAY, NOW - 1 * HOUR),
  post("own-stale", RELAY, RELAY, NOW - 7 * HOUR),
  // The sender's address in another spelling is the same account.
  post("own-older", RELAY.toLowerCase(), RELAY, NOW - 13 * HOUR),
  // What the deploy posts in this relay's name, from its own account.
  post("deploy-stale", DEPLOYER, RELAY, NOW - 13 * HOUR),
  post("other-stale", OTHER_RELAY, OTHER_RELAY, NOW - 13 * HOUR),
];

async function hashesToForget(script: string): Promise<string[]> {
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ posts: POSTS }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const program = `
import importlib.util, json, sys, types
# Nothing is signed here: eth-account, which the guest has, is stubbed.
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
print(json.dumps(module.fetch_previous_hashes(
    sys.argv[2], "channel", "ref", "relay-bootstrap-v2", sys.argv[3], "own-current", int(sys.argv[4])
)))
`;
  try {
    const { stdout } = await execFileAsync("python3", [
      "-c",
      program,
      fileURLToPath(new URL(`../reference/${script}`, import.meta.url)),
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      RELAY,
      String(NOW),
    ]);
    return JSON.parse(stdout) as string[];
  } finally {
    server.close();
  }
}

for (const script of SCRIPTS) {
  // Aleph rejects a whole FORGET when one of its hashes was sent by somebody else.
  test(`${script.split("/")[0]} forgets its own stale registrations and nobody else's`, async () => {
    assert.deepEqual(await hashesToForget(script), ["own-stale", "own-older"]);
  });
}
