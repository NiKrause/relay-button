import type { PortMapping } from './runtime'

export type VmBootstrapConfigStatus = 'pending' | 'applied' | 'expired' | 'failed'

export type VmBootstrapConfigSignalType = 'applied'

export interface VmBootstrapConfigRuntime {
  publicIpv4: string
  publicIpv6?: string | null
  /**
   * Whether an orbitdb-relay listens on IPv6 and announces `publicIpv6` on its
   * guest ports. Absent, the guest decides, and it does; `false` keeps it off,
   * for a node that drops inbound IPv6 to those ports.
   */
  announcePublicIpv6?: boolean
  proxyUrl?: string | null
  mappedPorts: Record<string, PortMapping>
}

export interface VmBootstrapConfigBootstrap {
  registrationId?: string | null
  ownerAuthorizationBase64?: string | null
}

export interface VmBootstrapConfigRecord {
  deploymentToken: string
  profile: string
  ownerAddress: string
  instanceItemHash: string
  createdAt: string
  expiresAt: string
  status: VmBootstrapConfigStatus
  runtime: VmBootstrapConfigRuntime
  bootstrap?: VmBootstrapConfigBootstrap | null
}

export type VmBootstrapConfigAggregate = Record<string, VmBootstrapConfigRecord>

export interface VmBootstrapConfigSignalRecord {
  deploymentToken: string
  status: VmBootstrapConfigSignalType
  profile: string
  ownerAddress: string
  instanceItemHash: string
  updatedAt: string
  publisherAddress?: string | null
  authorization?: unknown
  peerId?: string | null
  probeMultiaddrs?: string[]
  browserBootstrapMultiaddrs?: string[]
}
