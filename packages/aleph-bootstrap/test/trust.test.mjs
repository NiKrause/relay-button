import test from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";

import {
  alephBootstrapDiscovery,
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
  // Said for the record itself, apart from the fields not matching the signature.
  const [namedPost] = await fetchAlephBootstrapPosts({ fetch: registryFetch([named]).fetch });
  const verdict = await verifyRelayBootstrapDualKeyContent(namedPost.content, { trustedOwnerAddresses: owner.address });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.includes("Owner authorization is not signed by a trusted owner."), verdict.errors.join(" | "));
  assert.ok(verdict.errors.includes("Owner authorization signature does not recover the owner address."));
  // A record that names another owner is turned away on that alone.
  const [contentOnlyPost] = await fetchAlephBootstrapPosts({ fetch: registryFetch([contentOnly]).fetch });
  assert.deepEqual(
    await verifyRelayBootstrapDualKeyContent(contentOnlyPost.content, { trustedOwnerAddresses: owner.address }),
    { ok: false, errors: ["Owner authorization is not signed by a trusted owner."] },
  );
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

test("an empty list of trusted owners, or one with no valid address, restricts nothing", async () => {
  const now = Date.now();
  const contents = [
    await attested({ host: "other.example.com", updatedAt: now - 1_000, signedBy: otherOwner, publishedBy: otherPublisher }),
    walletSigned({ host: "plain.example.com", updatedAt: now - 2_000, registrationId: "relay:orbitdb-relay:orbitdb-relay:instance-3" }),
  ];
  const unset = await discover(contents);
  assert.deepEqual(unset, [addrOf("other.example.com"), addrOf("plain.example.com")]);
  for (const trustedOwnerAddresses of [[], "", ["0x1234"], ["", "owner", 7, null], "0xnot-an-address"]) {
    assert.deepEqual(await discover(contents, { trustedOwnerAddresses }), unset, JSON.stringify(trustedOwnerAddresses));
  }
  // requireDualKeyAttestation keeps its own meaning beside such a list.
  assert.deepEqual(await discover(contents, { trustedOwnerAddresses: [], requireDualKeyAttestation: true }), [
    addrOf("other.example.com"),
  ]);
  const [post] = await fetchAlephBootstrapPosts({ fetch: registryFetch(contents).fetch });
  assert.equal((await verifyRelayBootstrapDualKeyContent(post.content, { trustedOwnerAddresses: [] })).ok, true);
  assert.equal((await verifyRelayBootstrapDualKeyContent(post.content, { trustedOwnerAddresses: ["0x1234"] })).ok, true);
});

test("an entry that is not an address is skipped, and the valid ones still count", async () => {
  const now = Date.now();
  const contents = [
    await attested({ host: "other.example.com", updatedAt: now - 1_000, signedBy: otherOwner, publishedBy: otherPublisher }),
    await attested({ host: "trusted.example.com", updatedAt: now - 60_000 }),
  ];
  assert.deepEqual(await discover(contents, { trustedOwnerAddresses: ["0x1234", "", owner.address.toLowerCase()] }), [
    addrOf("trusted.example.com"),
  ]);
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
});

test("a cache whose list of trusted owners comes out empty loads as one without the option", async () => {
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
  const unset = await (await cacheHolding(contents)).cache.load();
  assert.equal(unset.length, 3);
  for (const trustedOwnerAddresses of [[], "", ["0x1234"], ["owner", null]]) {
    const { cache } = await cacheHolding(contents, { trustedOwnerAddresses });
    assert.deepEqual(await cache.load(), unset, JSON.stringify(trustedOwnerAddresses));
    // The same through cached discovery, with a cache made without the option.
    const plain = (await cacheHolding(contents)).cache;
    const withList = await discoverAlephBootstrapMultiaddrsCached({ cache: plain, refresh: "never", trustedOwnerAddresses });
    const without = await discoverAlephBootstrapMultiaddrsCached({ cache: plain, refresh: "never" });
    assert.deepEqual(withList, without);
    assert.equal(withList.addrs.length, 3);
  }
  // An edited record is still dropped: verification does not depend on the list.
  const { storage, cache } = await cacheHolding(contents, { trustedOwnerAddresses: [] });
  const stored = JSON.parse(await storage.getItem(cache.key));
  stored.records[0].content.multiaddrs = [addrOf("edited.example.com")];
  await storage.setItem(cache.key, JSON.stringify(stored));
  assert.equal((await cache.load()).length, 2);
});

