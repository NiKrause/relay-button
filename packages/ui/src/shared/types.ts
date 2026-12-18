import type {
  BalanceResponse,
  Crn,
  InstanceExecution,
  InstanceMessage,
  InstancePricing,
  RootfsManifest,
  RootfsManifestState,
  RootfsResolution,
  Tier
} from '../../../browser/src/types.ts'
import type { CrnSource, CrnSourcePreference } from '../../../browser/src/aleph-api.ts'
import type { UsdEurRate } from '../../../browser/src/money.ts'
import type { LatestDeploymentSource } from '../../../browser/src/latest-deployment.ts'
import type { ResolvedManifestSource } from './manifest-source'
import type { DeploymentProgressEvent } from '../../../shared-types/src/deployment.ts'
import type { FabCorner } from './fab-position'
import type { AttestWasm } from "../../../browser/src/confidential.ts";

export type SponsorRelayHealthTone = 'ok' | 'caution' | 'error' | 'idle'

export interface SponsorRelayUcanStoreBootstrapInput {
  adminDid: string
  serviceDid: string
  spaceDid: string
  rootDelegationProof: string
  allowedCapabilities: string
  defaultUserDelegationExpiration: string
  maxUserDelegationExpiration: string
  pwaOrigin: string
  serviceOrigin: string
}

export interface SponsorRelayConfidentialStart {
  /** STORE item hash of the LUKS-encrypted rootfs (aleph-confidential-rootfs, or the reusable workflow's confidential_rootfs_item_hash). */
  rootfsItemHash: string
  /** Its size in MiB, if larger than the manifest's rootfs. */
  rootfsSizeMiB?: number
  /** `wss://…/attest` of an attest relay (@le-space/attest-relay). */
  relayUrl: string
  /**
   * Loads the attestation WASM, e.g.
   * `async () => { const m = await import('@le-space/attest-wasm/pkg/relay_button_attest.js'); await m.default(); return m }`.
   */
  loadWasm: () => Promise<AttestWasm>
  /** An SNP instance runtime by name (vm-images); the network's default if absent. */
  runtimeName?: string
  /**
   * localStorage key under which nodes AMD cannot vouch for (KDS has no VCEK
   * for their chip) are remembered for a week and tried last. Omit it and
   * they are remembered for the page only.
   */
  refusedNodesStorageKey?: string
}

export interface SponsorRelayProps {
  debug?: boolean
  manifestUrl?: string
  manifestJson?: string
  /**
   * Deploy the image of the newest successful deployment recorded under an
   * address the host trusts, for example
   * `{ address: '0x…', vmName: 'orbitdb-relay' }`. Used when `manifestJson` is
   * empty; `manifestUrl` is the fallback when the record cannot be read.
   */
  latestDeploymentFrom?: LatestDeploymentSource
  sshPublicKey?: string
  instanceName?: string
  ucanStoreBootstrap?: Partial<SponsorRelayUcanStoreBootstrapInput>
  showInstances?: boolean
  openByDefault?: boolean
  launcherMode?: 'floating' | 'inline'
  version?: string
  /** Repository linked by the GitHub mark next to the version; empty or null hides it. */
  sourceUrl?: string | null
  apiHost?: string
  apiHosts?: string | readonly string[]
  crnListUrl?: string
  /**
   * Where the euro rate for one US dollar is read when the prices are loaded:
   * an address answering like Frankfurter's `latest?base=USD&symbols=EUR`.
   * Defaults to Frankfurter, which passes on the ECB's daily reference rate.
   * `null` or an empty string asks nobody: the summary then carries dollars
   * only.
   */
  exchangeRateUrl?: string | null
  /**
   * Which CRN source to read. `auto` falls back to the corechannel aggregate
   * when crns.json is down, `aggregate` skips crns.json, `list` disables the
   * fallback. `localStorage.LE_SPACE_CRN_SOURCE` overrides this at runtime.
   */
  crnSource?: CrnSourcePreference
  /**
   * Ask for a confidential VM (AMD SEV-SNP): only nodes that report SEV-SNP and
   * run a patched aleph-vm are offered, and pricing uses Aleph's
   * `instance_confidential` entry. The person can switch it in the panel too.
   * Starting one needs `confidentialStart`; without it the panel refuses.
   */
  confidential?: boolean
  /**
   * What a confidential start needs (relay-button#169): the encrypted rootfs,
   * an attest relay, and the attestation WASM. The browser computes the
   * launch measurements for the connected wallet, signs the INSTANCE with
   * them, verifies the guest through the relay against AMD, and unlocks it
   * with the passphrase the person enters, signed by their wallet.
   */
  confidentialStart?: SponsorRelayConfidentialStart
  schedulerApiHost?: string
  twoN6ApiHost?: string
  /**
   * Which corner the floating launcher starts in. Consumers could not place it
   * at all before: the launcher is `position: fixed`, so a wrapper around it
   * collapses to 0x0 and has no box to position or drag.
   */
  position?: FabCorner
  /** Let the user drag the launcher. The panel follows it. */
  draggable?: boolean
  /**
   * localStorage key for the dragged position. Omit it and nothing is
   * persisted -- a library that writes to storage unasked collides with its
   * host.
   */
  positionStorageKey?: string
}

