// What the run measured, and what that amounts to. No browser and no network
// in here, so it can be tested on its own.

export interface RelayStep {
  name: 'websocket' | 'handshake' | 'identify' | 'ping' | 'reservation'
  ok: boolean
  ms: number
  detail: string | null
  error: string | null
}

export interface RelayDialResult {
  address: string
  url: string | null
  steps: RelayStep[]
  /** The address the relay saw this browser come from, as identify reports it. */
  observedAddress: string | null
  circuitAddresses: string[]
}

export interface IceResult {
  stunUrl: string
  complete: boolean
  candidates: string[]
  error: string | null
}

export interface ReachCheck {
  /** What the target stands for, e.g. "IPv4 address written out". */
  label: string
  url: string
  family: 'ipv4' | 'ipv6'
  reached: boolean
  /** HTTP status when reached, the browser's network error when not. */
  outcome: string
  /** The caller's address as the target reports it, when it reports one. */
  seenAddress: string | null
}

export interface CutVerdict {
  proven: boolean
  problems: string[]
}

export const RELAY_STEP_NAMES: RelayStep['name'][] = ['websocket', 'handshake', 'identify', 'ping', 'reservation']

/**
 * The cut is proven when the browser without IPv4 reaches every IPv6 target
 * and no IPv4 target, while the browser beside it reaches the IPv4 targets.
 * Without that second half a failure could be the target being down.
 */
export function judgeCut(ipv6Only: readonly ReachCheck[], control: readonly ReachCheck[]): CutVerdict {
  const problems: string[] = []
  if (ipv6Only.length === 0) problems.push('nothing was checked from the browser without IPv4')
  for (const check of ipv6Only) {
    if (check.family === 'ipv4' && check.reached) {
      problems.push(`the browser without IPv4 reached ${check.label} (${check.url}): ${check.outcome}`)
    }
    if (check.family === 'ipv6' && !check.reached) {
      problems.push(`the browser without IPv4 did not reach ${check.label} (${check.url}): ${check.outcome}`)
    }
    if (check.family === 'ipv6' && check.seenAddress && !check.seenAddress.includes(':')) {
      problems.push(`${check.label} saw the browser without IPv4 come from ${check.seenAddress}`)
    }
  }
  for (const check of control) {
    if (check.family === 'ipv4' && !check.reached) {
      problems.push(
        `the control browser did not reach ${check.label} (${check.url}) either, so its failure elsewhere proves nothing: ${check.outcome}`,
      )
    }
  }
  return { proven: problems.length === 0, problems }
}

export type CandidateFamily = 'ipv4' | 'ipv6' | 'mdns' | 'unknown'

export interface CandidateSummary {
  total: number
  byFamily: Record<CandidateFamily, number>
  byType: Record<string, number>
  ipv4Candidates: string[]
}

/** `candidate:… 1 udp 2122260223 192.0.2.1 54321 typ host …` → address and type. */
export function parseCandidate(candidate: string): { address: string; type: string; family: CandidateFamily } {
  const fields = candidate.trim().split(/\s+/u)
  const address = fields[4] ?? ''
  const typeIndex = fields.indexOf('typ')
  const type = typeIndex >= 0 ? (fields[typeIndex + 1] ?? 'unknown') : 'unknown'
  let family: CandidateFamily = 'unknown'
  if (address.endsWith('.local')) family = 'mdns'
  else if (address.includes(':')) family = 'ipv6'
  else if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(address)) family = 'ipv4'
  return { address, type, family }
}

export function summarizeCandidates(candidates: readonly string[]): CandidateSummary {
  const summary: CandidateSummary = {
    total: candidates.length,
    byFamily: { ipv4: 0, ipv6: 0, mdns: 0, unknown: 0 },
    byType: {},
    ipv4Candidates: [],
  }
  for (const candidate of candidates) {
    const parsed = parseCandidate(candidate)
    summary.byFamily[parsed.family] += 1
    summary.byType[parsed.type] = (summary.byType[parsed.type] ?? 0) + 1
    if (parsed.family === 'ipv4') summary.ipv4Candidates.push(candidate)
  }
  return summary
}

