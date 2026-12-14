import test from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";

import {
  createAlephRelayCache,
  discoverAlephBootstrapMultiaddrs,
  discoverAlephBootstrapMultiaddrsCached,
  discoverAlephBootstrapRecords,
  fetchAlephBootstrapPosts,
  memoryRelayCacheStorage,
  recoverRelayBootstrapOwnerAddress,
  selectTrustedRelayBootstrapPosts,
  verifyRelayBootstrapDualKeyContent,
} from "../dist/index.js";

// Readers check before they choose, and can name the owner they trust.

const PEER = "12D3KooWMEf6tc9RuJghTGPgbfBQfdjTWApppnabrbHz4ketNWUk";
const OTHER_PEER = "12D3KooWRWuptRiwfJmpQgtj3A5xZ36GFkHQSm2dzkwhDeGLvbyT";
const REGISTRATION = "relay:orbitdb-relay:orbitdb-relay:instance-1";
const addrOf = (host, peerId = PEER) => `/dns4/${host}/tcp/443/tls/ws/p2p/${peerId}`;

const owner = privateKeyToAccount("0x1111111111111111111111111111111111111111111111111111111111111111");
const publisher = privateKeyToAccount("0x2222222222222222222222222222222222222222222222222222222222222222");
const otherOwner = privateKeyToAccount("0x3333333333333333333333333333333333333333333333333333333333333333");
const otherPublisher = privateKeyToAccount("0x4444444444444444444444444444444444444444444444444444444444444444");

/**
 * A dual-key registration as a guest publishes it. `signedBy` signs the owner
 * authorization; `namedOwner` is the address the record's fields give.
 */
async function attested({
  host,
  updatedAt,
  peerId = PEER,
  registrationId = REGISTRATION,
  profile = "orbitdb-relay",
  signedBy = owner,
  namedOwner = signedBy.address,
  contentOwner = namedOwner,
  publishedBy = publisher,
}) {
  const addr = addrOf(host, peerId);
  const authorizationPayload = {
    ownerAddress: namedOwner,
    publisherAddress: publishedBy.address,
    peerId,
    registrationId,
    profile,
    version: null,
    instanceItemHash: null,
    issuedAt: updatedAt - 60_000,
    expiresAt: null,
  };
  const proofPayload = { peerId, multiaddrs: [addr], registrationId, profile, version: null, updatedAt };
  return {
    peerId,
    multiaddrs: [addr],
    browserMultiaddrs: null,
    registrationId,
    profile,
    version: null,
    ownerAddress: contentOwner,
    publisherAddress: publishedBy.address,
    authorization: {
      scheme: "personal_sign",
      payload: authorizationPayload,
      signature: await signedBy.signMessage({ message: JSON.stringify(authorizationPayload) }),
    },
    relayProof: {
      scheme: "personal_sign",
      payload: proofPayload,
      signature: await publishedBy.signMessage({ message: JSON.stringify(proofPayload) }),
    },
    updatedAt,
  };
}

/** A registration with no attestation: the Aleph sender is all that vouches for it. */
function walletSigned({ host, updatedAt, peerId = PEER, registrationId = REGISTRATION, profile = "orbitdb-relay", ownerAddress }) {
  return {
    peerId,
    multiaddrs: [addrOf(host, peerId)],
    registrationId,
    profile,
    ...(ownerAddress ? { ownerAddress } : {}),
    updatedAt,
  };
}