export interface SponsorRelayWalletState {
  connected: boolean
  address: string | null
  chainId: string | null
  isMetaMask: boolean
}

export interface SponsorRelayPricingSummary {
  pricing: InstancePricing | null
  tier: Tier | null
  requiredCredits: number | null
  availableCredits: number | null
  vcpus: number | null
  memoryMiB: number | null
  diskMiB: number | null
  /** The same figures in money, and where each number comes from. */
  money: SponsorRelayMoney
}

/**
 * `requiredCredits` and `availableCredits` in US dollars and, where a rate
 * could be read, in euros. Dollars follow from credits by a fixed ratio and
 * are there whenever the credits are; euros are null without a rate, and the
 * host shows dollars only rather than guess.
 */
export interface SponsorRelayMoney {
  /** `requiredCredits` in US dollars (per hour, like the credits). */
  requiredUsd: number | null
  /** `availableCredits` in US dollars. */
  availableUsd: number | null
  /** `requiredCredits` in euros; null without a rate. */
  requiredEur: number | null
  /** `availableCredits` in euros; null without a rate. */
  availableEur: number | null
  /** The euro rate used, with its day and the address it was read at. */
  eurRate: UsdEurRate | null
  /** Credits for one US dollar. */
  creditsPerUsd: number
  /** Where Aleph writes that ratio down. */
  creditsPerUsdSource: string
  /** The address that states the price per hour in credits. */
  pricingSource: string
}

export interface SponsorRelayRootfsHealth {
  tone: SponsorRelayHealthTone
  label: string
  detail: string | null
  code?: 'manifest-invalid' | 'rootfs-not-found' | 'rootfs-verifying' | 'rootfs-pending' | 'rootfs-unavailable' | 'rootfs-ready'
}

export interface CompactInstanceDetails {
  messageStatus: string
  allocationSource: string | null
  crnUrl: string | null
  hostIpv4: string | null
  ipv6: string | null
  vmIpv4: string | null
  webUrl: string | null
  sshCommand: string | null
  /**
   * Hostname of the deployment's HTTPS proxy. The mapped ports are plain HTTP,
   * which a browser on an HTTPS page refuses to fetch, so this is the only
   * address the card can read the relay's own documents from.
   */
  proxyHostname: string | null
  mappedPorts: Array<{ label: string; hostPort: number | null }>
  execution: InstanceExecution | null
  error: string | null
}

/** One transport's worth of addresses, as the relay itself groups them. */
export interface SponsorRelayAddressGroup {
  key: string
  label: string
  addresses: string[]
}

/**
 * What a deployment reports about itself at `/multiaddrs`. Deliberately not
 * normalised into "the best address": the card shows what the relay says, and
 * choosing between addresses is the consumer's business, not this UI's.
 */
