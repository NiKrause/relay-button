import { loadLatestDeploymentManifest, type LatestDeploymentSource } from '../../../browser/src/latest-deployment.ts'
import { loadRootfsManifest, validateRootfsManifest } from '../../../browser/src/rootfs.ts'
import type { RootfsManifest, RootfsManifestState } from '../../../browser/src/types.ts'

export function resolveManifestSource(args: {
  manifestJson: string
}): RootfsManifestState | null {
  const trimmed = args.manifestJson.trim()
  if (!trimmed) return null

  try {
    return validateRootfsManifest(JSON.parse(trimmed) as RootfsManifest)
  } catch (error) {
    return {
      manifest: null,
      valid: false,
      errors: [error instanceof Error ? error.message : String(error)]
    }
  }
}

/** Where the panel's manifest came from. */
export type ManifestSourceKind = 'manifest-json' | 'latest-deployment' | 'manifest-url'

export interface ResolvedManifestSource {
  kind: ManifestSourceKind
  /** One sentence for the panel: which source was used, and why when it is a fallback. */
  detail: string
}

export interface ResolvedManifest {
  state: RootfsManifestState
  source: ResolvedManifestSource
}

function shortAddress(address: string): string {
  const trimmed = address.trim()
  return trimmed.length > 12 ? `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}` : trimmed
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The manifest the panel deploys, from the first source that applies:
 *
 * 1. `manifestJson`, when it is not empty;
 * 2. `latestDeploymentFrom`, the newest recorded deployment of an address the
 *    host trusts;
 * 3. `manifestUrl`.
 *
 * When the recorded deployments cannot be read, or hold nothing deployable,
 * the manifest URL is used and `source.detail` says why. `manifestJson` is the
 * host's or the user's own word and is never replaced by another source.
 */
export async function resolveManifestFromSources(args: {
  manifestJson: string
  latestDeploymentFrom?: LatestDeploymentSource | null
  manifestUrl: string
  apiHosts?: readonly string[]
}): Promise<ResolvedManifest> {
  const pasted = resolveManifestSource({ manifestJson: args.manifestJson })
  if (pasted) {
    return { state: pasted, source: { kind: 'manifest-json', detail: 'From the manifest JSON given to the panel.' } }
  }

  const from = args.latestDeploymentFrom
  let fallbackReason = ''
  if (from && (from.address ?? '').trim() && (from.vmName ?? '').trim()) {
    try {
      const latest = await loadLatestDeploymentManifest(from, { apiHosts: args.apiHosts })
      const passedOver =
        latest.skipped.length > 0
          ? ` ${latest.skipped.length} newer ${latest.skipped.length === 1 ? 'record was' : 'records were'} passed over: ${latest.skipped[0].reason}`
          : ''
      return {
        state: latest.state,
        source: {
          kind: 'latest-deployment',
          detail: `From the newest recorded deployment of ${from.vmName} by ${shortAddress(from.address)} (run ${latest.deployment.deployedAt}).${passedOver}`
        }
      }
    } catch (error) {
      fallbackReason = messageOf(error)
    }
  }

  let state: RootfsManifestState
  try {
    state = await loadRootfsManifest(args.manifestUrl)
  } catch (error) {
    // Both sources failed: say so for both, the panel shows one message.
    if (!fallbackReason) throw error
    throw new Error(
      `${messageOf(error)} The recorded deployments could not be used either: ${fallbackReason}`
    )
  }
  return {
    state,
    source: {
      kind: 'manifest-url',
      detail: fallbackReason
        ? `From the manifest URL, because the recorded deployments could not be used: ${fallbackReason}`
        : 'From the manifest URL.'
    }
  }
}
