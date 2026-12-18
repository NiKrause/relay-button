import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeExecution } from '../src/aleph-normalizers.ts'
import {
  describeAllocationFailure,
  describeRuntimeAvailability,
  fetch2n6WebAccessUrl,
  fetchCrnExecutionMap,
  fetchSchedulerAllocation,
  fetchVmRuntime,
  waitForVmRuntime
} from '../src/runtime.ts'
import {
  EXECUTION_DOWNLOADING,
  EXECUTION_MESSAGE_UNAVAILABLE,
  EXECUTION_REFUSED_FOR_CAPACITY,
  EXECUTION_RUNNING,
  executionWithAllocation
} from './fixtures/crn-records.ts'

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload
    }
  }
}

test('fetchSchedulerAllocation normalizes scheduler allocation payloads', async () => {
  const result = await fetchSchedulerAllocation('instance-1', {
    fetch: async () =>
      jsonResponse({
        node: {
          node_id: 'crn-1',
          url: 'https://crn.example.com',
          ipv6: '2001:db8::1',
          supports_ipv6: true
        },
        vm_ipv6: '2001:db8::2',
        period: {
          start_timestamp: '2026-05-14T00:00:00Z',
          duration_seconds: 30
        }
      })
  })

  assert.equal(result?.source, 'scheduler')
  assert.equal(result?.crnHash, 'crn-1')
  assert.equal(result?.crnUrl, 'https://crn.example.com')
  assert.equal(result?.vmIpv6, '2001:db8::2')
})

test('fetch2n6WebAccessUrl normalizes proxy url payloads', async () => {
  const result = await fetch2n6WebAccessUrl('instance-1', {
    fetch: async () =>
      jsonResponse({
        subdomain: 'relay.example.com',
        active: false
      })
  })

  assert.equal(result?.url, 'https://relay.example.com')
  assert.equal(result?.active, false)
})

test('fetchCrnExecutionMap prefers v2 and falls back to v1', async () => {
  let callCount = 0
  const result = await fetchCrnExecutionMap('https://crn.example.com', {
    fetch: async (url) => {
      callCount += 1
      if (String(url).endsWith('/v2/about/executions/list')) {
        return jsonResponse({}, 404)
      }
      return jsonResponse({ abc: {} })
    }
  })

  assert.equal(callCount, 2)
  assert.equal(result.version, 'v1')
  assert.deepEqual(result.payload, { abc: {} })
})

test('describeRuntimeAvailability reports ready runtime when host IPv4 and mapped ports exist', () => {
  const result = describeRuntimeAvailability({
    allocation: { source: 'scheduler' },
    execution: { crnUrl: 'https://crn.example.com', version: 'v2', networking: { mapped_ports: {} } },
    hostIpv4: '203.0.113.9',
    proxyUrl: 'https://relay.example.com',
    mappedPorts: { '22': { host: 32022, tcp: true } }
  })

  assert.equal(result.state, 'ready')
  assert.equal(result.reason, null)
})

test('describeRuntimeAvailability reports invalid guest IPv6 for proxy-backed runtime', () => {
  const result = describeRuntimeAvailability({
    allocation: { source: 'scheduler' },
    execution: {
      crnUrl: 'https://crn.example.com',
      version: 'v2',
      networking: { mapped_ports: {}, ipv6_ip: 'fc00:1:2:3::42' }
    },
    hostIpv4: '203.0.113.9',
    ipv6: 'fc00:1:2:3::42',
    proxyUrl: 'https://relay.example.com',
    mappedPorts: { '22': { host: 32022, tcp: true } },
    requirePublicGuestIpv6ForProxy: true
  })

  assert.equal(result.state, 'execution-invalid-public-ipv6')
  assert.match(result.reason ?? '', /not globally routable/i)
})

test('describeRuntimeAvailability ignores scheduler or legacy IPv6 without a guest IPv6 address', () => {
  const result = describeRuntimeAvailability({
    allocation: { source: 'scheduler', vmIpv6: 'fc00:1:2:3::42' },
    execution: { crnUrl: 'https://crn.example.com', version: 'v2', networking: { mapped_ports: {} } },
    hostIpv4: '203.0.113.9',
    ipv6: 'fc00:1:2:3::42',
    proxyUrl: 'https://relay.example.com',
    mappedPorts: { '22': { host: 32022, tcp: true } },
    requirePublicGuestIpv6ForProxy: true
  })

  assert.equal(result.state, 'ready')
  assert.equal(result.reason, null)
})

