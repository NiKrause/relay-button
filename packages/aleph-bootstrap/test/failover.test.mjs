import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_ALEPH_API_HOSTS,
  alephBootstrapDiscovery,
  createAlephRelayCache,
  discoverAlephBootstrapRecords,
  fetchAlephBootstrapPosts,
  fetchAlephJson,
  memoryRelayCacheStorage,
} from "../dist/index.js";

// An app that cannot load Aleph's first host still finds its relays, and one
// failed lookup is not the last.

const [FIRST, SECOND, THIRD] = DEFAULT_ALEPH_API_HOSTS;
const PEER = "12D3KooWMEf6tc9RuJghTGPgbfBQfdjTWApppnabrbHz4ketNWUk";
const ADDRESSES = [
  `/dns4/relay.example.com/tcp/443/tls/ws/p2p/${PEER}`,
  `/dns6/relay.example.com/tcp/443/tls/ws/p2p/${PEER}`,
];

/** A wallet-signed registration as the posts endpoint lists it. */
function post(registrationId = "relay:orbitdb-relay:test") {
  const updatedAt = Date.now();
  const content = { peerId: PEER, multiaddrs: ADDRESSES, registrationId, profile: "orbitdb-relay", updatedAt };
  return {
    item_hash: "item",
    sender: "0x2222222222222222222222222222222222222222",
    address: "0x2222222222222222222222222222222222222222",
    type: "relay-bootstrap-v2",
    ref: "simple-todo-bootstrap",
    time: updatedAt / 1000,
    content,
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const listing = (...posts) => json({ posts });
const loadFailed = () => {
  throw new TypeError("Load failed");
};
const silent = (signal) =>
  new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

/** A fetch that answers per host and notes which hosts were asked, in order. */
function hostFetch(answers) {
  const asked = [];
  const signals = {};
  const fetchImpl = async (input, init) => {
    const { origin } = new URL(input);
    asked.push(origin);
    signals[origin] = init.signal;
    return answers[origin](init.signal, new URL(input));
  };
  return { fetch: fetchImpl, asked, signals };
}

function fakeComponents() {
  const dialled = [];
  return {
    dialled,
    components: {
      peerStore: { merge: async () => {} },
      connectionManager: {
        openConnection: async (peerId, options) => {
          dialled.push({ peerId: peerId.toString(), signal: options?.signal });
        },
        getConnections: () => [],
      },
    },
  };
}

const emptyCache = () => createAlephRelayCache({ storage: memoryRelayCacheStorage(), key: "k" });
const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

// --- hosts -------------------------------------------------------------------

test("only the first host is asked while it answers", async () => {
  const registry = hostFetch({ [FIRST]: () => listing(post()) });
  assert.equal((await fetchAlephBootstrapPosts({ fetch: registry.fetch })).length, 1);
  assert.deepEqual(registry.asked, [FIRST]);
});

test("a host that cannot be reached, or answers 5xx, is followed by the next at once", async () => {
  const registry = hostFetch({ [FIRST]: loadFailed, [SECOND]: () => json({}, 502), [THIRD]: () => listing(post()) });
  const started = Date.now();
  assert.equal((await fetchAlephBootstrapPosts({ fetch: registry.fetch })).length, 1);
  assert.deepEqual(registry.asked, [FIRST, SECOND, THIRD]);
  assert.ok(Date.now() - started < 1_000, "no wait before the next host");
});

test("a silent host gets company, and its request ends once another host answered", async () => {
  const registry = hostFetch({ [FIRST]: silent, [SECOND]: () => listing(post()) });
  assert.equal((await fetchAlephBootstrapPosts({ fetch: registry.fetch, hedgeAfterMs: 20 })).length, 1);
  assert.deepEqual(registry.asked, [FIRST, SECOND]);
  assert.equal(registry.signals[FIRST].aborted, true);
  assert.equal(registry.signals[SECOND].aborted, false);
});

test("a slow first host still counts when the others fail", async () => {
  const registry = hostFetch({
    [FIRST]: async () => {
      await settle(60);
      return listing(post());
    },
    [SECOND]: loadFailed,
    [THIRD]: loadFailed,
  });
  assert.equal((await fetchAlephBootstrapPosts({ fetch: registry.fetch, hedgeAfterMs: 10 })).length, 1);
});

test("an answer whose body never ends counts as silence", async () => {
  const registry = hostFetch({
    [FIRST]: () => new Response(new ReadableStream({ start() {} }), { status: 200 }),
    [SECOND]: () => listing(post()),
  });
  assert.equal((await fetchAlephBootstrapPosts({ fetch: registry.fetch, hedgeAfterMs: 20 })).length, 1);
});

test("when no host answers, the error names each of them", async () => {
  const registry = hostFetch({ [FIRST]: loadFailed, [SECOND]: () => json({}, 503), [THIRD]: silent });
  await assert.rejects(fetchAlephBootstrapPosts({ fetch: registry.fetch, requestTimeoutMs: 30 }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 3);
    assert.match(error.message, /Load failed.*api2\.aleph\.im answered 503.*api3\.aleph\.im did not answer within 30 ms/);
    return true;
  });
});

test("apiHost asks that host and no other, and its error comes through as it is", async () => {
  const registry = hostFetch({ [SECOND]: loadFailed });
  await assert.rejects(fetchAlephBootstrapPosts({ fetch: registry.fetch, apiHost: SECOND }), {
    name: "TypeError",
    message: "Load failed",
  });
  assert.deepEqual(registry.asked, [SECOND]);
});

test("a 404 is an answer, not a reason to ask the next host", async () => {
  const registry = hostFetch({ [FIRST]: () => json({}, 404) });
  assert.deepEqual(await fetchAlephJson("/api/v0/messages/abc", { fetch: registry.fetch }), {
    host: FIRST,
    ok: false,
    status: 404,
    body: null,
  });
  assert.deepEqual(registry.asked, [FIRST]);
});

test("further pages are asked of the host that answered the first", async () => {
  const other = post("relay:orbitdb-relay:other");
  const registry = hostFetch({
    [FIRST]: loadFailed,
    [SECOND]: (_, url) => listing(url.searchParams.get("page") === "1" ? other : post()),
  });
  const records = await discoverAlephBootstrapRecords({
    fetch: registry.fetch,
    registrationId: "relay:orbitdb-relay:test",
    pagination: 1,
  });
  assert.equal(records.length, 1);
  assert.deepEqual(registry.asked, [FIRST, SECOND, SECOND]);
});

// --- asking again ------------------------------------------------------------

/** Aleph fails until `works()` is called. */
function outage() {
  let down = true;
  let count = 0;
  return {
    works: () => {
      down = false;
    },
    count: () => count,
    fetch: async () => {
      count += 1;
      return down ? loadFailed() : listing(post());
    },
  };
}

function startService(init) {
  const { components, dialled } = fakeComponents();
  const service = alephBootstrapDiscovery({ cache: emptyCache(), apiHost: FIRST, ...init })(components);
  service.start();
  service.afterStart();
  return { service, dialled };
}

test("after a failed lookup the discovery service asks again until it has a relay, then stops", async () => {
  const aleph = outage();
  const { service, dialled } = startService({ fetch: aleph.fetch, retryDelaysMs: [15] });
  await settle(60);
  assert.ok(aleph.count() >= 2, "asked again while Aleph was unreachable");
  assert.equal(dialled.length, 0);

  aleph.works();
  await settle(60);
  assert.deepEqual(dialled.map(({ peerId }) => peerId), [PEER]);
  const asked = aleph.count();
  await settle(60);
  assert.equal(aleph.count(), asked, "no further lookup once there is a relay");
  service.stop();
});

test("a list without a usable relay is asked for again too", async () => {
  let count = 0;
  const { service, dialled } = startService({
    retryDelaysMs: [10],
    fetch: async () => (++count === 1 ? listing() : listing(post())),
  });
  await settle(60);
  assert.equal(count, 2);
  assert.equal(dialled.length, 1);
  service.stop();
});

test("coming online ends the wait, and stop ends the retries", async () => {
  const target = new EventTarget();
  globalThis.addEventListener = target.addEventListener.bind(target);
  globalThis.removeEventListener = target.removeEventListener.bind(target);
  try {
    const aleph = outage();
    const { service, dialled } = startService({ fetch: aleph.fetch, retryDelaysMs: [60_000] });
    await settle();
    assert.equal(aleph.count(), 1);
    aleph.works();
    target.dispatchEvent(new Event("online"));
    await settle();
    assert.equal(dialled.length, 1);
    target.dispatchEvent(new Event("online"));
    await settle();
    assert.equal(aleph.count(), 2, "nothing to hurry once there is a relay");
    service.stop();

    const second = outage();
    const stopped = startService({ fetch: second.fetch, retryDelaysMs: [60_000] });
    await settle();
    stopped.service.stop();
    target.dispatchEvent(new Event("online"));
    await settle();
    assert.equal(second.count(), 1);
  } finally {
    delete globalThis.addEventListener;
    delete globalThis.removeEventListener;
  }
});

test("a page that is shown again asks at once; one that is hidden does not", async () => {
  const page = new EventTarget();
  page.visibilityState = "hidden";
  globalThis.document = page;
  try {
    const aleph = outage();
    const { service, dialled } = startService({ fetch: aleph.fetch, retryDelaysMs: [60_000] });
    await settle();
    aleph.works();
    page.dispatchEvent(new Event("visibilitychange"));
    await settle();
    assert.equal(aleph.count(), 1);
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    await settle();
    assert.equal(dialled.length, 1);
    service.stop();
  } finally {
    delete globalThis.document;
  }
});

test("an empty list of delays turns asking again off", async () => {
  const aleph = outage();
  const { service } = startService({ fetch: aleph.fetch, retryDelaysMs: [] });
  await settle();
  assert.equal(aleph.count(), 1);
  service.stop();
});

test("a relay is dialled with a time limit of its own", async () => {
  const { service, dialled } = startService({ fetch: async () => listing(post()) });
  await settle();
  assert.ok(dialled[0].signal instanceof AbortSignal);
  service.stop();
});
