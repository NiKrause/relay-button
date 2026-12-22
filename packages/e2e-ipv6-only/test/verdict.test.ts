import assert from 'node:assert/strict'
import test from 'node:test'

import {
  formatSummary,
  judgeCut,
  judgePairs,
  judgeRun,
  judgeWay,
  parseCandidate,
  relayWay,
  summarizeCandidates,
  type ExchangeResult,
  type PairName,
  type PairResult,
  type ReachCheck,
  type RelayDialResult,
  type RelayStep,
} from '../src/verdict.ts'

const check = (family: 'ipv4' | 'ipv6', reached: boolean, seenAddress: string | null = null): ReachCheck => ({
  label: `${family} target`,
  url: `https://${family}.example/`,
  family,
  reached,
  outcome: reached ? 'HTTP 200' : 'net::ERR_ADDRESS_UNREACHABLE',
  seenAddress,
})

const dial = (failAt?: RelayStep['name']): RelayDialResult => {
  const names: RelayStep['name'][] = ['websocket', 'handshake', 'identify', 'ping', 'reservation']
  const steps: RelayStep[] = []
  for (const name of names) {
    const ok = name !== failAt
    steps.push({ name, ok, ms: 10, detail: null, error: ok ? null : 'no result after 30000 ms' })
    if (!ok) break
  }
  return { address: '/dns6/relay.2n6.me/tcp/443/tls/ws/p2p/12D3KooWrelay', url: null, steps, observedAddress: null, circuitAddresses: [] }
}

test('the cut is proven only when IPv4 fails here and works beside it', () => {
  assert.equal(judgeCut([check('ipv4', false), check('ipv6', true, '2001:db8::2')], [check('ipv4', true)]).proven, true)

  const leaking = judgeCut([check('ipv4', true), check('ipv6', true)], [check('ipv4', true)])
  assert.equal(leaking.proven, false)
  assert.match(leaking.problems[0] ?? '', /reached ipv4 target/)

  const noIpv6 = judgeCut([check('ipv4', false), check('ipv6', false)], [check('ipv4', true)])
  assert.match(noIpv6.problems[0] ?? '', /did not reach ipv6 target/)

  // An IPv4 target that is down for everyone says nothing about the cut.
  const targetDown = judgeCut([check('ipv4', false), check('ipv6', true)], [check('ipv4', false)])
  assert.equal(targetDown.proven, false)
  assert.match(targetDown.problems[0] ?? '', /control browser did not reach/)

  assert.equal(judgeCut([check('ipv4', false), check('ipv6', true, '192.0.2.7')], [check('ipv4', true)]).proven, false)
  assert.equal(judgeCut([], []).proven, false)
})

test('an address is sorted into the way it stands for', () => {
  assert.equal(relayWay('/dns6/abc.2n6.me/tcp/443/tls/ws/p2p/12D3KooWrelay'), 'proxy name')
  assert.equal(relayWay('/dns4/abc.2n6.me/tcp/443/wss/p2p/12D3KooWrelay'), 'proxy name')
  assert.equal(
    relayWay('/ip6/2001:db8::2/tcp/9092/tls/sni/2001-db8--2.k51relay.libp2p.direct/ws/p2p/12D3KooWrelay'),
    'own address over IPv6',
  )
  assert.equal(relayWay('/ip4/192.0.2.1/tcp/24001/tls/sni/192-0-2-1.k51relay.libp2p.direct/ws/p2p/12D3KooWrelay'), 'other')
  assert.equal(relayWay('/dns6/2001-db8--2.k51relay.libp2p.direct/tcp/9092/tls/ws/p2p/12D3KooWrelay'), 'own address over IPv6')
  assert.equal(relayWay('/dns4/192-0-2-1.k51relay.libp2p.direct/tcp/24001/tls/ws/p2p/12D3KooWrelay'), 'other')
  assert.equal(relayWay('/ip4/192.0.2.1/udp/9095/webrtc-direct/certhash/uEi/p2p/12D3KooWrelay'), 'other')
})

test('a way passes only with a reservation, and a relay that is down is not blamed on IPv6', () => {
  const address = '/dns6/relay.2n6.me/tcp/443/tls/ws/p2p/12D3KooWrelay'
  assert.equal(judgeWay('proxy name', address, dial(), dial()).status, 'passed')

  const failed = judgeWay('proxy name', address, dial('reservation'), dial())
  assert.equal(failed.status, 'failed')
  assert.match(failed.reason ?? '', /^reservation:/)

  assert.equal(judgeWay('proxy name', address, dial('websocket'), dial('websocket')).status, 'relay not reachable at all')
  assert.equal(judgeWay('own address over IPv6', null, null, null).status, 'not checked')
})

test('a run needs a proven cut and at least one way that passed', () => {
  const proven = { ipv6Only: [], control: [], verdict: { proven: true, problems: [] } }
  const way = (status: 'passed' | 'failed' | 'not checked' | 'relay not reachable at all') => ({
    verdict: { way: 'proxy name' as const, address: null, status, reason: null },
    ipv6Only: null,
    control: null,
  })
  assert.equal(judgeRun({ cut: proven, relay: [way('passed'), way('not checked')], pairs: [], error: null }), true)
  assert.equal(judgeRun({ cut: proven, relay: [way('not checked'), way('not checked')], pairs: [], error: null }), false)
  assert.equal(judgeRun({ cut: proven, relay: [way('passed'), way('failed')], pairs: [], error: null }), false)
  assert.equal(judgeRun({ cut: proven, relay: [way('relay not reachable at all')], pairs: [], error: null }), false)
  assert.equal(judgeRun({ cut: { ...proven, verdict: { proven: false, problems: ['x'] } }, relay: [way('passed')], pairs: [], error: null }), false)
  assert.equal(judgeRun({ cut: null, relay: [way('passed')], pairs: [], error: null }), false)
  assert.equal(judgeRun({ cut: proven, relay: [way('passed')], pairs: [], error: 'stopped' }), false)
})

