// The live run. Needs two browser servers on one Aleph VM: the usual one, and
// one in a network namespace without IPv4 (the runner action's
// `ipv6_only_browser`). Everything that has to travel over IPv6 happens inside
// those browsers; this process only steers them.

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import process from 'node:process'

import type { Browser } from '@playwright/test'

import {
  buildProbeBundle,
  checkReach,
  connectBrowser,
  dialRelay,
  exchangeBetween,
  gatherIceCandidates,
  openProbePage,
  type ReachTarget,
} from './session.ts'
import {
  formatSummary,
  judgeCut,
  judgePairs,
  judgeRun,
  judgeWay,
  relayWay,
  summarizeCandidates,
  type PairName,
  type PairResult,
  type RelayWay,
  type RunEvidence,
} from './verdict.ts'

// Each target answers over one family only, whatever the caller can do, and
// with a page: a navigation that is answered without a body counts as aborted.
const CUT_TARGETS: ReachTarget[] = [
  { label: 'IPv4 address written out', url: 'https://1.1.1.1/cdn-cgi/trace', family: 'ipv4' },
  { label: 'name with an IPv4 record only', url: 'https://ipv4.icanhazip.com/', family: 'ipv4' },
  { label: 'IPv6 address written out', url: 'https://[2606:4700:4700::1111]/cdn-cgi/trace', family: 'ipv6' },
  { label: 'name with an IPv6 record only', url: 'https://ipv6.icanhazip.com/', family: 'ipv6' },
]

// What the apps fetch before they ever dial a relay. Recorded so a failure
// further up can be told apart from one in libp2p; the family is what the
// name resolved to when this was written and is not relied on.
const APP_HOSTS: ReachTarget[] = [
  { label: 'Aleph API, asked first', url: 'https://api2.aleph.im/api/v0/version', family: 'ipv4' },
  { label: 'Aleph API, asked second', url: 'https://api.aleph.im/api/v0/version', family: 'ipv6' },
]

const STUN_URL = 'stun:stun.l.google.com:19302'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function addressesFromEnv(): Array<{ way: RelayWay; address: string | null }> {
  const given = (process.env.RELAY_MULTIADDRS ?? '')
    .split(/[\s,]+/u)
    .map((entry) => entry.trim())
    .filter(Boolean)
  for (const address of given) {
    if (!/\/p2p\/[^/]+$/u.test(address)) throw new Error(`A relay address has to end in /p2p/<peer id>: ${address}`)
    if (relayWay(address) === 'other') {
      throw new Error(`Neither a proxy name nor a relay's own IPv6 address: ${address}`)
    }
  }
  const ways: RelayWay[] = ['proxy name', 'own address over IPv6']
  const targets: Array<{ way: RelayWay; address: string | null }> = []
  for (const way of ways) {
    const matching = given.filter((address) => relayWay(address) === way)
    if (matching.length === 0) targets.push({ way, address: null })
    for (const address of matching) targets.push({ way, address })
  }
  return targets
}

