// Records as two public services answered them on 2026-12-18, for the tests
// of the allocation state and of the candidate ranking.
//
// Kept as recorded: node names, scores, versions, `system_usage` figures, and
// every field of the execution record. Replaced: node hashes and addresses
// (placeholders under example.com), and `next_retry_at`, which was not kept
// when the record was taken. Owner and reward addresses are left out.

/**
 * One entry of `GET <crn>/v2/about/executions/list` on a node running
 * aleph-vm 2.2.0 that could not take a VM of 2 vCPU / 4096 MiB / 40960 MiB.
 * NodeCity3 and DV5 both answered this, word for word.
 */
export const EXECUTION_REFUSED_FOR_CAPACITY = {
  networking: {},
  status: {
    defined_at: null,
    preparing_at: null,
    prepared_at: null,
    starting_at: null,
    started_at: null,
    stopping_at: null,
    stopped_at: null
  },
  state: null,
  running: false,
  allocation: {
    state: 'failed',
    attempts: 3,
    error: {
      code: 'insufficient_capacity',
      message: 'This node has no room for this VM'
    },
    next_retry_at: '2026-12-18T09:41:30+00:00'
  }
}

/**
 * The same record with the allocation block rewritten from the shapes
 * aleph-vm documents (doc/scheduler-allocations.md at 2.2.0); these were not
 * recorded from a node.
 */
export function executionWithAllocation(allocation: Record<string, unknown> | null) {
  return { ...EXECUTION_REFUSED_FOR_CAPACITY, allocation }
}

export const EXECUTION_DOWNLOADING = executionWithAllocation({
  state: 'downloading',
  attempts: 0,
  error: null,
  next_retry_at: null
})

export const EXECUTION_MESSAGE_UNAVAILABLE = executionWithAllocation({
  state: 'failed',
  attempts: 1,
  error: {
    code: 'message_unavailable',
    message: "This VM's message could not be read from the network"
  },
  next_retry_at: '2026-12-18T09:40:30+00:00'
})

/** A VM that runs: the supervisor's word, and no allocation block. */
export const EXECUTION_RUNNING = {
  networking: {
    ipv4_network: '172.16.4.0/24',
    host_ipv4: '203.0.113.40',
    ipv6_network: '2001:db8:40::/124',
    ipv6_ip: '2001:db8:40::2',
    ipv4_ip: '172.16.4.2',
    mapped_ports: {
      '22': { host: 24022, tcp: true, udp: false }
    }
  },
  status: {
    defined_at: '2026-12-18T09:44:02+00:00',
    preparing_at: '2026-12-18T09:44:02+00:00',
    prepared_at: '2026-12-18T09:44:51+00:00',
    starting_at: '2026-12-18T09:44:51+00:00',
    started_at: '2026-12-18T09:45:08+00:00',
    stopping_at: null,
    stopped_at: null
  },
  state: 'running',
  running: true,
  allocation: null
}

function unpolledEntry(name: string, score: number, slug: string) {
  return {
    hash: `${slug}-hash`,
    name,
    address: `https://${slug}.example.com`,
    score,
    type: 'compute',
    status: 'linked',
    locked: false,
    inactive_since: null,
    config_from_crn: false,
    version: null,
    gpu_support: null,
    confidential_support: null,
    qemu_support: null,
    system_usage: null
  }
}

function polledEntry(
  name: string,
  score: number,
  slug: string,
  usage: { cpuCount: number; memAvailableKB: number; diskAvailableKB: number }
) {
  return {
    hash: `${slug}-hash`,
    name,
    address: `https://${slug}.example.com`,
    score,
    type: 'compute',
    status: 'linked',
    locked: false,
    inactive_since: null,
    config_from_crn: true,
    version: '2.2.0',
    gpu_support: false,
    confidential_support: false,
    qemu_support: true,
    system_usage: {
      cpu: { count: usage.cpuCount },
      mem: { available_kB: usage.memAvailableKB },
      disk: { available_kB: usage.diskAvailableKB },
      active: true
    }
  }
}

/**
 * The five best-scored entries of
 * `https://crns-list.aleph.sh/crns.json?filter_inactive=true`, in the order
 * the list's scores put them. Three of them the list's poller never reached:
 * they carry a score and nothing the node itself reported.
 */
export const CRN_LIST_TOP_FIVE = [
  unpolledEntry('AlephVision4', 0.9957197920589747, 'alephvision4'),
  unpolledEntry('NtS1', 0.9953745510905687, 'nts1'),
  polledEntry('NodeCity3', 0.9951467188682043, 'nodecity3', {
    cpuCount: 8,
    memAvailableKB: 42894258,
    diskAvailableKB: 720077029
  }),
  unpolledEntry('Free To Link Sunshine3', 0.9950411460882347, 'sunshine3'),
  polledEntry('DV5', 0.9949785214101692, 'dv5', {
    cpuCount: 8,
    memAvailableKB: 50614304,
    diskAvailableKB: 847102328
  })
]