function registryFetch(contents) {
  const calls = { count: 0 };
  const fetchImpl = async () => {
    calls.count += 1;
    const posts = contents.map((content, index) => ({
      item_hash: `item-${index}`,
      hash: `item-${index}`,
      address: content.publisherAddress ?? otherPublisher.address,
      type: "relay-bootstrap-v2",
      ref: "simple-todo-bootstrap",
      time: content.updatedAt / 1000,
      content,
    }));
    return new Response(JSON.stringify({ posts }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetchImpl, calls };
}

const discover = (contents, options = {}) =>
  discoverAlephBootstrapMultiaddrs({ fetch: registryFetch(contents).fetch, ...options });

test("with the attestation required, an older attested record is taken over a newer one without", async () => {
  const now = Date.now();
  const contents = [
    walletSigned({ host: "newer.example.com", updatedAt: now - 1_000 }),
    await attested({ host: "older.example.com", updatedAt: now - 60_000 }),
  ];
  assert.deepEqual(await discover(contents, { requireDualKeyAttestation: true }), [addrOf("older.example.com")]);
});

test("without the attestation required, an older record that verifies is taken over a newer one that does not", async () => {
  const now = Date.now();
  const newer = await attested({ host: "newer.example.com", updatedAt: now - 1_000 });
  // The list was changed after the relay proof was signed.
  newer.multiaddrs = [addrOf("changed.example.com")];
  const contents = [newer, await attested({ host: "older.example.com", updatedAt: now - 60_000 })];
  assert.deepEqual(await discover(contents), [addrOf("older.example.com")]);
  assert.deepEqual(await discover(contents, { requireDualKeyAttestation: true }), [addrOf("older.example.com")]);
});

test("the newest record that passes is the one taken, not an older one", async () => {
  const now = Date.now();
  const contents = [
    await attested({ host: "older.example.com", updatedAt: now - 60_000 }),
    await attested({ host: "newest.example.com", updatedAt: now - 1_000 }),
    await attested({ host: "middle.example.com", updatedAt: now - 30_000 }),
  ];
  assert.deepEqual(await discover(contents, { requireDualKeyAttestation: true }), [addrOf("newest.example.com")]);
  const records = await discoverAlephBootstrapRecords({ fetch: registryFetch(contents).fetch });
  assert.equal(records.length, 1);
});

test("a newer record of the registration under another profile does not stand in for it", async () => {
  const now = Date.now();
  const contents = [
    walletSigned({ host: "newer.example.com", updatedAt: now - 1_000, profile: "uc-go-peer" }),
    await attested({ host: "older.example.com", updatedAt: now - 60_000 }),
  ];
  assert.deepEqual(await discover(contents, { profile: "orbitdb-relay" }), [addrOf("older.example.com")]);
});

test("each registration is chosen by itself", async () => {
  const now = Date.now();
  const posts = await fetchAlephBootstrapPosts({
    fetch: registryFetch([
      walletSigned({ host: "a-newer.example.com", updatedAt: now - 1_000 }),
      await attested({ host: "a-older.example.com", updatedAt: now - 60_000 }),
      await attested({
        host: "b.example.com",
        updatedAt: now - 2_000,
        peerId: OTHER_PEER,
        registrationId: "relay:orbitdb-relay:orbitdb-relay:instance-2",
      }),
    ]).fetch,
  });
  const selected = await selectTrustedRelayBootstrapPosts(posts, { requireDualKeyAttestation: true });
  assert.deepEqual(
    selected.map((post) => post.content.multiaddrs[0]),
    [addrOf("b.example.com", OTHER_PEER), addrOf("a-older.example.com")],
  );
});

test("trustedOwnerAddresses takes the record its owner signed, whatever the letter case", async () => {
  const now = Date.now();
  const contents = [await attested({ host: "trusted.example.com", updatedAt: now - 1_000 })];
  for (const trustedOwnerAddresses of [
    owner.address,
    owner.address.toLowerCase(),
    `0x${owner.address.slice(2).toUpperCase()}`,
    [otherPublisher.address, owner.address],
  ]) {
    assert.deepEqual(await discover(contents, { trustedOwnerAddresses }), [addrOf("trusted.example.com")]);
  }
});

test("trustedOwnerAddresses leaves out another owner's record, complete as its attestation is", async () => {
  const now = Date.now();
  const contents = [
    await attested({ host: "other.example.com", updatedAt: now - 1_000, signedBy: otherOwner, publishedBy: otherPublisher }),
  ];
  // It verifies; it is only not from the owner the caller named.
  assert.deepEqual(await discover(contents, { requireDualKeyAttestation: true }), [addrOf("other.example.com")]);
  assert.deepEqual(await discover(contents, { trustedOwnerAddresses: owner.address }), []);
});

test("trustedOwnerAddresses goes by the signature, not by the ownerAddress field", async () => {
  const now = Date.now();
  // Both ownerAddress fields name the trusted owner; another key signed.
  const named = await attested({
    host: "named.example.com",
    updatedAt: now - 1_000,
    signedBy: otherOwner,
    namedOwner: owner.address,
    publishedBy: otherPublisher,
  });
  // The content names the trusted owner; the authorization is another owner's own.
  const contentOnly = await attested({
    host: "content-only.example.com",
    updatedAt: now - 2_000,
    registrationId: "relay:orbitdb-relay:orbitdb-relay:instance-2",
    signedBy: otherOwner,
    contentOwner: owner.address,
    publishedBy: otherPublisher,
  });
  assert.deepEqual(await discover([named, contentOnly], { trustedOwnerAddresses: owner.address }), []);
  assert.equal((await recoverRelayBootstrapOwnerAddress(named.authorization)).toLowerCase(), otherOwner.address.toLowerCase());
  // Not turned off by the option that skips verification.
  assert.deepEqual(
    await discover([named, contentOnly], { trustedOwnerAddresses: owner.address, verifyDualKeyAttestation: false }),
    [],
  );
});

test("trustedOwnerAddresses requires the attestation", async () => {
  const now = Date.now();
  const contents = [walletSigned({ host: "plain.example.com", updatedAt: now - 1_000, ownerAddress: owner.address })];
  assert.deepEqual(await discover(contents), [addrOf("plain.example.com")]);
  assert.deepEqual(await discover(contents, { trustedOwnerAddresses: owner.address }), []);
  assert.deepEqual(
    await discover(contents, { trustedOwnerAddresses: owner.address, requireDualKeyAttestation: false }),
    [],
  );
});

test("with a trusted owner named, its older record is taken over newer records of others", async () => {
  const now = Date.now();
  const contents = [
    walletSigned({ host: "plain.example.com", updatedAt: now - 1_000, ownerAddress: owner.address }),
    await attested({ host: "other.example.com", updatedAt: now - 2_000, signedBy: otherOwner, publishedBy: otherPublisher }),
    await attested({ host: "trusted.example.com", updatedAt: now - 60_000 }),
  ];
  assert.deepEqual(await discover(contents, { trustedOwnerAddresses: [owner.address] }), [addrOf("trusted.example.com")]);
});

test("an empty list of trusted owners accepts none, and an entry that is no address is refused", async () => {
  const now = Date.now();
  const contents = [await attested({ host: "trusted.example.com", updatedAt: now - 1_000 })];
  assert.deepEqual(await discover(contents, { trustedOwnerAddresses: [] }), []);
  await assert.rejects(discover(contents, { trustedOwnerAddresses: ["0x1234"] }), /not an EVM address/);
  await assert.rejects(discover(contents, { trustedOwnerAddresses: "" }), /not an EVM address/);
  assert.throws(() => createAlephRelayCache({ storage: memoryRelayCacheStorage(), trustedOwnerAddresses: ["owner"] }), /not an EVM address/);
});

test("verifyRelayBootstrapDualKeyContent checks the trusted owner when one is named", async () => {
  const now = Date.now();
  const [post] = await fetchAlephBootstrapPosts({
    fetch: registryFetch([await attested({ host: "trusted.example.com", updatedAt: now })]).fetch,
  });
  assert.equal((await verifyRelayBootstrapDualKeyContent(post.content)).ok, true);
  assert.equal(
    (await verifyRelayBootstrapDualKeyContent(post.content, { trustedOwnerAddresses: owner.address.toUpperCase().replace("0X", "0x") })).ok,
    true,
  );
  const other = await verifyRelayBootstrapDualKeyContent(post.content, { trustedOwnerAddresses: otherOwner.address });
  assert.equal(other.ok, false);
  assert.deepEqual(other.errors, ["Owner authorization is not signed by a trusted owner."]);
  assert.equal(await recoverRelayBootstrapOwnerAddress(null), null);
  assert.equal(await recoverRelayBootstrapOwnerAddress({ ...post.content.authorization, signature: "0x00" }), null);
});

async function cacheHolding(contents, options = {}) {
  const storage = memoryRelayCacheStorage();
  const records = await fetchAlephBootstrapPosts({ fetch: registryFetch(contents).fetch });
  await createAlephRelayCache({ storage }).save(records);
  return { storage, cache: createAlephRelayCache({ storage, ...options }) };
}

test("a cache made with trusted owners loads only their records", async () => {
  const now = Date.now();
  const contents = [
    await attested({ host: "trusted.example.com", updatedAt: now - 1_000 }),
    await attested({
      host: "other.example.com",
      updatedAt: now - 2_000,
      peerId: OTHER_PEER,
      registrationId: "relay:orbitdb-relay:orbitdb-relay:instance-2",
      signedBy: otherOwner,
      publishedBy: otherPublisher,
    }),
    walletSigned({ host: "plain.example.com", updatedAt: now - 3_000, registrationId: "relay:orbitdb-relay:orbitdb-relay:instance-3" }),
  ];
  const hosts = (records) => records.map((record) => record.content.multiaddrs[0]);

  assert.equal((await (await cacheHolding(contents)).cache.load()).length, 3);
  assert.deepEqual(hosts(await (await cacheHolding(contents, { requireDualKeyAttestation: true })).cache.load()), [
    addrOf("trusted.example.com"),
    addrOf("other.example.com", OTHER_PEER),
  ]);
  assert.deepEqual(hosts(await (await cacheHolding(contents, { trustedOwnerAddresses: owner.address.toLowerCase() })).cache.load()), [
    addrOf("trusted.example.com"),
  ]);
  assert.deepEqual(await (await cacheHolding(contents, { trustedOwnerAddresses: [] })).cache.load(), []);
});

test("cached discovery puts remembered records through the checks it was asked for", async () => {
  const now = Date.now();
  const remembered = [
    await attested({ host: "other.example.com", updatedAt: now - 2_000, signedBy: otherOwner, publishedBy: otherPublisher }),
    walletSigned({ host: "plain.example.com", updatedAt: now - 3_000, registrationId: "relay:orbitdb-relay:orbitdb-relay:instance-3" }),
  ];
  // A cache the caller made without naming anyone, filled by an earlier start.
  const { cache } = await cacheHolding(remembered);
  const registry = registryFetch([await attested({ host: "trusted.example.com", updatedAt: now - 1_000 })]);

  const open = await discoverAlephBootstrapMultiaddrsCached({ cache, refresh: "never" });
  assert.deepEqual(open.addrs, [addrOf("other.example.com"), addrOf("plain.example.com")]);

  const attestedOnly = await discoverAlephBootstrapMultiaddrsCached({ cache, refresh: "never", requireDualKeyAttestation: true });
  assert.deepEqual(attestedOnly.addrs, [addrOf("other.example.com")]);

  const result = await discoverAlephBootstrapMultiaddrsCached({
    cache,
    fetch: registry.fetch,
    trustedOwnerAddresses: owner.address,
  });
  assert.deepEqual(result.addrs, []);
  assert.equal(result.fromCache, false);
  // Nothing remembered passed, so Aleph is asked, and what it lists replaces the cache.
  assert.deepEqual((await result.refreshed).addrs, [addrOf("trusted.example.com")]);
  assert.equal(registry.calls.count, 1);
  const next = await discoverAlephBootstrapMultiaddrsCached({ cache, refresh: "never", trustedOwnerAddresses: owner.address });
  assert.deepEqual(next.addrs, [addrOf("trusted.example.com")]);
});

test("the default cache of cached discovery carries the trusted owners", async () => {
  const now = Date.now();
  const storage = memoryRelayCacheStorage();
  const original = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  try {
    const registry = registryFetch([
      await attested({ host: "other.example.com", updatedAt: now - 1_000, signedBy: otherOwner, publishedBy: otherPublisher }),
    ]);
    const first = await discoverAlephBootstrapMultiaddrsCached({ fetch: registry.fetch });
    assert.deepEqual((await first.refreshed).addrs, [addrOf("other.example.com")]);
    const second = await discoverAlephBootstrapMultiaddrsCached({ refresh: "never", trustedOwnerAddresses: owner.address });
    assert.deepEqual(second.addrs, []);
    const third = await discoverAlephBootstrapMultiaddrsCached({ refresh: "never", trustedOwnerAddresses: otherOwner.address });
    assert.deepEqual(third.addrs, [addrOf("other.example.com")]);
  } finally {
    if (original === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true });
  }
});