async function main(): Promise<RunEvidence> {
  const evidence: RunEvidence = {
    startedAt: new Date().toISOString(),
    finishedAt: null,
    browsers: null,
    namespace: null,
    cut: null,
    appHosts: null,
    ice: null,
    relay: [],
    pairs: [],
    passed: false,
    error: null,
  }
  const browsers: Browser[] = []
  try {
    const secret = required('RUNNER_SECRET')
    const targets = addressesFromEnv()
    if (process.env.NAMESPACE_EVIDENCE_PATH) {
      evidence.namespace = JSON.parse(await readFile(process.env.NAMESPACE_EVIDENCE_PATH, 'utf8'))
    }
    const bundle = await buildProbeBundle()

    const control = await connectBrowser(required('WS_ENDPOINT'), secret)
    browsers.push(control)
    const ipv6Only = await connectBrowser(required('IPV6_ONLY_WS_ENDPOINT'), secret)
    browsers.push(ipv6Only)
    evidence.browsers = { ipv6Only: ipv6Only.version(), control: control.version() }

    // 1. The cut. Nothing after this means anything unless it holds.
    const cutContexts = [await ipv6Only.newContext(), await control.newContext()] as const
    const reach = async (list: ReachTarget[]) => {
      const results = { ipv6Only: [] as Awaited<ReturnType<typeof checkReach>>[], control: [] as Awaited<ReturnType<typeof checkReach>>[] }
      for (const target of list) {
        results.ipv6Only.push(await checkReach(cutContexts[0], target))
        results.control.push(await checkReach(cutContexts[1], target))
      }
      return results
    }
    const cut = await reach(CUT_TARGETS)
    evidence.cut = { ...cut, verdict: judgeCut(cut.ipv6Only, cut.control) }
    if (!evidence.cut.verdict.proven) {
      throw new Error('The cut is not proven; the relay was not dialled.')
    }
    evidence.appHosts = await reach(APP_HOSTS)
    await Promise.all(cutContexts.map((context) => context.close()))

    // 2. WebRTC candidates: written down, not judged.
    const icePages = [
      await openProbePage(await ipv6Only.newContext(), bundle),
      await openProbePage(await control.newContext(), bundle),
    ] as const
    const [iceIpv6Only, iceControl] = [
      await gatherIceCandidates(icePages[0], STUN_URL),
      await gatherIceCandidates(icePages[1], STUN_URL),
    ]
    evidence.ice = {
      ipv6Only: { ...iceIpv6Only, summary: summarizeCandidates(iceIpv6Only.candidates) },
      control: { ...iceControl, summary: summarizeCandidates(iceControl.candidates) },
    }

    // 3. Each way into the relay on its own, in a context that has dialled
    //    nothing else.
    for (const { way, address } of targets) {
      if (!address) {
        evidence.relay.push({ verdict: judgeWay(way, null, null, null), ipv6Only: null, control: null })
        continue
      }
      const fromIpv6Only = await dialRelay(await openProbePage(await ipv6Only.newContext(), bundle), address)
      const fromControl = await dialRelay(await openProbePage(await control.newContext(), bundle), address)
      evidence.relay.push({
        verdict: judgeWay(way, address, fromIpv6Only, fromControl),
        ipv6Only: fromIpv6Only,
        control: fromControl,
      })
    }

    // 4. Two browsers through the relay, over every way in that worked. The
    //    control pair says whether a failure has anything to do with IPv4.
    const pairs: Array<[PairName, Browser, Browser]> = [
      ['without IPv4 dials', ipv6Only, control],
      ['without IPv4 is dialled', control, ipv6Only],
      ['control pair', control, control],
    ]
    for (const { verdict } of evidence.relay) {
      if (verdict.status !== 'passed' || !verdict.address) continue
      const results: PairResult[] = []
      for (const [name, from, to] of pairs) {
        const contexts = [await from.newContext(), await to.newContext()] as const
        const pages = [await openProbePage(contexts[0], bundle), await openProbePage(contexts[1], bundle)] as const
        results.push(await exchangeBetween(name, pages[0], pages[1], verdict.address))
        await Promise.all(contexts.map((context) => context.close()))
      }
      evidence.pairs.push({ way: verdict.way, address: verdict.address, results, verdicts: judgePairs(results) })
    }
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error)
  } finally {
    await Promise.all(browsers.map((browser) => browser.close().catch(() => {})))
  }
  evidence.finishedAt = new Date().toISOString()
  evidence.passed = judgeRun(evidence)
  return evidence
}

const evidence = await main()
const outputPath = process.env.OUTPUT_PATH?.trim() || 'test-results/ipv6-only/evidence.json'
await mkdir(dirname(outputPath), { recursive: true })
await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`)
const summary = formatSummary(evidence)
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary)
process.stdout.write(summary)
if (!evidence.passed) process.exitCode = 1