export type RelayWay = 'proxy name' | 'own address over IPv6' | 'other'

/** Which of the relay's ways in an address is. */
export function relayWay(address: string): RelayWay {
  if (/^\/ip6\/[^/]+\/tcp\/\d+\/tls\/sni\/[^/]+\.libp2p\.direct\/ws(?:\/|$)/u.test(address)) {
    return 'own address over IPv6'
  }
  // The same socket under its certificate's name. The name says which address
  // it stands for: four numbers joined by dashes are an IPv4 one.
  const direct = /^\/dns([46])?\/([^/.]+)\.[^/]+\.libp2p\.direct\/tcp\/\d+\/(?:tls\/ws|wss)(?:\/|$)/u.exec(address)
  if (direct) return direct[1] !== '4' && !/^\d+(?:-\d+){3}$/u.test(direct[2] ?? '') ? 'own address over IPv6' : 'other'
  if (/^\/dns[46]?\/[^/]+\/tcp\/\d+\/(?:tls\/ws|wss)(?:\/|$)/u.test(address)) return 'proxy name'
  return 'other'
}

export type WayStatus = 'passed' | 'failed' | 'relay not reachable at all' | 'not checked'

export interface WayVerdict {
  way: RelayWay
  address: string | null
  status: WayStatus
  reason: string | null
}

export function firstFailure(result: RelayDialResult): RelayStep | null {
  return result.steps.find((step) => !step.ok) ?? null
}

export function dialPassed(result: RelayDialResult): boolean {
  return RELAY_STEP_NAMES.every((name) => result.steps.some((step) => step.name === name && step.ok))
}

/**
 * One way in passes when the browser without IPv4 got all the way to a
 * reservation. When the control browser fails on the same address too, the
 * relay is the problem and the run says so instead of blaming IPv6.
 */
export function judgeWay(
  way: RelayWay,
  address: string | null,
  ipv6Only: RelayDialResult | null,
  control: RelayDialResult | null,
): WayVerdict {
  if (!address || !ipv6Only) {
    return { way, address, status: 'not checked', reason: 'no address of this kind was given to the run' }
  }
  if (dialPassed(ipv6Only)) return { way, address, status: 'passed', reason: null }
  const failed = firstFailure(ipv6Only)
  const reason = failed ? `${failed.name}: ${failed.error ?? 'failed'}` : 'the dial stopped before its last step'
  if (control && !dialPassed(control)) {
    const controlFailed = firstFailure(control)
    return {
      way,
      address,
      status: 'relay not reachable at all',
      reason: `${reason}; the control browser failed too (${controlFailed?.name ?? 'unknown step'})`,
    }
  }
  return { way, address, status: 'failed', reason }
}

export interface ExchangeResult {
  ok: boolean
  connectMs: number
  exchangeMs: number | null
  /** Whether libp2p treats the connection as a relayed, limited one. */
  limited: boolean | null
  error: string | null
}

export interface DirectPath {
  local: { address: string | null; type: string } | null
  remote: { address: string | null; type: string } | null
  localCandidates: string[]
  remoteCandidates: string[]
}

export interface PairExchange {
  throughRelay: ExchangeResult
  direct: ExchangeResult
  path: DirectPath | null
}

export type PairName = 'without IPv4 dials' | 'without IPv4 is dialled' | 'control pair'

export interface PairResult {
  pair: PairName
  /** Why the browsers never got to dial each other, when they did not. */
  setupError: string | null
  exchange: PairExchange | null
  /** The notes the dialled browser says it got. */
  received: string[]
}

export type PairStatus = 'passed' | 'failed' | 'fails with IPv4 too'

export interface PairVerdict {
  pair: PairName
  status: PairStatus
  reason: string | null
  /** Measured, not judged: both browsers run on one VM. */
  direct: 'connected' | 'did not connect' | 'not reached'
}