test('fetchVmRuntime combines allocation, execution, and web access details', async () => {
  const result = await fetchVmRuntime({
    itemHash: 'instance-1',
    crnHash: 'crn-1',
    crns: [{ hash: 'crn-1', address: 'https://crn.example.com', name: 'CRN One' }],
    fetch: async (url) => {
      if (String(url).includes('scheduler.api.aleph.cloud')) {
        return jsonResponse({
          node: {
            node_id: 'crn-1',
            url: 'https://crn.example.com'
          },
          vm_ipv6: '2001:db8::2'
        })
      }
      if (String(url).includes('api.2n6.me')) {
        return jsonResponse({
          url: 'https://relay.example.com',
          active: true
        })
      }
      if (String(url).includes('/v2/about/executions/list')) {
        return jsonResponse({
          'instance-1': {
            running: true,
            networking: {
              host_ipv4: '203.0.113.9',
              ipv6_ip: '2001:db8::2',
              mapped_ports: {
                '22': { host: 32022, tcp: true, udp: false },
                '443': { host: 32443, tcp: true, udp: false }
              }
            }
          }
        })
      }
      throw new Error(`Unexpected URL ${String(url)}`)
    }
  })

  assert.equal(result.hostIpv4, '203.0.113.9')
  assert.equal(result.proxyUrl, 'https://relay.example.com')
  assert.equal(result.sshCommand, 'ssh root@203.0.113.9 -p 32022')
  assert.equal(result.diagnostics?.state, 'ready')
  assert.equal(result.selectedCrn?.hash, 'crn-1')
})

test('waitForVmRuntime polls until runtime networking is ready', async () => {
  let attempts = 0
  const result = await waitForVmRuntime({
    itemHash: 'instance-1',
    crnHash: 'crn-1',
    crns: [{ hash: 'crn-1', address: 'https://crn.example.com' }],
    attempts: 3,
    delayMs: 1,
    sleep: async () => undefined,
    fetch: async (url) => {
      if (String(url).includes('scheduler.api.aleph.cloud')) {
        return jsonResponse({
          node: {
            node_id: 'crn-1',
            url: 'https://crn.example.com'
          }
        })
      }
      if (String(url).includes('api.2n6.me')) {
        return jsonResponse({}, 404)
      }
      if (String(url).includes('/v2/about/executions/list')) {
        attempts += 1
        return jsonResponse({
          'instance-1':
            attempts >= 2
              ? {
                  networking: {
                    host_ipv4: '203.0.113.10',
                    mapped_ports: {
                      '22': { host: 32022, tcp: true, udp: false }
                    }
                  }
                }
              : {
                  networking: {
                    mapped_ports: {}
                  }
                }
        })
      }
      throw new Error(`Unexpected URL ${String(url)}`)
    }
  })

  assert.equal(result.hostIpv4, '203.0.113.10')
  assert.equal(result.diagnostics?.state, 'ready')
})

test('waitForVmRuntime returns early when proxy-backed runtime exposes only non-public guest IPv6', async () => {
  let attempts = 0
  const result = await waitForVmRuntime({
    itemHash: 'instance-1',
    crnHash: 'crn-1',
    crns: [{ hash: 'crn-1', address: 'https://crn.example.com' }],
    requirePublicGuestIpv6ForProxy: true,
    attempts: 2,
    delayMs: 1,
    sleep: async () => undefined,
    fetch: async (url) => {
      if (String(url).includes('scheduler.api.aleph.cloud')) {
        return jsonResponse({
          node: {
            node_id: 'crn-1',
            url: 'https://crn.example.com'
          }
        })
      }
      if (String(url).includes('api.2n6.me')) {
        return jsonResponse({
          url: 'https://relay.example.com',
          active: true
        })
      }
      if (String(url).includes('/v2/about/executions/list')) {
        attempts += 1
        return jsonResponse({
          'instance-1': {
            networking: {
              host_ipv4: '203.0.113.10',
              ipv6_ip: 'fc00:1:2:3::10',
              mapped_ports: {
                '22': { host: 32022, tcp: true, udp: false }
              }
            }
          }
        })
      }
      throw new Error(`Unexpected URL ${String(url)}`)
    }
  })

  assert.equal(attempts, 1)
  assert.equal(result.hostIpv4, '203.0.113.10')
  assert.equal(result.diagnostics?.state, 'execution-invalid-public-ipv6')
  assert.equal(result.diagnostics?.timedOut, undefined)
})

