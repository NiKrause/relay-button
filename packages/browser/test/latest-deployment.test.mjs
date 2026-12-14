import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

import {
  DEFAULT_SUCCESSFUL_DEPLOYMENTS_KEY,
  ROOTFS_MANIFEST_DEFAULTS,
  compareDeployedAt,
  fetchRecordedDeployments,
  formatRootfsVersionLabel,
  loadLatestDeploymentManifest,
  parseRecordedDeployments,
  selectRecordedDeployments
} from '../dist/index.js'

// A made-up address and made-up item hashes.
const ADDRESS = '0x00000000000000000000000000000000000000d1'
const hash = (digit) => digit.repeat(64)

/** A record as a deploy workflow writes it. */
const record = (fields = {}) => ({
  vm_name: 'orbitdb-relay',
  site_url: '',
  rootfs_cid: '',
  deployed_at: '100-1',
  relay_peer_id: '12D3KooWAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  rootfs_version: 'orbitdb-relay-v0.11.2',
  site_item_hash: '',
  rootfs_item_hash: hash('a'),
  instance_item_hash: hash('1'),
  ...fields
})

const aggregate = (deployments) => ({
  address: ADDRESS,
  data: { [DEFAULT_SUCCESSFUL_DEPLOYMENTS_KEY]: { keep: 2, updated_at: '2026-12-01T00:00:00Z', deployments } },
  info: {}
})

/**
 * Stand in for Aleph: the aggregate, and a STORE status per item hash
 * (`processed` unless `stores` says otherwise; `null` answers 404).
 */
async function withAleph({ deployments, stores = {}, failHosts = [], aggregateStatus = 200, body }, run) {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    calls.push(`${url.host}${url.pathname}`)
    if (failHosts.includes(url.host)) return new Response('unavailable', { status: 503 })
    if (url.pathname.startsWith('/api/v0/aggregates/')) {
      assert.equal(url.pathname, `/api/v0/aggregates/${ADDRESS}.json`)
      assert.equal(url.searchParams.get('keys'), DEFAULT_SUCCESSFUL_DEPLOYMENTS_KEY)
      if (aggregateStatus !== 200) return new Response('{}', { status: aggregateStatus })
      return new Response(body ?? JSON.stringify(aggregate(deployments)), { status: 200 })
    }
    const itemHash = url.pathname.split('/').at(-1)
    const status = itemHash in stores ? stores[itemHash] : 'processed'
    if (status === null) return new Response('{}', { status: 404 })
    return new Response(
      JSON.stringify({
        status,
        item_hash: itemHash,
        reception_time: '2026-11-17T06:33:00.125847Z',
        message: { type: 'STORE', time: 1794897059.074 }
      }),
      { status: 200 }
    )
  }
  try {
    return await run(calls)
  } finally {
    globalThis.fetch = originalFetch
  }
}

const SOURCE = { address: ADDRESS, vmName: 'orbitdb-relay' }

test('compareDeployedAt compares run id and attempt as numbers', () => {
  assert.ok(compareDeployedAt('10-1', '9-2') > 0)
  assert.ok(compareDeployedAt('47527480109-1', '9999999999-3') > 0)
  assert.ok(compareDeployedAt('100-2', '100-10') < 0)
  assert.ok(compareDeployedAt('100-1', '100') > 0)
  assert.equal(compareDeployedAt('100-1', '100-1'), 0)
})

test('the newest record is picked, by deployed_at as numbers', async () => {
  const deployments = [
    record({ deployed_at: '9-1', rootfs_item_hash: hash('9'), rootfs_version: 'orbitdb-relay-v0.10.0' }),
    record({ deployed_at: '100-2', rootfs_item_hash: hash('b'), rootfs_version: 'orbitdb-relay-v0.11.2' }),
    record({ deployed_at: '100-1', rootfs_item_hash: hash('a'), rootfs_version: 'orbitdb-relay-v0.11.1' }),
    record({ deployed_at: '20-5', rootfs_item_hash: hash('c'), rootfs_version: 'orbitdb-relay-v0.10.5' })
  ]
  await withAleph({ deployments }, async () => {
    const latest = await loadLatestDeploymentManifest(SOURCE)
    assert.equal(latest.deployment.deployedAt, '100-2')
    assert.equal(latest.state.valid, true)
    assert.deepEqual(latest.state.errors, [])
    assert.equal(latest.state.manifest.rootfsItemHash, hash('b'))
    assert.equal(latest.state.manifest.version, 'orbitdb-relay-v0.11.2')
    assert.deepEqual(latest.skipped, [])
  })
  assert.deepEqual(
    selectRecordedDeployments(parseRecordedDeployments(aggregate(deployments)), 'orbitdb-relay').map((entry) => entry.deployedAt),
    ['100-2', '100-1', '20-5', '9-1']
  )
})