export function pairPassed(result: PairResult): boolean {
  return result.exchange?.throughRelay.ok === true && result.exchange.throughRelay.limited === true && result.received.length > 0
}

/**
 * Two browsers pass when a note and its answer went through the relay. When
 * two browsers with IPv4 cannot do that either, the result says so.
 */
export function judgePairs(results: readonly PairResult[]): PairVerdict[] {
  const control = results.find((entry) => entry.pair === 'control pair')
  return results.map((entry) => {
    const direct = !entry.exchange ? 'not reached' : entry.exchange.direct.ok ? 'connected' : 'did not connect'
    if (pairPassed(entry)) return { pair: entry.pair, status: 'passed', reason: null, direct }
    const reason =
      entry.setupError ??
      entry.exchange?.throughRelay.error ??
      (entry.received.length === 0 ? 'the dialled browser got no note' : 'the connection did not go through the relay')
    const everywhere = entry !== control && control !== undefined && !pairPassed(control)
    return { pair: entry.pair, status: everywhere ? 'fails with IPv4 too' : 'failed', reason, direct }
  })
}

export interface PairsEvidence {
  way: RelayWay
  address: string
  results: PairResult[]
  verdicts: PairVerdict[]
}

export interface RunEvidence {
  startedAt: string
  finishedAt: string | null
  /** The browser build on each side, as the browser itself reports it. */
  browsers: { ipv6Only: string; control: string } | null
  namespace: unknown
  cut: {
    ipv6Only: ReachCheck[]
    control: ReachCheck[]
    verdict: CutVerdict
  } | null
  /** Hosts the apps talk to; recorded, not judged. */
  appHosts: { ipv6Only: ReachCheck[]; control: ReachCheck[] } | null
  ice: {
    ipv6Only: IceResult & { summary: CandidateSummary }
    control: IceResult & { summary: CandidateSummary }
  } | null
  relay: Array<{
    verdict: WayVerdict
    ipv6Only: RelayDialResult | null
    control: RelayDialResult | null
  }>
  /** Two browsers through the relay, for every way in that passed. */
  pairs: PairsEvidence[]
  passed: boolean
  error: string | null
}

/**
 * The run passes when the cut is proven and neither a way in nor a pair of
 * browsers failed. A way that was
 * not checked does not fail the run, but at least one has to have passed:
 * a run that checked nothing is not a green one.
 */
export function judgeRun(evidence: Pick<RunEvidence, 'cut' | 'relay' | 'pairs' | 'error'>): boolean {
  if (evidence.error || !evidence.cut?.verdict.proven) return false
  const statuses = evidence.relay.map((entry) => entry.verdict.status)
  if (statuses.some((status) => status === 'failed' || status === 'relay not reachable at all')) return false
  if (evidence.pairs.some((entry) => entry.verdicts.some((verdict) => verdict.status !== 'passed'))) return false
  return statuses.includes('passed')
}

function cell(text: string): string {
  return text.replace(/\|/gu, '\\|').replace(/\s+/gu, ' ')
}

