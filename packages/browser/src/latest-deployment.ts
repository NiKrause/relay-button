import { DEFAULT_ALEPH_API_HOSTS } from './aleph-api'
import { fetchWithTimeout } from './http'
import { ITEM_HASH_RE, validateRootfsManifest } from './rootfs'
import type { RootfsManifest, RootfsManifestState } from './types'

// ---------------------------------------------------------------------------
// A manifest from the newest recorded deployment
//
// A deploy workflow that ends well records what it deployed in an Aleph
// aggregate under the address that deploys: one entry per deployment, with the
// rootfs it used. A host that trusts that address can deploy "whatever was
// deployed last" without keeping a rootfs-manifest.json up to date by hand.
//
// The record names the image and its version, nothing more. What else a
// manifest holds (ports, image size, how the guest is configured) belongs to
// the profile and comes from the defaults below or from the host.
// ---------------------------------------------------------------------------

/** The aggregate key the deploy workflows write their successful deployments under. */
export const DEFAULT_SUCCESSFUL_DEPLOYMENTS_KEY = 'uc-go-peer-successful-deployments'

/** One deployment as the aggregate records it; only the fields a manifest is built from are required. */
export interface RecordedDeployment {
  vmName: string
  /** `<run id>-<attempt>` of the workflow run that deployed it. */
  deployedAt: string
  rootfsItemHash: string
  rootfsVersion: string
  rootfsCid: string | null
  instanceItemHash: string | null
  relayPeerId: string | null
}

/** What a manifest holds beyond the image and its version. */
export type RootfsManifestDefaults = Omit<RootfsManifest, 'version' | 'rootfsItemHash' | 'createdAt'>

export interface LatestDeploymentSource {
  /** The address whose deployments the host trusts. Nothing in the packages supplies one. */
  address: string
  /** The `vm_name` of the deployments to consider, for example `orbitdb-relay`. */
  vmName: string
  /** Defaults to {@link DEFAULT_SUCCESSFUL_DEPLOYMENTS_KEY}. */
  aggregateKey?: string
  /**
   * Manifest fields for this image, over the defaults of its profile. Needed
   * for a `vmName` that {@link ROOTFS_MANIFEST_DEFAULTS} does not know.
   */
  manifest?: Partial<RootfsManifestDefaults>
}

export interface LatestDeploymentOptions {
  /** Tried in order; the next one is asked when one fails. Defaults to the package's API hosts. */
  apiHosts?: readonly string[]
}

export interface LatestDeploymentManifest {
  state: RootfsManifestState
  /** The record the manifest was built from. */
  deployment: RecordedDeployment
  /** Newer records that were passed over, with the reason. */
  skipped: Array<{ deployment: RecordedDeployment; reason: string }>
}

/**
 * Manifest fields per profile, as the image builder writes them. The ports of
 * `orbitdb-relay` are those of its reference contract
 * (`packages/rootfs/reference/orbitdb-relay/contract.json`); a test keeps the
 * two equal.
 */