test('the manifest carries what the panel needs, from the profile and the record', async () => {
  await withAleph({ deployments: [record()] }, async () => {
    const { state } = await loadLatestDeploymentManifest(SOURCE)
    assert.deepEqual(state.manifest, {
      ...ROOTFS_MANIFEST_DEFAULTS['orbitdb-relay'],
      version: 'orbitdb-relay-v0.11.2',
      rootfsItemHash: hash('a'),
      createdAt: '2026-11-17T06:33:00.125847Z'
    })
    assert.equal(state.manifest.profile, 'orbitdb-relay')
    assert.equal(state.manifest.supportsBootstrapConfigAggregate, true)
    assert.equal(state.manifest.rootfsSizeMiB, 20480)
  })
})

test('the orbitdb-relay ports are those of its reference contract', () => {
  const contract = JSON.parse(
    readFileSync(new URL('../../rootfs/reference/orbitdb-relay/contract.json', import.meta.url), 'utf8')
  )
  assert.deepEqual(ROOTFS_MANIFEST_DEFAULTS['orbitdb-relay'].requiredPortForwards, contract.ports)
  assert.equal(ROOTFS_MANIFEST_DEFAULTS['orbitdb-relay'].profile, contract.rootfs.profile)
  assert.equal(ROOTFS_MANIFEST_DEFAULTS['orbitdb-relay'].rootfsInstallStrategy, contract.rootfs.installMode)
})

test('records of other vm names are ignored', async () => {
  const deployments = [
    record({ vm_name: 'uc-go-peer', deployed_at: '300-1', rootfs_item_hash: hash('d'), rootfs_version: 'v9' }),
    record({ vm_name: 'orbitdb-relay-e2e', deployed_at: '250-1', rootfs_item_hash: hash('e') }),
    record({ deployed_at: '100-1', rootfs_item_hash: hash('a') })
  ]
  await withAleph({ deployments }, async () => {
    const latest = await loadLatestDeploymentManifest(SOURCE)
    assert.equal(latest.deployment.deployedAt, '100-1')
    assert.equal(latest.state.manifest.rootfsItemHash, hash('a'))
  })
  await withAleph({ deployments: deployments.slice(0, 2) }, async () => {
    await assert.rejects(loadLatestDeploymentManifest(SOURCE), /No recorded deployment of "orbitdb-relay"/)
  })
})

test('a record whose rootfs STORE is not processed is passed over for the newest that is', async () => {
  const deployments = [
    record({ deployed_at: '300-1', rootfs_item_hash: hash('c') }),
    record({ deployed_at: '200-1', rootfs_item_hash: hash('b') }),
    record({ deployed_at: '100-1', rootfs_item_hash: hash('a'), rootfs_version: 'orbitdb-relay-v0.11.0' })
  ]
  await withAleph({ deployments, stores: { [hash('c')]: 'removing', [hash('b')]: null } }, async () => {
    const latest = await loadLatestDeploymentManifest(SOURCE)
    assert.equal(latest.deployment.deployedAt, '100-1')
    assert.equal(latest.state.manifest.version, 'orbitdb-relay-v0.11.0')
    assert.deepEqual(
      latest.skipped.map((entry) => [entry.deployment.deployedAt, entry.reason]),
      [
        ['300-1', 'its rootfs STORE is removing, not processed.'],
        ['200-1', 'Aleph does not know its rootfs.']
      ]
    )
  })
  for (const status of ['pending', 'rejected', 'removed', 'forgotten']) {
    await withAleph({ deployments: deployments.slice(0, 1), stores: { [hash('c')]: status } }, async () => {
      await assert.rejects(loadLatestDeploymentManifest(SOURCE), /has a processed rootfs STORE/)
    })
  }
})

test('the next API host is asked when one does not answer', async () => {
  await withAleph({ deployments: [record()], failHosts: ['api2.aleph.im'] }, async (calls) => {
    const latest = await loadLatestDeploymentManifest(SOURCE, {
      apiHosts: ['https://api2.aleph.im', 'https://api.aleph.im']
    })
    assert.equal(latest.state.valid, true)
    assert.deepEqual(calls, [
      `api2.aleph.im/api/v0/aggregates/${ADDRESS}.json`,
      `api.aleph.im/api/v0/aggregates/${ADDRESS}.json`,
      `api2.aleph.im/api/v0/messages/${hash('a')}`,
      `api.aleph.im/api/v0/messages/${hash('a')}`
    ])
  })
  await withAleph({ deployments: [record()], failHosts: ['api2.aleph.im', 'api.aleph.im'] }, async () => {
    await assert.rejects(loadLatestDeploymentManifest(SOURCE), /Deployments record request failed: 503/)
  })
})