test('waitForVmRuntime does not reject based only on scheduler vm_ipv6 when guest IPv6 is absent', async () => {
  let attempts = 0
  const result = await waitForVmRuntime({
    itemHash: 'instance-1',
    crnHash: 'crn-1',
    crns: [{ hash: 'crn-1', address: 'https://crn.example.com' }],
    requirePublicGuestIpv6ForProxy: true,
    attempts: 2,
    delayMs: 1,
    sleep: async () => undefined,
    fetch: async (url) => {
      if (String(url).includes('scheduler.api.aleph.cloud')) {
        return jsonResponse({
          node: {
            node_id: 'crn-1',
            url: 'https://crn.example.com'
          },
          vm_ipv6: 'fc00:1:2:3::10'
        })
      }
      if (String(url).includes('api.2n6.me')) {
        return jsonResponse({
          url: 'https://relay.example.com',
          active: true
        })
      }
      if (String(url).includes('/v2/about/executions/list')) {
        attempts += 1
        return jsonResponse({
          'instance-1': {
            networking: {
              host_ipv4: '203.0.113.10',
              mapped_ports: {
                '22': { host: 32022, tcp: true, udp: false }
              }
            }
          }
        })
      }
      throw new Error(`Unexpected URL ${String(url)}`)
    }
  })

  assert.equal(attempts, 1)
  assert.equal(result.hostIpv4, '203.0.113.10')
  assert.equal(result.ipv6, 'fc00:1:2:3::10')
  assert.equal(result.diagnostics?.state, 'ready')
  assert.equal(result.diagnostics?.timedOut, undefined)
})

// A pinned deployment as the deploy loop polls it: no scheduler allocation, no
// proxy, and the node's executions list answering with the given records in
// turn (the last one repeats).
function pinnedRuntimeFetch(records: unknown[]) {
  const polls = { executions: 0 }
  const fetch = async (url: string | URL) => {
    if (String(url).includes('scheduler.api.aleph.cloud')) return jsonResponse({}, 404)
    if (String(url).includes('api.2n6.me')) return jsonResponse({}, 404)
    if (String(url).includes('/v2/about/executions/list')) {
      const record = records[Math.min(polls.executions, records.length - 1)]
      polls.executions += 1
      return jsonResponse({ 'instance-1': record })
    }
    throw new Error(`Unexpected URL ${String(url)}`)
  }
  return { fetch, polls }
}

test('describeRuntimeAvailability gives a refused allocation a state of its own, with the node\'s code and sentence', () => {
  const execution = normalizeExecution(EXECUTION_REFUSED_FOR_CAPACITY, 'https://crn.example.com')
  const result = describeRuntimeAvailability({
    allocation: { source: 'manual', crnHash: 'crn-1', crnUrl: 'https://crn.example.com' },
    execution,
    hostIpv4: null,
    mappedPorts: {}
  })

  assert.equal(result.state, 'allocation-failed')
  assert.deepEqual(result.allocationFailure, {
    code: 'insufficient_capacity',
    message: 'This node has no room for this VM',
    attempts: 3,
    nextRetryAt: '2026-12-18T09:41:30+00:00',
    final: true
  })
  assert.equal(
    result.reason,
    'The CRN refused this VM after 3 attempts: insufficient_capacity (This node has no room for this VM). Another node has to take it.'
  )
  assert.equal(result.executionSeen, true)
})

test('describeAllocationFailure tells a refusal from a start the node is still retrying', () => {
  const failure = (record: unknown) =>
    describeAllocationFailure(normalizeExecution(record as never, 'https://crn.example.com'))

  assert.equal(failure(EXECUTION_REFUSED_FOR_CAPACITY)?.final, true)
  assert.equal(
    failure(executionWithAllocation({ state: 'failed', attempts: 1, error: { code: 'unsupported', message: 'This node cannot run this VM' } }))?.final,
    true
  )
  assert.equal(failure(EXECUTION_MESSAGE_UNAVAILABLE)?.final, false)
  assert.equal(failure(EXECUTION_MESSAGE_UNAVAILABLE)?.code, 'message_unavailable')

  // aleph-vm asks for an unknown code to be read as `internal`; so is none.
  assert.deepEqual(failure(executionWithAllocation({ state: 'failed', attempts: 2, error: { code: 'brand_new_code', message: 'Something new' } })), {
    code: 'brand_new_code',
    message: 'Something new',
    attempts: 2,
    nextRetryAt: null,
    final: false
  })
  assert.equal(failure(executionWithAllocation({ state: 'failed' }))?.code, 'internal')

  assert.equal(failure(EXECUTION_DOWNLOADING), null)
  assert.equal(failure(EXECUTION_RUNNING), null)
  assert.equal(describeAllocationFailure(null), null)
})

test('describeRuntimeAvailability still reads an allocation in progress as a start that has no host IPv4 yet', () => {
  const result = describeRuntimeAvailability({
    execution: normalizeExecution(EXECUTION_DOWNLOADING, 'https://crn.example.com'),
    hostIpv4: null,
    mappedPorts: {}
  })

  assert.equal(result.state, 'execution-missing-host-ipv4')
  assert.equal(result.allocationFailure, undefined)
})