export const ROOTFS_MANIFEST_DEFAULTS: Readonly<Record<string, RootfsManifestDefaults>> = {
  'orbitdb-relay': {
    profile: 'orbitdb-relay',
    rootfsInstallStrategy: 'prebaked',
    requiresBootstrapNetwork: false,
    supportsBootstrapConfigAggregate: true,
    bootstrapSummary: 'Dependencies are preinstalled in the image.',
    requiredPortForwards: [
      { port: 22, tcp: true, udp: false, purpose: 'SSH' },
      { port: 80, tcp: true, udp: false, purpose: 'Temporary setup endpoint' },
      { port: 9091, tcp: true, udp: false, purpose: 'libp2p TCP' },
      { port: 9092, tcp: true, udp: false, purpose: 'libp2p WebSocket and AutoTLS' },
      { port: 443, tcp: true, udp: false, purpose: 'Caddy HTTPS and WSS proxy' },
      { port: 9093, tcp: false, udp: true, purpose: 'WebRTC direct' },
      { port: 9094, tcp: false, udp: true, purpose: 'QUIC' }
    ],
    rootfsSizeMiB: 20480
  }
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** `<run id>-<attempt>` as numbers, or `null` when it is not of that form. */
function deployedAtParts(deployedAt: string): number[] | null {
  if (!/^[0-9]+(-[0-9]+)*$/u.test(deployedAt)) return null
  return deployedAt.split('-').map((part) => Number(part))
}

/**
 * Order two `deployed_at` values, newest last. Run ids only grow, so the parts
 * are compared as numbers: `10-1` is newer than `9-2`.
 */
export function compareDeployedAt(left: string, right: string): number {
  const a = deployedAtParts(left) ?? []
  const b = deployedAtParts(right) ?? []
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * The deployments an aggregate answer records under `key`. An entry that is
 * not an object, or lacks a `vm_name`, a `deployed_at` of the expected form, a
 * rootfs item hash or a version, is left out. An answer of another shape
 * yields none.
 */
export function parseRecordedDeployments(
  payload: unknown,
  key: string = DEFAULT_SUCCESSFUL_DEPLOYMENTS_KEY
): RecordedDeployment[] {
  const data = (payload as { data?: Record<string, unknown> | null } | null)?.data
  const entry = data && typeof data === 'object' ? (data[key] as { deployments?: unknown } | null) : null
  const deployments = entry && typeof entry === 'object' ? entry.deployments : null
  if (!Array.isArray(deployments)) return []

  const records: RecordedDeployment[] = []
  for (const candidate of deployments) {
    if (!candidate || typeof candidate !== 'object') continue
    const raw = candidate as Record<string, unknown>
    const vmName = asText(raw.vm_name)
    const deployedAt = asText(raw.deployed_at)
    const rootfsItemHash = asText(raw.rootfs_item_hash)
    const rootfsVersion = asText(raw.rootfs_version)
    if (!vmName || !rootfsVersion) continue
    if (!deployedAtParts(deployedAt) || !ITEM_HASH_RE.test(rootfsItemHash)) continue
    records.push({
      vmName,
      deployedAt,
      rootfsItemHash,
      rootfsVersion,
      rootfsCid: asText(raw.rootfs_cid) || null,
      instanceItemHash: asText(raw.instance_item_hash) || null,
      relayPeerId: asText(raw.relay_peer_id) || null
    })
  }
  return records
}

/** The recorded deployments of one `vmName`, newest first. */
export function selectRecordedDeployments(
  records: readonly RecordedDeployment[],
  vmName: string
): RecordedDeployment[] {
  return records
    .filter((record) => record.vmName === vmName)
    .sort((left, right) => compareDeployedAt(right.deployedAt, left.deployedAt))
}

/** Ask each API host in turn; the first answer `read` accepts is returned. */
async function fromFirstHost<T>(
  apiHosts: readonly string[] | undefined,
  read: (apiHost: string) => Promise<T>
): Promise<T> {
  const hosts = apiHosts && apiHosts.length > 0 ? apiHosts : DEFAULT_ALEPH_API_HOSTS
  let lastError: unknown = null
  for (const apiHost of hosts) {
    try {
      return await read(apiHost)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'No Aleph API host answered.'))
}

/** The deployments recorded under an address, as the first API host that answers lists them. */
export async function fetchRecordedDeployments(
  source: Pick<LatestDeploymentSource, 'address' | 'aggregateKey'>,
  options: LatestDeploymentOptions = {}
): Promise<RecordedDeployment[]> {
  const address = asText(source.address)
  if (!/^0x[0-9a-fA-F]{40}$/u.test(address)) {
    throw new Error('The address whose deployments are read must be 0x followed by 40 hex digits.')
  }
  const key = asText(source.aggregateKey) || DEFAULT_SUCCESSFUL_DEPLOYMENTS_KEY

  return fromFirstHost(options.apiHosts, async (apiHost) => {
    const url = new URL(`/api/v0/aggregates/${address}.json`, apiHost)
    url.searchParams.set('keys', key)
    const response = await fetchWithTimeout(url, { cache: 'no-cache' })
    // Aleph answers 404 for an address that has no such aggregate.
    if (response.status === 404) return []
    if (!response.ok) throw new Error(`Deployments record request failed: ${response.status}`)
    return parseRecordedDeployments(await response.json(), key)
  })
}

/** The status and time of a rootfs STORE, or `null` when Aleph does not know the item. */
async function fetchRootfsStore(
  itemHash: string,
  options: LatestDeploymentOptions
): Promise<{ status: string; type: string; receptionTime: string | null } | null> {
  return fromFirstHost(options.apiHosts, async (apiHost) => {
    const response = await fetchWithTimeout(new URL(`/api/v0/messages/${itemHash}`, apiHost), {
      cache: 'no-cache'
    })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`Rootfs lookup failed: ${response.status}`)
    const payload = (await response.json()) as Record<string, unknown>
    const message =
      payload.message && typeof payload.message === 'object' ? (payload.message as Record<string, unknown>) : null
    const seconds = typeof message?.time === 'number' ? message.time : null
    return {
      status: asText(payload.status).toLowerCase(),
      type: asText(payload.type ?? message?.type).toUpperCase(),
      receptionTime:
        asText(payload.reception_time) || (seconds != null ? new Date(seconds * 1000).toISOString() : null)
    }
  })
}

/**
 * The manifest of the newest recorded deployment of `source.vmName` whose
 * rootfs STORE Aleph reports as `processed`. A newer record whose STORE is in
 * another state, or is not known to Aleph, is passed over and listed in
 * `skipped`.
 *
 * Throws when the record cannot be read, when it holds no deployment of that
 * name, when none of them has a processed STORE, and when the manifest fields
 * of the profile are not known.
 */
export async function loadLatestDeploymentManifest(
  source: LatestDeploymentSource,
  options: LatestDeploymentOptions = {}
): Promise<LatestDeploymentManifest> {
  const vmName = asText(source.vmName)
  if (!vmName) throw new Error('A vmName is required to choose among the recorded deployments.')

  const defaults = { ...ROOTFS_MANIFEST_DEFAULTS[vmName], ...source.manifest } as Partial<RootfsManifestDefaults>
  if (!Number.isInteger(defaults.rootfsSizeMiB)) {
    throw new Error(
      `No manifest defaults are known for "${vmName}"; pass its ports and rootfsSizeMiB with the source.`
    )
  }

  const candidates = selectRecordedDeployments(await fetchRecordedDeployments(source, options), vmName)
  if (candidates.length === 0) {
    throw new Error(`No recorded deployment of "${vmName}" was found under ${asText(source.address)}.`)
  }

  const skipped: LatestDeploymentManifest['skipped'] = []
  for (const deployment of candidates) {
    const store = await fetchRootfsStore(deployment.rootfsItemHash, options)
    if (!store || store.type !== 'STORE' || store.status !== 'processed') {
      skipped.push({
        deployment,
        reason: !store
          ? 'Aleph does not know its rootfs.'
          : store.type !== 'STORE'
            ? `its rootfs reference is a ${store.type || 'message of another type'}, not a STORE.`
            : `its rootfs STORE is ${store.status || 'in an unknown state'}, not processed.`
      })
      continue
    }

    const manifest: RootfsManifest = {
      ...(defaults as RootfsManifestDefaults),
      profile: defaults.profile ?? vmName,
      version: deployment.rootfsVersion,
      rootfsItemHash: deployment.rootfsItemHash,
      createdAt: store.receptionTime ?? new Date().toISOString()
    }
    return { state: validateRootfsManifest(manifest), deployment, skipped }
  }

  throw new Error(
    `None of the ${candidates.length} recorded deployments of "${vmName}" has a processed rootfs STORE.`
  )
}

/**
 * A rootfs version for display: `orbitdb-relay-v0.11.2` under the profile
 * `orbitdb-relay` reads `orbitdb-relay v0.11.2`. Another form is shown as it is.
 */
export function formatRootfsVersionLabel(manifest: Pick<RootfsManifest, 'profile' | 'version'> | null | undefined): string {
  const version = asText(manifest?.version)
  const profile = asText(manifest?.profile)
  if (!version) return ''
  if (profile && version.startsWith(`${profile}-v`)) return `${profile} ${version.slice(profile.length + 1)}`
  if (profile && !version.startsWith(profile)) return `${profile} ${version}`
  return version
}