export function formatSummary(evidence: RunEvidence): string {
  const lines: string[] = ['## A browser without IPv4 and the relay', '']
  lines.push(evidence.passed ? '**Passed.**' : '**Not passed.**')
  if (evidence.error) lines.push('', `The run stopped early: ${evidence.error}`)
  if (evidence.browsers) {
    lines.push('', `Chromium ${evidence.browsers.ipv6Only} without IPv4, Chromium ${evidence.browsers.control} as control.`)
  }

  if (evidence.cut) {
    lines.push('', '### Proof of the cut', '')
    lines.push('| Target | Browser without IPv4 | Control browser |', '|---|---|---|')
    for (const check of evidence.cut.ipv6Only) {
      const other = evidence.cut.control.find((entry) => entry.url === check.url)
      const show = (entry: ReachCheck | undefined) =>
        entry
          ? `${entry.reached ? 'reached' : 'not reached'} (${entry.outcome}${entry.seenAddress ? `, seen as ${entry.seenAddress}` : ''})`
          : 'not asked'
      lines.push(`| ${cell(`${check.label}: ${check.url}`)} | ${cell(show(check))} | ${cell(show(other))} |`)
    }
    for (const problem of evidence.cut.verdict.problems) lines.push('', `- ${problem}`)
  }

  if (evidence.relay.length > 0) {
    lines.push('', '### Ways into the relay', '')
    lines.push('| Way | Result | Steps from the browser without IPv4 | Seen by the relay as |', '|---|---|---|---|')
    for (const entry of evidence.relay) {
      const steps = entry.ipv6Only
        ? entry.ipv6Only.steps.map((step) => `${step.name} ${step.ok ? `${step.ms} ms` : 'failed'}`).join(', ')
        : ''
      const result = entry.verdict.reason ? `${entry.verdict.status}: ${entry.verdict.reason}` : entry.verdict.status
      lines.push(
        `| ${cell(entry.verdict.way)} | ${cell(result)} | ${cell(steps)} | ${cell(entry.ipv6Only?.observedAddress ?? '')} |`,
      )
    }
  }

  if (evidence.pairs.length > 0) {
    lines.push('', '### Two browsers through the relay', '')
    lines.push('| Way | Pair | Note and answer through the relay | Direct WebRTC (measured, not judged) | Addresses used |', '|---|---|---|---|---|')
    for (const entry of evidence.pairs) {
      for (const verdict of entry.verdicts) {
        const exchange = entry.results.find((result) => result.pair === verdict.pair)?.exchange
        const time = (result: ExchangeResult) => `${result.connectMs} + ${result.exchangeMs ?? '?'} ms`
        const relayed = verdict.status === 'passed' && exchange ? `passed, ${time(exchange.throughRelay)}` : `${verdict.status}: ${verdict.reason ?? ''}`
        const direct = exchange ? `${verdict.direct}${exchange.direct.ok ? `, ${time(exchange.direct)}` : `: ${exchange.direct.error ?? ''}`}` : verdict.direct
        const end = (side: DirectPath['local']) => (side ? `${side.address ?? 'hidden'} (${side.type})` : '?')
        const path = exchange?.path?.local ? `${end(exchange.path.local)} to ${end(exchange.path.remote)}` : ''
        lines.push(`| ${[entry.way, verdict.pair, relayed, direct, path].map(cell).join(' | ')} |`)
      }
    }
  }

  if (evidence.ice) {
    lines.push('', '### WebRTC candidates (measured, not judged)', '')
    lines.push('| Browser | IPv4 | IPv6 | Hidden behind a local name | By type |', '|---|---|---|---|---|')
    for (const [name, entry] of [
      ['without IPv4', evidence.ice.ipv6Only],
      ['control', evidence.ice.control],
    ] as const) {
      const types = Object.entries(entry.summary.byType)
        .map(([type, count]) => `${type} ${count}`)
        .join(', ')
      lines.push(
        `| ${name} | ${entry.summary.byFamily.ipv4} | ${entry.summary.byFamily.ipv6} | ${entry.summary.byFamily.mdns} | ${cell(types)} |`,
      )
    }
  }

  if (evidence.appHosts) {
    lines.push('', '### Hosts the apps talk to (measured, not judged)', '')
    lines.push('| Host | Browser without IPv4 | Control browser |', '|---|---|---|')
    for (const check of evidence.appHosts.ipv6Only) {
      const other = evidence.appHosts.control.find((entry) => entry.url === check.url)
      lines.push(
        `| ${cell(check.url)} | ${cell(check.reached ? 'reached' : `not reached (${check.outcome})`)} | ${cell(other ? (other.reached ? 'reached' : `not reached (${other.outcome})`) : 'not asked')} |`,
      )
    }
  }
  return `${lines.join('\n')}\n`
}