test('waitForVmRuntime stops on the first poll when the node has no room', async () => {
  const { fetch, polls } = pinnedRuntimeFetch([EXECUTION_REFUSED_FOR_CAPACITY])
  const seen: string[] = []
  let slept = 0

  const result = await waitForVmRuntime({
    itemHash: 'instance-1',
    crnHash: 'crn-1',
    crns: [{ hash: 'crn-1', address: 'https://crn.example.com' }],
    attempts: 40,
    delayMs: 5000,
    sleep: async () => {
      slept += 1
    },
    onAttempt: (runtime, attempt, attempts) => {
      seen.push(`${attempt}/${attempts} ${runtime.diagnostics?.state}`)
    },
    fetch
  })

  assert.deepEqual(seen, ['1/40 allocation-failed'])
  assert.equal(polls.executions, 1)
  assert.equal(slept, 0)
  assert.equal(result.diagnostics?.allocationFailure?.code, 'insufficient_capacity')
  assert.equal(result.diagnostics?.timedOut, undefined)
  assert.equal(result.execution?.allocation?.state, 'failed')
})

test('waitForVmRuntime keeps polling a node that is still downloading, and stops once it refuses', async () => {
  const { fetch, polls } = pinnedRuntimeFetch([
    EXECUTION_DOWNLOADING,
    EXECUTION_DOWNLOADING,
    EXECUTION_REFUSED_FOR_CAPACITY
  ])
  const seen: string[] = []

  const result = await waitForVmRuntime({
    itemHash: 'instance-1',
    crnHash: 'crn-1',
    crns: [{ hash: 'crn-1', address: 'https://crn.example.com' }],
    attempts: 40,
    delayMs: 1,
    sleep: async () => undefined,
    onAttempt: (runtime) => {
      seen.push(String(runtime.diagnostics?.state))
    },
    fetch
  })

  assert.deepEqual(seen, ['execution-missing-host-ipv4', 'execution-missing-host-ipv4', 'allocation-failed'])
  assert.equal(polls.executions, 3)
  assert.equal(result.diagnostics?.state, 'allocation-failed')
})

test('waitForVmRuntime waits through a failure the node retries, and takes the VM when it starts', async () => {
  const { fetch, polls } = pinnedRuntimeFetch([
    EXECUTION_MESSAGE_UNAVAILABLE,
    EXECUTION_MESSAGE_UNAVAILABLE,
    EXECUTION_RUNNING
  ])
  const seen: string[] = []

  const result = await waitForVmRuntime({
    itemHash: 'instance-1',
    crnHash: 'crn-1',
    crns: [{ hash: 'crn-1', address: 'https://crn.example.com' }],
    attempts: 40,
    delayMs: 1,
    sleep: async () => undefined,
    onAttempt: (runtime) => {
      seen.push(`${runtime.diagnostics?.state}:${runtime.diagnostics?.allocationFailure?.code ?? '-'}`)
    },
    fetch
  })

  assert.deepEqual(seen, [
    'allocation-failed:message_unavailable',
    'allocation-failed:message_unavailable',
    'ready:-'
  ])
  assert.equal(polls.executions, 3)
  assert.equal(result.hostIpv4, '203.0.113.40')
  assert.equal(result.diagnostics?.state, 'ready')
})

test('waitForVmRuntime marks a timeout only when the last poll left the question open', async () => {
  const waitFor = async (records: unknown[], attempts: number) =>
    waitForVmRuntime({
      itemHash: 'instance-1',
      crnHash: 'crn-1',
      crns: [{ hash: 'crn-1', address: 'https://crn.example.com' }],
      attempts,
      delayMs: 1,
      sleep: async () => undefined,
      fetch: pinnedRuntimeFetch(records).fetch
    })

  const retrying = await waitFor([EXECUTION_MESSAGE_UNAVAILABLE], 3)
  assert.equal(retrying.diagnostics?.state, 'allocation-failed')
  assert.equal(retrying.diagnostics?.timedOut, true)

  // The answer arrives on the very last poll: an answer, not a timeout.
  const refusedLast = await waitFor([EXECUTION_DOWNLOADING, EXECUTION_REFUSED_FOR_CAPACITY], 2)
  assert.equal(refusedLast.diagnostics?.state, 'allocation-failed')
  assert.equal(refusedLast.diagnostics?.timedOut, undefined)

  const readyLast = await waitFor([EXECUTION_DOWNLOADING, EXECUTION_RUNNING], 2)
  assert.equal(readyLast.diagnostics?.state, 'ready')
  assert.equal(readyLast.diagnostics?.timedOut, undefined)
})