function serviceLog(init) {
  const lines = [];
  const components = {
    peerStore: { merge: async () => {} },
    connectionManager: { openConnection: async () => {}, getConnections: () => [] },
    logger: { forComponent: () => (...args) => lines.push(args) },
  };
  const service = alephBootstrapDiscovery({
    cache: createAlephRelayCache({ storage: memoryRelayCacheStorage() }),
    refresh: "never",
    ...init,
  })(components);
  return { service, lines, about: () => lines.filter(([format]) => String(format).startsWith("trustedOwnerAddresses")) };
}

test("the discovery service logs once that entries were skipped and that the list came out empty", async () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  const mixed = serviceLog({ trustedOwnerAddresses: ["0x1234", owner.address, ""] });
  mixed.service.start();
  mixed.service.afterStart();
  await settle();
  mixed.service.stop();
  mixed.service.start();
  mixed.service.afterStart();
  await settle();
  mixed.service.stop();
  assert.deepEqual(mixed.about(), [
    ["trustedOwnerAddresses: %d of %d entries are not EVM addresses and were skipped", 2, 3],
  ]);

  const none = serviceLog({ trustedOwnerAddresses: ["0x1234"] });
  none.service.start();
  none.service.afterStart();
  await settle();
  none.service.stop();
  assert.deepEqual(none.about(), [
    ["trustedOwnerAddresses: %d of %d entries are not EVM addresses and were skipped", 1, 1],
    ["trustedOwnerAddresses names no valid address; relays of every owner are accepted"],
  ]);

  const empty = serviceLog({ trustedOwnerAddresses: [] });
  empty.service.start();
  empty.service.afterStart();
  await settle();
  empty.service.stop();
  assert.deepEqual(empty.about(), [
    ["trustedOwnerAddresses names no valid address; relays of every owner are accepted"],
  ]);

  for (const init of [{}, { trustedOwnerAddresses: owner.address }]) {
    const quiet = serviceLog(init);
    quiet.service.start();
    quiet.service.afterStart();
    await settle();
    quiet.service.stop();
    assert.deepEqual(quiet.about(), []);
  }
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

test("records in the default cache of cached discovery go through the trusted-owner check", async () => {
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

// An owner authorization is for the registration it names.

const INSTANCE = "cd".repeat(32);
const OTHER_INSTANCE = "ef".repeat(32);

/** A record whose authorization payload is given field by field, validly signed. */
async function authorizedFor({ content: contentFields = {}, authorization: authorizationFields = {} }) {
  const updatedAt = Date.now();
  const peerId = PEER;
  const addr = addrOf("relay.example.com");
  const content = {
    peerId,
    multiaddrs: [addr],
    registrationId: `relay:orbitdb-relay:orbitdb-relay:${INSTANCE}`,
    profile: "orbitdb-relay",
    version: null,
    ownerAddress: owner.address,
    publisherAddress: publisher.address,
    updatedAt,
    ...contentFields,
  };
  const authorizationPayload = {
    ownerAddress: owner.address,
    publisherAddress: publisher.address,
    peerId,
    registrationId: content.registrationId,
    profile: content.profile,
    version: null,
    instanceItemHash: INSTANCE,
    issuedAt: updatedAt - 60_000,
    expiresAt: null,
    ...authorizationFields,
  };
  const proofPayload = {
    peerId,
    multiaddrs: [addr],
    registrationId: content.registrationId,
    profile: content.profile,
    version: content.version,
    updatedAt,
  };
  const record = {
    ...content,
    authorization: {
      scheme: "personal_sign",
      payload: authorizationPayload,
      signature: await owner.signMessage({ message: JSON.stringify(authorizationPayload) }),
    },
    relayProof: {
      scheme: "personal_sign",
      payload: proofPayload,
      signature: await publisher.signMessage({ message: JSON.stringify(proofPayload) }),
    },
  };
  const [post] = await fetchAlephBootstrapPosts({ fetch: registryFetch([record]).fetch });
  return verifyRelayBootstrapDualKeyContent(post.content, { trustedOwnerAddresses: owner.address });
}

test("an authorization for this registration, profile and instance verifies", async () => {
  assert.deepEqual(await authorizedFor({}), { ok: true, errors: [] });
  // Upper and lower case of the instance hash are one value.
  assert.equal((await authorizedFor({ authorization: { instanceItemHash: INSTANCE.toUpperCase() } })).ok, true);
  // The version is not part of what an authorization is for.
  assert.equal((await authorizedFor({ content: { version: "1.2.3" }, authorization: { version: "1.0.0" } })).ok, true);
});

test("an authorization that names no registration, profile or instance is for the publisher and peer alone", async () => {
  const bare = { registrationId: null, profile: null, instanceItemHash: null };
  assert.deepEqual(await authorizedFor({ authorization: bare }), { ok: true, errors: [] });
  assert.equal((await authorizedFor({ content: { registrationId: "relay:orbitdb-relay:other" }, authorization: bare })).ok, true);
});

test("an authorization given for one registration is not accepted under another", async () => {
  const result = await authorizedFor({
    content: { registrationId: `relay:orbitdb-relay:orbitdb-relay:${OTHER_INSTANCE}` },
    authorization: { registrationId: `relay:orbitdb-relay:orbitdb-relay:${INSTANCE}`, instanceItemHash: null },
  });
  assert.deepEqual(result, {
    ok: false,
    errors: ["Owner authorization registrationId does not match the bootstrap content."],
  });
});

test("an authorization given for one profile is not accepted under another", async () => {
  const result = await authorizedFor({
    content: { profile: "uc-go-peer" },
    authorization: { profile: "orbitdb-relay" },
  });
  assert.deepEqual(result, {
    ok: false,
    errors: ["Owner authorization profile does not match the bootstrap content."],
  });
});

test("an authorization given for one instance is not accepted for another", async () => {
  const mismatch = "Owner authorization instanceItemHash does not match the registration of the bootstrap content.";
  // The registration id is left out of the authorization, the instance is not.
  const other = await authorizedFor({
    content: { registrationId: `relay:orbitdb-relay:orbitdb-relay:${OTHER_INSTANCE}` },
    authorization: { registrationId: null },
  });
  assert.deepEqual(other, { ok: false, errors: [mismatch] });
  // A registration id that names no instance cannot be the one the authorization is for.
  const none = await authorizedFor({
    content: { registrationId: "relay:orbitdb-relay:orbitdb-relay" },
    authorization: { registrationId: null },
  });
  assert.deepEqual(none, { ok: false, errors: [mismatch] });
});

test("discovery leaves out a record that carries an authorization given for another registration", async () => {
  const now = Date.now();
  const genuine = await attested({ host: "genuine.example.com", updatedAt: now - 60_000 });
  // Another publisher's record under a second registration id, carrying the
  // authorization the owner gave for the first.
  const borrowed = await attested({
    host: "borrowed.example.com",
    updatedAt: now - 1_000,
    registrationId: "relay:orbitdb-relay:orbitdb-relay:instance-2",
  });
  borrowed.authorization = genuine.authorization;
  assert.deepEqual(await discover([borrowed, genuine], { trustedOwnerAddresses: owner.address }), [
    addrOf("genuine.example.com"),
  ]);
});

// More than one page.

/** A fetch that serves `contents` in pages and notes which pages were asked for. */
function pagedFetch(contents) {
  const pages = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    const page = Number(url.searchParams.get("page"));
    const per = Number(url.searchParams.get("pagination"));
    pages.push(page);
    const posts = contents.slice((page - 1) * per, page * per).map((content, index) => ({
      item_hash: `item-${page}-${index}`,
      hash: `item-${page}-${index}`,
      address: content.publisherAddress ?? otherPublisher.address,
      type: "relay-bootstrap-v2",
      ref: "simple-todo-bootstrap",
      time: content.updatedAt / 1000,
      content,
    }));
    return new Response(JSON.stringify({ posts }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetchImpl, pages };
}

test("discovery reads on to a later page when the pages so far hold no record that passes", async () => {
  const now = Date.now();
  const foreign = (index) =>
    attested({ host: `other-${index}.example.com`, updatedAt: now - 1_000 - index, signedBy: otherOwner, publishedBy: otherPublisher });
  const contents = [
    await foreign(0),
    await foreign(1),
    await foreign(2),
    await foreign(3),
    await attested({ host: "trusted.example.com", updatedAt: now - 60_000 }),
  ];
  const registry = pagedFetch(contents);
  assert.deepEqual(
    await discoverAlephBootstrapMultiaddrs({ fetch: registry.fetch, pagination: 2, trustedOwnerAddresses: owner.address }),
    [addrOf("trusted.example.com")],
  );
  assert.deepEqual(registry.pages, [1, 2, 3]);

  // With too few pages allowed, the record is not reached and nothing is returned.
  const short = pagedFetch(contents);
  assert.deepEqual(
    await discoverAlephBootstrapMultiaddrs({ fetch: short.fetch, pagination: 2, maxPages: 2, trustedOwnerAddresses: owner.address }),
    [],
  );
  assert.deepEqual(short.pages, [1, 2]);
});

test("the choice is made among the pages read: reading stops at the first page that yields a relay", async () => {
  const now = Date.now();
  const second = "relay:orbitdb-relay:orbitdb-relay:instance-2";
  const contents = [
    // page 1: a record of registration 1 that fails, and registration 2, which passes
    walletSigned({ host: "newer.example.com", updatedAt: now - 1_000 }),
    await attested({ host: "second.example.com", updatedAt: now - 2_000, peerId: OTHER_PEER, registrationId: second }),
    // page 2: the older record of registration 1 that passes
    await attested({ host: "older.example.com", updatedAt: now - 60_000 }),
  ];
  const stopped = pagedFetch(contents);
  assert.deepEqual(
    await discoverAlephBootstrapMultiaddrs({ fetch: stopped.fetch, pagination: 2, requireDualKeyAttestation: true }),
    [addrOf("second.example.com", OTHER_PEER)],
  );
  assert.deepEqual(stopped.pages, [1]);

  // Read as one page, both registrations are found.
  const whole = pagedFetch(contents);
  assert.deepEqual(
    await discoverAlephBootstrapMultiaddrs({ fetch: whole.fetch, pagination: 50, requireDualKeyAttestation: true }),
    [addrOf("second.example.com", OTHER_PEER), addrOf("older.example.com")],
  );
});

test("addresses joined with commas, or written without 0x, restrict nothing", async () => {
  const now = Date.now();
  const contents = [
    await attested({ host: "other.example.com", updatedAt: now - 1_000, signedBy: otherOwner, publishedBy: otherPublisher }),
  ];
  for (const trustedOwnerAddresses of [
    `${owner.address},${otherPublisher.address}`,
    owner.address.slice(2),
    [owner.address.slice(2)],
  ]) {
    assert.deepEqual(await discover(contents, { trustedOwnerAddresses }), [addrOf("other.example.com")]);
  }
});

test("the authorization's registration has to be the content's, not the beginning of it", async () => {
  const mismatch = "Owner authorization registrationId does not match the bootstrap content.";
  // The id a deployment is known by, without its instance.
  const prefix = await authorizedFor({
    authorization: { registrationId: "relay:orbitdb-relay:orbitdb-relay", instanceItemHash: null },
  });
  assert.deepEqual(prefix, { ok: false, errors: [mismatch] });
  // And the other way round: the content's id is the beginning of the authorization's.
  const longer = await authorizedFor({
    content: { registrationId: "relay:orbitdb-relay:orbitdb-relay" },
    authorization: { registrationId: `relay:orbitdb-relay:orbitdb-relay:${INSTANCE}`, instanceItemHash: null },
  });
  assert.deepEqual(longer, { ok: false, errors: [mismatch] });
  const cased = await authorizedFor({
    authorization: { registrationId: `RELAY:orbitdb-relay:orbitdb-relay:${INSTANCE}`, instanceItemHash: null },
  });
  assert.deepEqual(cased, { ok: false, errors: [mismatch] });
});

test("the instance is the item hash the registration id ends in, not one elsewhere in it", async () => {
  const mismatch = "Owner authorization instanceItemHash does not match the registration of the bootstrap content.";
  const only = { registrationId: null, instanceItemHash: INSTANCE };
  for (const registrationId of [
    `relay:${INSTANCE}:orbitdb-relay:${OTHER_INSTANCE}`,
    `relay:orbitdb-relay:${INSTANCE}:name`,
    `relay:orbitdb-relay:orbitdb-relay:${INSTANCE}:`,
    `relay:orbitdb-relay:orbitdb-relay:${INSTANCE}0`,
    `relay:orbitdb-relay:orbitdb-relay:x${INSTANCE}`,
  ]) {
    assert.deepEqual(await authorizedFor({ content: { registrationId }, authorization: only }), {
      ok: false,
      errors: [mismatch],
    }, registrationId);
  }
  for (const registrationId of [`relay:orbitdb-relay:orbitdb-relay:${INSTANCE}`, `other:${INSTANCE}`, INSTANCE]) {
    assert.equal((await authorizedFor({ content: { registrationId }, authorization: only })).ok, true, registrationId);
  }
});

test("an authorization that has expired does not verify", async () => {
  const now = Date.now();
  assert.deepEqual(await authorizedFor({ authorization: { expiresAt: now - 1_000 } }), {
    ok: false,
    errors: ["Owner authorization has expired."],
  });
  assert.equal((await authorizedFor({ authorization: { expiresAt: now + 3_600_000 } })).ok, true);
  // And discovery leaves the record out.
  const expired = await attested({ host: "expired.example.com", updatedAt: now - 1_000 });
  expired.authorization.payload.expiresAt = now - 500;
  expired.authorization.signature = await owner.signMessage({ message: JSON.stringify(expired.authorization.payload) });
  const valid = await attested({ host: "valid.example.com", updatedAt: now - 60_000 });
  assert.deepEqual(await discover([expired, valid], { trustedOwnerAddresses: owner.address }), [addrOf("valid.example.com")]);
});

test("a value that is no string and no list, such as a Set, restricts nothing", async () => {
  const now = Date.now();
  const contents = [
    await attested({ host: "other.example.com", updatedAt: now - 1_000, signedBy: otherOwner, publishedBy: otherPublisher }),
  ];
  for (const trustedOwnerAddresses of [new Set([owner.address]), { 0: owner.address, length: 1 }, 7]) {
    assert.deepEqual(await discover(contents, { trustedOwnerAddresses }), [addrOf("other.example.com")]);
  }
});

// A verdict belongs to a record, not to its registration and time.

/** A fetch that serves posts in pages; every post has the same item hash. */
function sameHashFetch(contents) {
  const pages = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    const page = Number(url.searchParams.get("page"));
    const per = Number(url.searchParams.get("pagination"));
    pages.push(page);
    const posts = contents.slice((page - 1) * per, page * per).map((content) => ({
      item_hash: "same-item-hash",
      hash: "same-item-hash",
      address: publisher.address,
      type: "relay-bootstrap-v2",
      ref: "simple-todo-bootstrap",
      time: content.updatedAt / 1000,
      content,
    }));
    return new Response(JSON.stringify({ posts }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetchImpl, pages };
}

test("a valid record and an edited copy of it are told apart, on one page and across two", async () => {
  const updatedAt = Date.now() - 1_000;
  const valid = await attested({ host: "valid.example.com", updatedAt });
  // The same registration, time and signatures; the address list was edited.
  const copy = structuredClone(valid);
  copy.multiaddrs = [addrOf("edited.example.com")];

  for (const order of [[copy, valid], [valid, copy]]) {
    for (const pagination of [50, 1]) {
      for (const options of [{}, { requireDualKeyAttestation: true }, { trustedOwnerAddresses: owner.address }]) {
        const registry = sameHashFetch(order);
        const label = `${order[0] === copy ? "copy first" : "valid first"}, pagination ${pagination}, ${JSON.stringify(Object.keys(options))}`;
        assert.deepEqual(
          await discoverAlephBootstrapMultiaddrs({ fetch: registry.fetch, pagination, ...options }),
          [addrOf("valid.example.com")],
          label,
        );
        // With one post a page and the copy first, the valid record is on page 2.
        if (pagination === 1) assert.deepEqual(registry.pages, order[0] === copy ? [1, 2] : [1], label);
      }
    }
  }
});
