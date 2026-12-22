import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIGURE_SCRIPT = path.resolve(
  TEST_DIR,
  "../reference/orbitdb-relay/rootfs/orbitdb-relay-configure.sh",
);

const ARGS = [
  "--public-ipv4", "1.2.3.4",
  "--public-ipv6", "2001:db8::5",
  "--tcp-port", "24010",
  "--ws-port", "24011",
  "--quic-port", "24014",
  "--proxy-hostname", "foo-bar-baz-qux.2n6.me",
  "--no-start",
];

async function configure(extraEnv: Record<string, string> = {}, extraArgs: string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "orbitdb-relay-configure-"));
  const envFile = path.join(dir, "orbitdb-relay");
  const env = {
    ...process.env,
    ENV_FILE: envFile,
    READY_FILE: path.join(dir, "ready"),
    AUTOTLS_READY_FILE: path.join(dir, "autotls-ready"),
    AUTOTLS_ZONE_FILE: path.join(dir, "autotls-zone"),
    AUTOTLS_HOSTS_FILE: path.join(dir, "autotls-hosts"),
    CADDY_READY_FILE: path.join(dir, "caddy-ready"),
    CADDYFILE: path.join(dir, "Caddyfile"),
    ...extraEnv,
  };
  const child = spawn("bash", [CONFIGURE_SCRIPT, ...ARGS, ...extraArgs], { env });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.equal(code, 0, stderr);

  const values = new Map<string, string>();
  for (const line of (await readFile(envFile, "utf8")).split("\n")) {
    const index = line.indexOf("=");
    if (index > 0 && !line.startsWith("#")) values.set(line.slice(0, index), line.slice(index + 1));
  }
  await rm(dir, { recursive: true, force: true });
  return {
    announce: (values.get("VITE_APPEND_ANNOUNCE") ?? "").split(",").filter(Boolean),
    values,
  };
}

test("orbitdb-relay announces no raw IPv6 address and does not listen on IPv6 by default", async () => {
  // Whether inbound IPv6 reaches the relay's ports depends on the node (#284):
  // on one that drops it, a raw /ip6 address is a dead one. Off unless asked for.
  const { announce, values } = await configure();

  assert.deepEqual(
    announce.filter((addr) => addr.startsWith("/ip6/")),
    [],
  );
  // libp2p announces the global IPv6 of every interface it listens on, so
  // dropping the announce entries alone would not keep the address out.
  assert.equal(values.get("RELAY_DISABLE_IPV6"), "1");
  // The 2n6 proxy is the IPv6 path that works, and stays.
  assert.ok(announce.includes("/dns6/foo-bar-baz-qux.2n6.me/tcp/443/tls/ws"));
  assert.ok(announce.includes("/ip4/1.2.3.4/tcp/24010"));
  assert.equal(values.get("PUBLIC_IPV6"), "2001:db8::5");
});

test("ANNOUNCE_PUBLIC_IPV6=1 brings the IPv6 addresses back on the internal ports", async () => {
  const { announce, values } = await configure({ ANNOUNCE_PUBLIC_IPV6: "1" });

  assert.deepEqual(
    announce.filter((addr) => addr.startsWith("/ip6/")),
    [
      "/ip6/2001:db8::5/tcp/9091",
      "/ip6/2001:db8::5/tcp/9092/ws",
      "/ip6/2001:db8::5/udp/9094/quic-v1",
    ],
  );
  assert.equal(values.get("RELAY_DISABLE_IPV6"), "0");
});

test("--announce-public-ipv6 is the same switch, for a deploy to set", async () => {
  // The setup server starts the script with arguments and no environment of
  // the deployer's, so the variable alone could not be set by a deploy (#284).
  const flagged = await configure({}, ["--announce-public-ipv6"]);
  const byVariable = await configure({ ANNOUNCE_PUBLIC_IPV6: "1" });

  assert.deepEqual(flagged.announce, byVariable.announce);
  assert.equal(flagged.values.get("RELAY_DISABLE_IPV6"), "0");
  // The guest ports, not the mapped ones: IPv6 is routed, with no port mapping.
  assert.ok(flagged.announce.includes("/ip6/2001:db8::5/tcp/9092/ws"));
  assert.ok(!flagged.announce.some((addr) => addr.startsWith("/ip6/") && addr.includes("/24011")));
});

/** Renders the Caddyfile the guest writes, from the template in the configure script. */
async function renderCaddyfile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "orbitdb-relay-caddy-"));
  const caddyfile = path.join(dir, "Caddyfile");
  // Only the template function: the rest of the script configures a guest.
  const script =
    `source <(awk '/^write_caddyfile\\(\\)/{on=1} on{print} on&&/^EOF$/{e=1} e&&/^}$/{exit}' "$1")\n` +
    `write_caddyfile foo-bar-baz-qux.2n6.me\n`;
  const child = spawn("bash", ["-c", script, "render", CONFIGURE_SCRIPT], {
    env: { ...process.env, CADDYFILE: caddyfile },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.equal(code, 0, stderr);
  const text = await readFile(caddyfile, "utf8");
  await rm(dir, { recursive: true, force: true });
  return text;
}

/** The body of the `handle <path> { ... }` block, without nested blocks' closing braces confusing it. */
function handleBlock(caddyfile: string, route: string): string {
  const start = caddyfile.indexOf(`  handle ${route} {\n`);
  assert.ok(start >= 0, `no handle ${route} block`);
  const end = caddyfile.indexOf("\n  }\n", start);
  return caddyfile.slice(start, end);
}

test("the proxy never forwards the relay's unfiltered database listing", async () => {
  const pinning = handleBlock(await renderCaddyfile(), "/pinning/*");
  assert.match(pinning, /@fullDbListing \{\n\s+path \/pinning\/databases\n/);
  // Only a filter with content counts: an empty or whitespace-only one is
  // read by the relay as "no filter", i.e. the full listing.
  assert.ok(
    pinning.includes(
      'not expression `{query.address}.matches("[A-Za-z0-9]") || {query.dbAddress}.matches("[A-Za-z0-9]")`',
    ),
  );
  assert.ok(
    pinning.indexOf("respond @fullDbListing 404") < pinning.indexOf("reverse_proxy"),
    "the refusal has to come before the proxy",
  );
});

test("the proxy answers /ipfs/ itself and forwards it nowhere", async () => {
  const ipfs = handleBlock(await renderCaddyfile(), "/ipfs/*");
  assert.match(ipfs, /respond 404/);
  assert.doesNotMatch(ipfs, /reverse_proxy/);
});

test("the image keeps the relay's HTTP API on loopback with its IPFS gateway off", async () => {
  const bootstrap = await readFile(
    path.resolve(TEST_DIR, "../reference/orbitdb-relay/rootfs/orbitdb-relay-bootstrap.sh"),
    "utf8",
  );
  assert.match(bootstrap, /^write_env_var "METRICS_HOST" "127\.0\.0\.1"$/m);
  assert.match(bootstrap, /^write_env_var "RELAY_IPFS_GATEWAY" "off"$/m);
  assert.doesNotMatch(bootstrap, /^write_env_var "RELAY_PINNING_LIST_ALL"/m);

  const contract = JSON.parse(
    await readFile(path.resolve(TEST_DIR, "../reference/orbitdb-relay/contract.json"), "utf8"),
  ) as { ports: Array<{ port: number }> };
  assert.ok(
    !contract.ports.some((entry) => entry.port === 9090),
    "the unauthenticated HTTP port must not be port-forwarded; Caddy on 443 reaches it on loopback",
  );
});
