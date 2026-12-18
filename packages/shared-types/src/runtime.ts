export interface PortMapping {
  host?: number
  tcp?: boolean
  udp?: boolean
}

export interface CrnSystemUsage {
  cpu?: {
    count?: number
  }
  mem?: {
    available_kB?: number
  }
  disk?: {
    available_kB?: number
  }
  active?: boolean
}

export interface CrnRecord {
  hash: string
  name?: string
  address?: string
  score?: number | string | null
  qemu_support?: boolean
  city?: string | null
  region?: string | null
  country?: string | null
  country_code?: string | null
  resolved_ip?: string | null
  geo_source?: string | null
  system_usage?: CrnSystemUsage | null
  /** Registered owner of the node (corechannel aggregate). */
  owner?: string | null
  /** Where the node's rewards go (crns.json); names the operator when owner is absent. */
  payment_receiver_address?: string | null
  /** aleph-vm version, from crns.json or the node's /status/config. */
  version?: string | null
  /** crns.json's flag; does not say whether SEV-SNP or only SEV / SEV-ES. */
  confidential_support?: boolean
  /** CPU features from /about/usage/system, e.g. ["sev", "sev_es", "sev_snp"]. */
  cpu_features?: string[] | null
  /** TEE properties from /about/usage/system; present for SEV-SNP nodes. */
  tee?: CrnTeeProperties | null
}

export interface CrnTeeProperties {
  sev_snp?: {
    supported_vcpu_types?: string[]
  }
}

export type ReferenceStatus = 'processed' | 'pending' | 'rejected' | 'removing' | 'removed' | 'unknown' | 'missing'

export interface RuntimeMetadata {
  hostIpv4?: string | null
  ipv6?: string | null
  proxyUrl?: string | null
  mappedPorts?: Record<string, PortMapping>
}

export interface MessageReference {
  itemHash: string
  status: ReferenceStatus
  type: string | null
}

export interface InstanceAllocationNode {
  node_id?: string
  url?: string
  ipv6?: string | null
  supports_ipv6?: boolean
}

export interface InstanceAllocationPeriod {
  start_timestamp?: string
  duration_seconds?: number
}

export interface InstanceAllocation {
  source: 'scheduler' | 'manual'
  crnHash?: string | null
  crnUrl?: string | null
  node?: InstanceAllocationNode | null
  vmIpv6?: string | null
  period?: InstanceAllocationPeriod | null
}

export interface InstanceExecutionStatus {
  defined_at?: string | null
  preparing_at?: string | null
  prepared_at?: string | null
  starting_at?: string | null
  started_at?: string | null
  stopping_at?: string | null
  stopped_at?: string | null
}

export interface InstanceExecutionNetworking {
  ipv4?: string | null
  ipv6?: string | null
  ipv4_network?: string | null
  host_ipv4?: string | null
  ipv6_network?: string | null
  ipv6_ip?: string | null
  ipv4_ip?: string | null
  proxy_url?: string | null
  mapped_ports?: Record<string, PortMapping>
}

/**
 * What the node's agent reports about a VM the supervisor has not taken over
 * yet: `allocation` in /v2/about/executions/list, aleph-vm 2.2.0 and later.
 */
export interface InstanceExecutionAllocation {
  /** `planned`, `resolving`, `downloading` or `failed`. */
  state: string | null
  attempts?: number | null
  error?: {
    code: string | null
    message: string | null
  } | null
  next_retry_at?: string | null
}

export interface InstanceExecution {
  crnUrl: string
  version: 'v1' | 'v2'
  running?: boolean
  networking: InstanceExecutionNetworking
  status?: InstanceExecutionStatus | null
  allocation?: InstanceExecutionAllocation | null
}

export interface InstanceWebAccess {
  url?: string | null
  active?: boolean | null
  subdomain?: string | null
}

/** A start the node reports as failed, with the node's own code and sentence. */
export interface RuntimeAllocationFailure {
  code: string
  message: string | null
  attempts: number | null
  nextRetryAt: string | null
  /** True when no later attempt on this node does better, so polling it is pointless. */
  final: boolean
}

export interface RuntimeDiagnostics {
  state: string
  reason: string | null
  timedOut?: boolean
  schedulerSource?: string | null
  executionSeen?: boolean
  webAccessActive?: boolean | null
  mappedPortCount?: number
  proxyUrl?: string | null
  /** Set with the state `allocation-failed`. */
  allocationFailure?: RuntimeAllocationFailure | null
}

export interface InstanceRuntimeDetails {
  messageStatus: 'processed' | 'pending' | 'rejected' | 'removing' | 'removed' | 'unknown'
  allocation: InstanceAllocation | null
  execution: InstanceExecution | null
  webAccess?: InstanceWebAccess | null
  webAccessUrl?: string | null
  hostIpv4?: string | null
  ipv6?: string | null
  proxyUrl?: string | null
  mappedPorts?: Record<string, PortMapping>
  diagnostics?: RuntimeDiagnostics | null
  sshCommand?: string | null
  selectedCrn?: CrnRecord | null
  executionLookupBlocked?: boolean
  error?: string | null
}