test('an empty or malformed aggregate holds no deployment', async () => {
  for (const payload of [
    null,
    {},
    { data: null },
    { data: {} },
    { data: { [DEFAULT_SUCCESSFUL_DEPLOYMENTS_KEY]: null } },
    { data: { [DEFAULT_SUCCESSFUL_DEPLOYMENTS_KEY]: {} } },
    { data: { [DEFAULT_SUCCESSFUL_DEPLOYMENTS_KEY]: { deployments: 'none' } } },
    { data: { 'another-key': { deployments: [record()] } } },
    aggregate([])
  ]) {
    assert.deepEqual(parseRecordedDeployments(payload), [], JSON.stringify(payload))
  }
  // Entries that cannot be used are left out; the usable one beside them is kept.
  const mixed = aggregate([
    null,
    'text',
    record({ vm_name: '' }),
    record({ deployed_at: 'yesterday' }),
    record({ deployed_at: '' }),
    record({ rootfs_item_hash: 'abc' }),
    record({ rootfs_item_hash: 7 }),
    record({ rootfs_version: '' }),
    record({ deployed_at: '5-1' })
  ])
  assert.deepEqual(parseRecordedDeployments(mixed).map((entry) => entry.deployedAt), ['5-1'])

  await withAleph({ deployments: [] }, async () => {
    await assert.rejects(loadLatestDeploymentManifest(SOURCE), /No recorded deployment/)
  })
  await withAleph({ aggregateStatus: 404 }, async () => {
    assert.deepEqual(await fetchRecordedDeployments(SOURCE), [])
  })
  await withAleph({ body: 'not json' }, async () => {
    await assert.rejects(loadLatestDeploymentManifest(SOURCE))
  })
})

test('the address and the vm name come from the host, and are checked', async () => {
  await withAleph({ deployments: [record()] }, async (calls) => {
    await assert.rejects(loadLatestDeploymentManifest({ address: 'not-an-address', vmName: 'orbitdb-relay' }), /40 hex digits/)
    await assert.rejects(loadLatestDeploymentManifest({ address: ADDRESS, vmName: ' ' }), /vmName is required/)
    assert.deepEqual(calls, [])
  })
})

test('a vm name without known manifest defaults needs them from the host', async () => {
  const deployments = [record({ vm_name: 'my-service', rootfs_version: 'my-service-v1.0.0' })]
  await withAleph({ deployments }, async () => {
    await assert.rejects(
      loadLatestDeploymentManifest({ address: ADDRESS, vmName: 'my-service' }),
      /No manifest defaults are known for "my-service"/
    )
    const latest = await loadLatestDeploymentManifest({
      address: ADDRESS,
      vmName: 'my-service',
      manifest: { rootfsSizeMiB: 4096, requiredPortForwards: [{ port: 22, tcp: true, udp: false, purpose: 'SSH' }] }
    })
    assert.equal(latest.state.valid, true)
    assert.equal(latest.state.manifest.profile, 'my-service')
    assert.equal(latest.state.manifest.rootfsSizeMiB, 4096)
  })
  // The host's fields go over the profile's defaults.
  await withAleph({ deployments: [record()] }, async () => {
    const latest = await loadLatestDeploymentManifest({ ...SOURCE, manifest: { rootfsSizeMiB: 40960 } })
    assert.equal(latest.state.manifest.rootfsSizeMiB, 40960)
    assert.equal(latest.state.manifest.requiredPortForwards.length, 7)
  })
})

test('formatRootfsVersionLabel names the image and its version', () => {
  assert.equal(formatRootfsVersionLabel({ profile: 'orbitdb-relay', version: 'orbitdb-relay-v0.11.2' }), 'orbitdb-relay v0.11.2')
  assert.equal(formatRootfsVersionLabel({ profile: 'uc-go-peer', version: 'v0.4.0' }), 'uc-go-peer v0.4.0')
  assert.equal(formatRootfsVersionLabel({ version: 'relay-v0.1.0' }), 'relay-v0.1.0')
  assert.equal(formatRootfsVersionLabel({ profile: 'orbitdb-relay', version: 'orbitdb-relay-override' }), 'orbitdb-relay-override')
  assert.equal(formatRootfsVersionLabel(null), '')
})