export interface SponsorRelayInstanceAddresses {
  status: 'idle' | 'loading' | 'ready' | 'unsupported' | 'error'
  /** Transport groups, empty for a profile that publishes no libp2p addresses. */
  groups: SponsorRelayAddressGroup[]
  /** Ready-to-paste environment block, when the profile publishes one. */
  pwaEnv: Record<string, string> | null
  /** Raw payload, rendered verbatim on the health tab. */
  payload: Record<string, unknown> | null
  peerId: string | null
  version: string | null
  fetchedAt: number | null
  error: string | null
  /** Source URL, shown so a person can curl exactly what the card read. */
  sourceUrl: string | null
}

export interface CompactInstanceRecord {
  instance: InstanceMessage
  details: CompactInstanceDetails
}

export interface CompactBootstrapRegistrationRecord {
  messageHash: string | null
  hash: string | null
  itemHash: string | null
  address: string | null
  time: number | null
  instanceItemHash: string | null
  confirmed: boolean
  content: {
    peerId: string
    registrationId?: string
    multiaddrs: string[]
    browserMultiaddrs?: string[]
    ownerAddress?: string
    publisherAddress?: string
    updatedAt: number
  } | null
}

export interface SponsorRelayState {
  ready: boolean
  open: boolean
  wallet: SponsorRelayWalletState
  manifestUrl: string
  manifestJson: string
  sshPublicKey: string
  instanceName: string
  ucanStoreBootstrap: SponsorRelayUcanStoreBootstrapInput
  tierId: string
  /** Confidential VM requested (AMD SEV-SNP); see the `confidential` prop. */
  confidential: boolean
  /** Whether the host set `confidentialStart`, so a confidential VM can start. */
  confidentialStartAvailable: boolean
  /** The encrypted rootfs's passphrase, held only until the unlock; never stored. */
  confidentialPassphrase: string
  showAdvanced: boolean
  showInstances: boolean
  showPasteManifest: boolean
  busy: {
    connectingWallet: boolean
    refreshing: boolean
    deploying: boolean
    deletingInstanceHash: string | null
    deletingRegistrationHash: string | null
  }
  statusText: string
  errorText: string | null
  manifestState: RootfsManifestState
  manifest: RootfsManifest | null
  /** Which source the manifest came from; `null` until the first load. */
  manifestSource: ResolvedManifestSource | null
  /** The image and its version for display, for example `orbitdb-relay v0.11.2`; empty without a manifest. */
  manifestVersionLabel: string
  rootfsResolution: RootfsResolution | null
  rootfsVerified: boolean
  rootfsHealth: SponsorRelayRootfsHealth
  pricingSummary: SponsorRelayPricingSummary
  balance: BalanceResponse | null
  crns: Crn[]
  /** Which source the current `crns` came from; `null` until the first load. */
  crnSource: CrnSource | null
  selectedCrn: Crn | null
  crnOptions: Array<{
    hash: string
    name: string | null
    score: number | null
    /** ISO country code, when known. */
    country: string | null
    /** aleph-vm version, when known. */
    version: string | null
    /** Shortened owner / reward address: nodes of one operator share it. */
    operator: string | null
  }>
  crnPinnedByUser: boolean
  instances: CompactInstanceRecord[]
  bootstrapRegistrations: CompactBootstrapRegistrationRecord[]
  orphanBootstrapRegistrations: CompactBootstrapRegistrationRecord[]
  lastDeploymentHash: string | null
  deploymentProgress: DeploymentProgressEvent
  /**
   * What each deployment reports at `/multiaddrs`, keyed by instance item hash.
   * Fetched on demand rather than with the instance list: AutoTLS addresses only
   * appear a minute or two after a deploy reports success, so this is state that
   * has to be refreshable on its own.
   */
  instanceAddresses: Record<string, SponsorRelayInstanceAddresses>
}

export type SponsorRelaySubscriber = (state: SponsorRelayState) => void
