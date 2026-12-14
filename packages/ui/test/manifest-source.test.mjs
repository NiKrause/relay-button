import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveManifestSource } from '../dist/shared/index.js'

test('resolveManifestSource parses pasted manifest JSON', () => {
  const result = resolveManifestSource({
    manifestJson: JSON.stringify({
      profile: 'orbitdb-relay',
      version: 'relay-v0.1.0',
      rootfsItemHash: 'f'.repeat(64),
      rootfsSizeMiB: 20480,
      createdAt: '2026-05-22T00:00:00.000Z'
    })
  })

  assert.equal(result?.valid, true)
  assert.equal(result?.manifest?.version, 'relay-v0.1.0')
})

test('resolveManifestSource reports invalid pasted JSON', () => {
  const result = resolveManifestSource({
    manifestJson: '{bad json'
  })

  assert.equal(result?.valid, false)
  assert.equal(Array.isArray(result?.errors), true)
})

// manifestJson, then the newest recorded deployment, then manifestUrl.

const { resolveManifestFromSources } = await import('../dist/shared/index.js')

const ADDRESS = '0x00000000000000000000000000000000000000d1'
const KEY = 'uc-go-peer-successful-deployments'
const hash = (digit) => digit.repeat(64)
const urlManifest = {
  profile: 'orbitdb-relay',
  version: 'orbitdb-relay-v0.9.0',
  rootfsItemHash: hash('f'),
  rootfsSizeMiB: 20480,
  createdAt: '2026-05-22T00:00:00.000Z'
}
const pastedManifest = { ...urlManifest, version: 'orbitdb-relay-v0.1.0', rootfsItemHash: hash('e') }
const deployment = {
  vm_name: 'orbitdb-relay',
  deployed_at: '100-1',
  rootfs_version: 'orbitdb-relay-v0.11.2',
  rootfs_item_hash: hash('a')
}

/** Stand in for the manifest URL and for Aleph; `aggregate` may be a status code. */
async function withSources({ aggregate = [deployment], store = 'processed', url = urlManifest }, run) {
  const originalFetch = globalThis.fetch
  const asked = []
  globalThis.fetch = async (input) => {
    const target = new URL(String(input))
    if (target.pathname.startsWith('/api/v0/aggregates/')) {
      asked.push('aggregate')
      if (typeof aggregate === 'number') return new Response('unavailable', { status: aggregate })
      return new Response(JSON.stringify({ data: { [KEY]: { deployments: aggregate } } }), { status: 200 })
    }
    if (target.pathname.startsWith('/api/v0/messages/')) {
      asked.push('store')
      return new Response(JSON.stringify({ status: store, reception_time: '2026-11-17T06:33:00Z', message: { type: 'STORE' } }), { status: 200 })
    }
    asked.push('url')
    if (typeof url === 'number') return new Response('missing', { status: url })
    return new Response(JSON.stringify(url), { status: 200 })
  }
  try {
    return await run(asked)
  } finally {
    globalThis.fetch = originalFetch
  }
}

const sources = (extra = {}) => ({
  manifestJson: '',
  manifestUrl: 'https://example.com/rootfs-manifest.json',
  latestDeploymentFrom: { address: ADDRESS, vmName: 'orbitdb-relay' },
  apiHosts: ['https://api.aleph.im'],
  ...extra
})

test('manifestJson wins over the recorded deployments and the manifest URL', async () => {
  await withSources({}, async (asked) => {
    const result = await resolveManifestFromSources(sources({ manifestJson: JSON.stringify(pastedManifest) }))
    assert.equal(result.source.kind, 'manifest-json')
    assert.equal(result.state.manifest.version, 'orbitdb-relay-v0.1.0')
    assert.deepEqual(asked, [])
  })
  // Also when it is not valid: it is the host's own word and is not replaced.
  await withSources({}, async (asked) => {
    const result = await resolveManifestFromSources(sources({ manifestJson: '{bad json' }))
    assert.equal(result.source.kind, 'manifest-json')
    assert.equal(result.state.valid, false)
    assert.deepEqual(asked, [])
  })
})

test('the recorded deployments win over the manifest URL', async () => {
  await withSources({}, async (asked) => {
    const result = await resolveManifestFromSources(sources())
    assert.equal(result.source.kind, 'latest-deployment')
    assert.equal(result.state.valid, true)
    assert.equal(result.state.manifest.version, 'orbitdb-relay-v0.11.2')
    assert.equal(result.state.manifest.rootfsItemHash, hash('a'))
    assert.match(result.source.detail, /newest recorded deployment of orbitdb-relay by 0x0000…00d1 \(run 100-1\)/)
    assert.deepEqual(asked, ['aggregate', 'store'])
  })
})

test('without latestDeploymentFrom the manifest URL is read, as before', async () => {
  for (const latestDeploymentFrom of [undefined, null, { address: '', vmName: 'orbitdb-relay' }, { address: ADDRESS, vmName: '' }]) {
    await withSources({}, async (asked) => {
      const result = await resolveManifestFromSources(sources({ latestDeploymentFrom }))
      assert.deepEqual(result.source, { kind: 'manifest-url', detail: 'From the manifest URL.' })
      assert.equal(result.state.manifest.version, 'orbitdb-relay-v0.9.0')
      assert.deepEqual(asked, ['url'])
    })
  }
})

test('when the recorded deployments cannot be read, the manifest URL is used and the panel is told why', async () => {
  await withSources({ aggregate: 503 }, async (asked) => {
    const result = await resolveManifestFromSources(sources())
    assert.equal(result.source.kind, 'manifest-url')
    assert.match(result.source.detail, /^From the manifest URL, because the recorded deployments could not be used: Deployments record request failed: 503/)
    assert.equal(result.state.manifest.version, 'orbitdb-relay-v0.9.0')
    assert.deepEqual(asked, ['aggregate', 'url'])
  })
})

test('the manifest URL is also used when the record holds nothing deployable', async () => {
  for (const [options, reason] of [
    [{ aggregate: [] }, /No recorded deployment of "orbitdb-relay"/],
    [{ aggregate: [{ ...deployment, vm_name: 'uc-go-peer' }] }, /No recorded deployment of "orbitdb-relay"/],
    [{ aggregate: 'malformed' }, /No recorded deployment/],
    [{ store: 'removing' }, /has a processed rootfs STORE/]
  ]) {
    await withSources(options, async () => {
      const result = await resolveManifestFromSources(sources())
      assert.equal(result.source.kind, 'manifest-url')
      assert.match(result.source.detail, reason)
      assert.equal(result.state.manifest.rootfsItemHash, hash('f'))
    })
  }
})

test('when neither the record nor the manifest URL can be read, the error names both', async () => {
  await withSources({ aggregate: 503, url: 404 }, async () => {
    await assert.rejects(
      resolveManifestFromSources(sources()),
      /Rootfs manifest request failed: 404 The recorded deployments could not be used either: Deployments record request failed: 503/
    )
  })
  await withSources({ url: 404 }, async () => {
    await assert.rejects(resolveManifestFromSources(sources({ latestDeploymentFrom: undefined })), /^Error: Rootfs manifest request failed: 404$/)
  })
})
