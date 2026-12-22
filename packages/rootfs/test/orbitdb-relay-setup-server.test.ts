import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const SETUP_SERVER = fileURLToPath(
  new URL("../reference/orbitdb-relay/rootfs/orbitdb-relay-setup-server.py", import.meta.url),
);
const PYTHON = process.env.PYTHON ?? "python3";
const SSH_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyMaterialOnlyForTests nico@example";

// Runs `_configure_refusal(secret, payload)` in the setup server against a
// temporary authorized_keys and env file, and returns its answer.
async function refusal(args: {
  authorizedKeys: string;
  secret?: string | null;
  payload?: Record<string, unknown>;
  env?: string;
}): Promise<{ refusal: string | null; ethAccount: boolean }> {
  const dir = await mkdtemp(path.join(tmpdir(), "orbitdb-setup-"));
  try {
    const keysFile = path.join(dir, "authorized_keys");
    const envFile = path.join(dir, "env");
    await writeFile(keysFile, args.authorizedKeys);
    await writeFile(envFile, args.env ?? "");
    const program = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("setup_server", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
try:
    import eth_account  # noqa: F401
    eth = True
except ImportError:
    eth = False
print(json.dumps({"refusal": module._configure_refusal(json.loads(sys.argv[2]), json.loads(sys.argv[3])), "ethAccount": eth}))
`;
    const { stdout } = await execFileAsync(
      PYTHON,
      ["-c", program, SETUP_SERVER, JSON.stringify(args.secret ?? null), JSON.stringify(args.payload ?? {})],
      { env: { ...process.env, AUTHORIZED_KEYS_FILE: keysFile, ENV_FILE: envFile } },
    );
    return JSON.parse(stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const OWNER = "0x2bd014b41fea490320187b5fadf413dab88f7628";
const secret = "a".repeat(64);
const digest = createHash("sha256").update(secret).digest("hex");
const markedKeys = `${SSH_KEY} aleph-setup:${OWNER}:${digest}\n`;

test("a guest deployed without a setup marker accepts configuration as before", async () => {
  const result = await refusal({ authorizedKeys: `${SSH_KEY}\n` });
  assert.equal(result.refusal, null);
});

test("a marked guest accepts the deployer's secret and refuses anything else", async () => {
  assert.equal((await refusal({ authorizedKeys: markedKeys, secret })).refusal, null);
  assert.match(String((await refusal({ authorizedKeys: markedKeys, secret: "b".repeat(64) })).refusal), /setup secret/);
  assert.match(String((await refusal({ authorizedKeys: markedKeys })).refusal), /setup secret/);
});

// Signs with eth-account, as the relay image would verify with it. Without
// eth-account (not installed on CI runners) the case is skipped.
test("a marked guest accepts an owner authorization for the publisher key it installs", async (t) => {
  const program = `
import base64, hashlib, importlib.util, json, os, sys, tempfile
try:
    from eth_account import Account
    from eth_account.messages import encode_defunct
except ImportError:
    print(json.dumps({"skip": True}))
    sys.exit(0)

owner, publisher, stranger = Account.create(), Account.create(), Account.create()
directory = tempfile.mkdtemp()
keys_file = os.path.join(directory, "authorized_keys")
env_file = os.path.join(directory, "env")
digest = hashlib.sha256(b"${secret}").hexdigest()
with open(keys_file, "w") as handle:
    handle.write("${SSH_KEY} aleph-setup:%s:%s\\n" % (owner.address.lower(), digest))
os.environ["AUTHORIZED_KEYS_FILE"] = keys_file
os.environ["ENV_FILE"] = env_file
open(env_file, "w").close()

spec = importlib.util.spec_from_file_location("setup_server", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

payload = {
    "ownerAddress": owner.address,
    "publisherAddress": publisher.address,
    "peerId": "12D3KooWTestPeer",
    "registrationId": "relay:orbitdb-relay:orbitdb-relay:hash",
    "profile": "orbitdb-relay",
    "instanceItemHash": "hash",
    "issuedAt": 1794743425554,
}

def authorization(signer):
    message = json.dumps(payload, separators=(",", ":"))
    signature = signer.sign_message(encode_defunct(text=message)).signature.hex()
    record = {"scheme": "personal_sign", "payload": payload, "signature": "0x" + signature.removeprefix("0x")}
    return base64.b64encode(json.dumps(record).encode()).decode()

results = {
    "valid": module._configure_refusal(None, {
        "bootstrap_publisher_private_key": publisher.key.hex(),
        "bootstrap_owner_authorization_b64": authorization(owner),
    }),
    "stranger": module._configure_refusal(None, {
        "bootstrap_publisher_private_key": publisher.key.hex(),
        "bootstrap_owner_authorization_b64": authorization(stranger),
    }),
    "replayed": module._configure_refusal(None, {
        "bootstrap_publisher_private_key": Account.create().key.hex(),
        "bootstrap_owner_authorization_b64": authorization(owner),
    }),
}
with open(env_file, "w") as handle:
    handle.write("ALEPH_BOOTSTRAP_PUBLISHER_PRIVATE_KEY=%s\\n" % publisher.key.hex())
results["second_pass"] = module._configure_refusal(None, {
    "bootstrap_owner_authorization_b64": authorization(owner),
})
print(json.dumps(results))
`;
  const { stdout } = await execFileAsync(PYTHON, ["-c", program, SETUP_SERVER]);
  const results = JSON.parse(stdout);
  if (results.skip) {
    t.skip("eth-account is not installed here; the relay image has it");
    return;
  }
  assert.equal(results.valid, null);
  // Signed by someone other than the owner in the marker.
  assert.match(String(results.stranger), /setup secret/);
  // The owner's authorization, replayed with a different publisher key.
  assert.match(String(results.replayed), /does not name the publisher key/);
  // No key in the request: the publisher key already installed counts.
  assert.equal(results.second_pass, null);
});

// Runs `_handle_metadata` against a ready metadata file with a fake server and
// reports when it would shut down: at once, after the keep-open timer, or not.
async function metadataShutdown(paths: string[]): Promise<{ answers: number[]; shutdownAfter: (number | null)[] }> {
  const dir = await mkdtemp(path.join(tmpdir(), "orbitdb-setup-meta-"));
  try {
    const metadataFile = path.join(dir, "metadata.json");
    await writeFile(metadataFile, JSON.stringify({ peer_id: "12D3KooWExample" }));
    const program = `
import importlib.util, json, sys, time
spec = importlib.util.spec_from_file_location("setup_server", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module._stop_bootstrap_service = lambda: None
events = []
class FakeServer:
    def shutdown(self):
        events.append(time.monotonic())
answers, shutdown_after = [], []
handler = module.Handler.__new__(module.Handler)
handler.server = FakeServer()
handler._send_json = lambda status, payload: answers.append(status)
for raw_path in json.loads(sys.argv[2]):
    events.clear()
    start = time.monotonic()
    handler.path = raw_path
    handler._handle_metadata()
    time.sleep(0.5)
    shutdown_after.append(round(events[0] - start, 1) if events else None)
print(json.dumps({"answers": answers, "shutdownAfter": shutdown_after}))
`;
    const { stdout } = await execFileAsync(PYTHON, ["-c", program, SETUP_SERVER, JSON.stringify(paths)], {
      env: { ...process.env, METADATA_FILE: metadataFile, METADATA_KEEP_OPEN_SECONDS: "0.2" },
    });
    return JSON.parse(stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("GET /metadata ends the setup phase at once", async () => {
  const result = await metadataShutdown(["/metadata"]);
  assert.deepEqual(result.answers, [200]);
  assert.equal(result.shutdownAfter[0], 0);
});

test("GET /metadata?keep_open=1 leaves the setup server open for the owner authorization, on a timer", async () => {
  const result = await metadataShutdown(["/metadata?keep_open=1"]);
  assert.deepEqual(result.answers, [200]);
  // Not at once: only when METADATA_KEEP_OPEN_SECONDS (0.2 s here) runs out.
  assert.ok(result.shutdownAfter[0] !== null && result.shutdownAfter[0] >= 0.2, JSON.stringify(result));
});

// What the setup server hands to orbitdb-relay-configure.sh: from a pulled
// record, and from a POST /configure body (the script itself is not run).
async function configureArgs(args: {
  record?: Record<string, unknown>;
  body?: Record<string, unknown>;
}): Promise<{ fromRecord: string[] | null; fromBody: string[] | null; status: number | null }> {
  const dir = await mkdtemp(path.join(tmpdir(), "orbitdb-setup-args-"));
  try {
    const keysFile = path.join(dir, "authorized_keys");
    await writeFile(keysFile, `${SSH_KEY}\n`);
    const program = `
import importlib.util, io, json, sys, types
spec = importlib.util.spec_from_file_location("setup_server", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
record, body = json.loads(sys.argv[2]), json.loads(sys.argv[3])
result = {"fromRecord": None, "fromBody": None, "status": None}
if record is not None:
    result["fromRecord"] = module._build_configure_args_from_record(record)[1:]
if body is not None:
    ran = []
    module.subprocess.run = lambda args, **_: ran.append(args) or types.SimpleNamespace(stdout="", stderr="")
    module._clear_metadata_state = lambda: None
    module._generate_metadata_files = lambda: None
    raw = json.dumps(body).encode()
    handler = module.Handler.__new__(module.Handler)
    handler.path = "/configure"
    handler.headers = {"Content-Length": str(len(raw))}
    handler.rfile = io.BytesIO(raw)
    statuses = []
    handler._send_json = lambda status, payload: statuses.append(status)
    handler.do_POST()
    result["status"] = statuses[0] if statuses else None
    result["fromBody"] = ran[0][1:] if ran else None
print(json.dumps(result))
`;
    const { stdout } = await execFileAsync(
      PYTHON,
      ["-c", program, SETUP_SERVER, JSON.stringify(args.record ?? null), JSON.stringify(args.body ?? null)],
      { env: { ...process.env, AUTHORIZED_KEYS_FILE: keysFile, ENV_FILE: path.join(dir, "env") } },
    );
    return JSON.parse(stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const RECORD_RUNTIME = {
  publicIpv4: "1.2.3.4",
  publicIpv6: "2001:db8::5",
  mappedPorts: { "9091": { host: 24010 }, "9092": { host: 24011 } },
};
const BODY = { public_ipv4: "1.2.3.4", public_ipv6: "2001:db8::5", tcp_port: 24010, ws_port: 24011 };

test("the deployer's word on raw IPv6 reaches the configure script, and only a JSON boolean is one", async () => {
  const on = "--announce-public-ipv6";
  const off = "--no-announce-public-ipv6";
  const said = (args: string[] | null) => (args ?? []).filter((arg) => arg === on || arg === off);

  // Nothing said: the image's own setting stands, which is on.
  const silent = await configureArgs({ record: { runtime: RECORD_RUNTIME }, body: BODY });
  assert.equal(silent.status, 200);
  assert.deepEqual(said(silent.fromRecord), []);
  assert.deepEqual(said(silent.fromBody), []);
  assert.ok(silent.fromBody?.includes("--public-ipv6"));

  for (const [value, flag] of [[true, on], [false, off]] as const) {
    const told = await configureArgs({
      record: { runtime: { ...RECORD_RUNTIME, announcePublicIpv6: value } },
      body: { ...BODY, announce_public_ipv6: value },
    });
    assert.equal(told.status, 200);
    assert.deepEqual(said(told.fromRecord), [flag]);
    assert.deepEqual(said(told.fromBody), [flag]);
  }

  for (const value of ["false", "true", 0, 1, null]) {
    const other = await configureArgs({
      record: { runtime: { ...RECORD_RUNTIME, announcePublicIpv6: value } },
      body: { ...BODY, announce_public_ipv6: value },
    });
    assert.deepEqual(said(other.fromRecord), [], JSON.stringify(value));
    assert.deepEqual(said(other.fromBody), [], JSON.stringify(value));
  }
});