const pairOf = (pair: PairName, relayed: boolean): PairResult => {
  const ok: ExchangeResult = { ok: true, connectMs: 5, exchangeMs: 6, limited: true, error: null }
  const bad: ExchangeResult = { ok: false, connectMs: 5, exchangeMs: null, limited: null, error: 'connect: timeout' }
  return {
    pair,
    setupError: null,
    exchange: { throughRelay: relayed ? ok : bad, direct: bad, path: null },
    received: relayed ? ['note'] : [],
  }
}

test('a pair passes through the relay; a direct connection that fails is reported, not judged', () => {
  const [passed] = judgePairs([pairOf('without IPv4 dials', true)])
  assert.deepEqual([passed?.status, passed?.direct], ['passed', 'did not connect'])

  const failed = judgePairs([pairOf('without IPv4 dials', false), pairOf('control pair', true)])
  assert.deepEqual(failed.map((entry) => entry.status), ['failed', 'passed'])
  assert.equal(failed[0]?.reason, 'connect: timeout')

  const everywhere = judgePairs([pairOf('without IPv4 is dialled', false), pairOf('control pair', false)])
  assert.deepEqual(everywhere.map((entry) => entry.status), ['fails with IPv4 too', 'failed'])

  // An answer without the other side having the note, or over a connection
  // that did not go through the relay, is not a pass.
  assert.equal(judgePairs([{ ...pairOf('control pair', true), received: [] }])[0]?.status, 'failed')
  const unrelayed = pairOf('control pair', true)
  if (unrelayed.exchange) unrelayed.exchange.throughRelay.limited = false
  assert.equal(judgePairs([unrelayed])[0]?.status, 'failed')

  const cut = { ipv6Only: [], control: [], verdict: { proven: true, problems: [] } }
  const relay = [{ verdict: { way: 'proxy name' as const, address: 'x', status: 'passed' as const, reason: null }, ipv6Only: null, control: null }]
  const pairs = (verdicts: ReturnType<typeof judgePairs>) => [{ way: 'proxy name' as const, address: 'x', results: [], verdicts }]
  assert.equal(judgeRun({ cut, relay, pairs: pairs(failed), error: null }), false)
  assert.equal(judgeRun({ cut, relay, pairs: pairs(judgePairs([pairOf('control pair', true)])), error: null }), true)
})

test('candidates are counted by address family and type', () => {
  assert.deepEqual(parseCandidate('candidate:1 1 udp 2122260223 192.0.2.4 51234 typ host generation 0'), {
    address: '192.0.2.4',
    type: 'host',
    family: 'ipv4',
  })
  assert.equal(parseCandidate('candidate:2 1 udp 1686052607 2001:db8::9 51234 typ srflx raddr :: rport 0').family, 'ipv6')
  assert.equal(parseCandidate('candidate:3 1 udp 2113937151 5f0c1a2b-aaaa.local 51234 typ host').family, 'mdns')

  const summary = summarizeCandidates([
    'candidate:1 1 udp 2122260223 192.0.2.4 51234 typ host',
    'candidate:2 1 udp 1686052607 2001:db8::9 51234 typ srflx raddr :: rport 0',
    'candidate:3 1 udp 2113937151 5f0c1a2b-aaaa.local 51234 typ host',
  ])
  assert.deepEqual(summary.byFamily, { ipv4: 1, ipv6: 1, mdns: 1, unknown: 0 })
  assert.deepEqual(summary.byType, { host: 2, srflx: 1 })
  assert.equal(summary.ipv4Candidates.length, 1)
})

test('the summary names what was not checked instead of leaving it out', () => {
  const text = formatSummary({
    startedAt: '2026-12-22T10:00:00.000Z',
    finishedAt: '2026-12-22T10:01:00.000Z',
    browsers: { ipv6Only: '140.0.1.2', control: '140.0.1.2' },
    namespace: null,
    cut: {
      ipv6Only: [check('ipv4', false), check('ipv6', true, '2001:db8::2')],
      control: [check('ipv4', true), check('ipv6', true)],
      verdict: { proven: true, problems: [] },
    },
    appHosts: null,
    ice: null,
    relay: [
      { verdict: judgeWay('proxy name', '/dns6/relay.2n6.me/tcp/443/tls/ws/p2p/12D3KooWrelay', dial(), dial()), ipv6Only: dial(), control: dial() },
      { verdict: judgeWay('own address over IPv6', null, null, null), ipv6Only: null, control: null },
    ],
    pairs: [{ way: 'proxy name', address: 'x', results: [pairOf('without IPv4 dials', true)], verdicts: judgePairs([pairOf('without IPv4 dials', true)]) }],
    passed: true,
    error: null,
  })
  assert.match(text, /\*\*Passed\.\*\*/)
  assert.match(text, /proxy name \| passed/)
  assert.match(text, /own address over IPv6 \| not checked/)
  assert.match(text, /seen as 2001:db8::2/)
  assert.match(text, /without IPv4 dials \| passed, 5 \+ 6 ms \| did not connect: connect: timeout/)
  assert.match(text, /Chromium 140\.0\.1\.2 without IPv4/)
})
