import { createHash } from 'node:crypto'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { fetchAlephBootstrapPosts, type RelayBootstrapContent, type RelayBootstrapPostRecord } from '@le-space/aleph-bootstrap'
import { eraseInstanceOnCrn, forgetAlephMessages } from '@le-space/core'
import { type Browser, test as playwrightTest, type BrowserContext, type Locator, type Page } from '@playwright/test'

import { delay, resolveAlephApiHosts, waitForAlephInstanceDeletion } from './aleph-instance.ts'

export {
  DEFAULT_ALEPH_SCHEDULER_URL,
  SUPPORTED_ALEPH_API_HOSTS,
  resolveAlephApiHosts,
  waitForAlephInstanceDeletion,
} from './aleph-instance.ts'

export const PLAYWRIGHT_RUNNER_VERSION = '1.61.1'

export interface RelayWalletAccount {
  address: string
  signMessage(args: { message: string | { raw: `0x${string}` } }): Promise<string>
}

export interface RelayEvidenceStep {
  label: string
  status: 'pending' | 'passed' | 'failed' | 'skipped'
  detail?: string
}

export interface RelayEvidence {
  instanceName: string
  ownerAddress: string
  startedAt: string
  finishedAt?: string
  instanceHash?: string
  steps: Record<string, RelayEvidenceStep>
  error?: string
  [key: string]: unknown
}

export interface AlephChromiumConnector {
  connect(wsEndpoint: string, options?: { headers?: Record<string, string>; timeout?: number }): Promise<Browser>
}

export interface AlephRemoteBrowserOptions {
  chromium: AlephChromiumConnector
  wsEndpoint: string
  versionUrl: string
  secret: string
  expectedVersion?: string
  timeoutMs?: number
  fetch?: typeof fetch
}

export interface AlephCreditBalanceSnapshot {
  capturedAt: string
  apiHost: string
  creditBalance: number
  lockedAmount: number
}

export interface AlephPricingSnapshot {
  capturedAt: string
  apiHost: string
  unitCredit: number
  computeUnits: number
  vcpus: number
  memoryMiB: number
  diskMiB: number
}

export interface AlephCostEvidence {
  paymentType: 'credit'
  startedAt: string
  finishedAt: string
  runtimeSeconds: number
  pricing: AlephPricingSnapshot
  before: AlephCreditBalanceSnapshot
  after: AlephCreditBalanceSnapshot
  requiredCredits: number
  netAccountCreditDelta: number
  creditsConsumed: number
  creditsReturned: number
  accountingNote: string
}

export interface AlephRunnerInstanceCandidate {
  itemHash: string
  ownerAddress: string
  instanceName: string
  createdAt: string
  status: string
}

export interface AlephRunnerJanitorSelection {
  expired: AlephRunnerInstanceCandidate[]
  retained: Array<AlephRunnerInstanceCandidate & { reason: string }>
  /**
   * Instances the janitor may not touch — their name matches none of the
   * configured prefixes — that are nevertheless past the TTL and still
   * allocated. These are the invisible credit leaks: two `simple-todo-e2e-*`
   * VMs burned ~811k credits over 38 h while seven consecutive janitor runs
   * reported success, because "name I do not recognise" was indistinguishable
   * from "nothing to do" (NiKrause/simple-todo#88).
   */
  unswept: Array<AlephRunnerInstanceCandidate & { ageMs: number }>
}

/** Why a long-lived instance named by a keep prefix stays untouched. */
export const ALEPH_RUNNER_KEPT_REASON = 'kept long-lived instance'

export interface RelayAddressPolicy {
  allowWebTransport?: boolean
  allowWebRtcDirect?: boolean
  allowSecureWebSocket?: boolean
  requireCertificateHash?: boolean
}

export interface WaitForPubsubSubscriberOptions {
  topic: string
  peerId: string
  timeoutMs?: number
  pollIntervalMs?: number
  stableForMs?: number
}

export interface RelayButtonDriverOptions {
  launcherName?: string | RegExp
  /** Accessible label of the instance-name field (@le-space/ui's Svelte form labels it, no placeholder). */
  instanceNameLabel?: string
  instanceNamePlaceholder?: string
  /** Accessible label of the SSH-key field (@le-space/ui's Svelte form labels it, no placeholder). */
  sshPublicKeyLabel?: string
  sshPublicKeyPlaceholder?: string
  connectWalletName?: string
  deployButtonName?: string
  deleteButtonName?: string
  refreshButtonName?: string
  advancedToggleName?: string
  /**
   * The distance in CSS pixels the widget treats as a drag rather than a tap.
   * Kept as an option because it is the widget's number, not the test's:
   * `dragThreshold` in `fab-position.ts`. A driver that guessed it would drive
   * a press the widget still reads as a click.
   */
  dragThresholdPx?: number
}

export interface ProvisionRelayOptions {
  accountAddress: string
  instanceName: string
  sshPublicKey: string
  startedAt?: number
  apiHosts?: readonly string[]
  manifestTimeoutMs?: number
  provisionTimeoutMs?: number
  registrationTimeoutMs?: number
  registrationPollIntervalMs?: number
  driver?: RelayButtonDriver
  addressPolicy?: RelayAddressPolicy
  fetch?: typeof fetch
  onDeploymentSubmitted?: () => void
  /**
   * Progress of the provisioning. `instance-alert` is not a step: it reports,
   * once per distinct text, an error shown inside an instance's accordion
   * (e.g. `Failed to fetch` while that instance's CRN does not answer). It is
   * not fatal — see {@link waitForDeploymentUi}.
   */
  onPhase?: (
    phase: 'wallet-and-manifest-ready' | 'deployment-submitted' | 'instance-alert' | 'instance-resolved' | 'bootstrap-resolved',
    detail?: string,
  ) => void
}

export interface ProvisionedRelay {
  instanceName: string
  instanceHash: string
  ownerAddress: string
  startedAt: number
  peerId: string
  addresses: string[]
  registration: RelayBootstrapPostRecord
  driver: RelayButtonDriver
}

export interface CleanupRelayOptions {
  page: Page
  account: RelayWalletAccount
  instanceName: string
  instanceHash: string
  /** Guest-published relay-bootstrap POST to verify after graceful VM shutdown. */
  registrationHash?: string
  driver?: RelayButtonDriver
  apiHosts?: readonly string[]
  schedulerUrl?: string
  channel?: string
  uiGracePeriodMs?: number
  timeoutMs?: number
  pollIntervalMs?: number
  eraseFirst?: boolean
  fetch?: typeof fetch
  hooks?: CleanupRelayHooks
}

export interface CleanupRelayResult {
  instanceHash: string
  uiDeleteRequested: boolean
  fallbackUsed: boolean
  eraseSummary: string
  forgetSummary: string
  verificationSummary: string
  registrationVerificationSummary?: string
}

export interface CleanupRelayHooks {
  erase?: typeof eraseInstanceOnCrn
  forget?: typeof forgetAlephMessages
  verify?: typeof waitForAlephInstanceDeletion
}

export interface RelayLifecycleFixture {
  provision(page: Page, options: Omit<ProvisionRelayOptions, 'accountAddress'>): Promise<ProvisionedRelay>
  cleanupAll(): Promise<CleanupRelayResult[]>
  evidence: RelayEvidence
}

export interface CreateRelayTestOptions {
  account: RelayWalletAccount
  evidence: RelayEvidence
  cleanup?: Omit<CleanupRelayOptions, 'page' | 'account' | 'instanceName' | 'instanceHash'>
}

function requireFiniteNumber(value: unknown, label: string): number {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`${label} must be a finite number`)
  return number
}

export async function connectAlephChromium(options: AlephRemoteBrowserOptions): Promise<Browser> {
  const expectedVersion = options.expectedVersion ?? PLAYWRIGHT_RUNNER_VERSION
  const secret = options.secret.trim()
  if (!secret) throw new Error('Aleph Playwright secret is required')
  if (!options.wsEndpoint.startsWith('wss://')) {
    throw new Error('Aleph Playwright endpoint must use authenticated WSS')
  }
  if (!options.versionUrl.startsWith('https://')) {
    throw new Error('Aleph Playwright version endpoint must use HTTPS')
  }
  const fetchImpl = options.fetch ?? globalThis.fetch?.bind(globalThis)
  if (!fetchImpl) throw new Error('A fetch implementation is required for version verification')
  const authorization = `Bearer ${secret}`
  const response = await fetchImpl(options.versionUrl, {
    headers: { Authorization: authorization },
    cache: 'no-store',
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  })
  if (!response.ok) {
    throw new Error(`Aleph Playwright version endpoint returned HTTP ${response.status}`)
  }
  const payload = (await response.json()) as { playwrightVersion?: unknown }
  const actualVersion = String(payload.playwrightVersion ?? '')
  if (actualVersion !== expectedVersion) {
    throw new Error(`Playwright client/server version mismatch: client ${expectedVersion}, guest ${actualVersion || 'unknown'}`)
  }
  return options.chromium.connect(options.wsEndpoint, {
    headers: { Authorization: authorization },
    timeout: options.timeoutMs ?? 30_000,
  })
}

export function buildAlephCostEvidence(options: {
  startedAt: string
  finishedAt: string
  pricing: AlephPricingSnapshot
  before: AlephCreditBalanceSnapshot
  after: AlephCreditBalanceSnapshot
}): AlephCostEvidence {
  const startedAtMs = Date.parse(options.startedAt)
  const finishedAtMs = Date.parse(options.finishedAt)
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(finishedAtMs) || finishedAtMs < startedAtMs) {
    throw new Error('Aleph cost evidence requires ordered ISO start/finish timestamps')
  }
  const unitCredit = requireFiniteNumber(options.pricing.unitCredit, 'unitCredit')
  const computeUnits = requireFiniteNumber(options.pricing.computeUnits, 'computeUnits')
  const beforeCredits = requireFiniteNumber(options.before.creditBalance, 'before.creditBalance')
  const afterCredits = requireFiniteNumber(options.after.creditBalance, 'after.creditBalance')
  const netAccountCreditDelta = afterCredits - beforeCredits

  return {
    paymentType: 'credit',
    startedAt: options.startedAt,
    finishedAt: options.finishedAt,
    runtimeSeconds: Math.ceil((finishedAtMs - startedAtMs) / 1_000),
    pricing: options.pricing,
    before: options.before,
    after: options.after,
    requiredCredits: unitCredit * computeUnits,
    netAccountCreditDelta,
    creditsConsumed: Math.max(0, -netAccountCreditDelta),
    creditsReturned: Math.max(0, netAccountCreditDelta),
    accountingNote:
      'Required credits are Aleph credit-payment capacity, not a time-pro-rated charge. The balance delta is the authoritative account observation for this interval and is attributable to this test only when the deployment account is not used concurrently.',
  }
}

export function formatAlephCostGithubSummary(cost: AlephCostEvidence): string {
  return (
    `## Aleph remote browser cost\n\n` +
    `| Field | Value |\n| --- | ---: |\n` +
    `| Payment type | ${cost.paymentType} |\n` +
    `| Runtime | ${cost.runtimeSeconds} s |\n` +
    `| Hardware | ${cost.pricing.vcpus} vCPU · ${cost.pricing.memoryMiB} MiB RAM · ${cost.pricing.diskMiB} MiB disk |\n` +
    `| Compute units | ${cost.pricing.computeUnits} |\n` +
    `| Unit credit requirement | ${cost.pricing.unitCredit} credits |\n` +
    `| Required credit capacity | ${cost.requiredCredits} credits |\n` +
    `| Balance before | ${cost.before.creditBalance} credits |\n` +
    `| Balance after cleanup | ${cost.after.creditBalance} credits |\n` +
    `| Net account delta | ${cost.netAccountCreditDelta} credits |\n` +
    `| Credits consumed | ${cost.creditsConsumed} credits |\n` +
    `| Credits returned | ${cost.creditsReturned} credits |\n\n` +
    `Pricing source: \`${cost.pricing.apiHost}\` at ${cost.pricing.capturedAt}. ` +
    `Balance sources: \`${cost.before.apiHost}\` and \`${cost.after.apiHost}\`.\n\n` +
    `> ${cost.accountingNote}\n`
  )
}

export function selectExpiredAlephPlaywrightRunners(options: {
  candidates: readonly AlephRunnerInstanceCandidate[]
  ownerAddress: string
  repository: string
  now?: number
  ttlMs?: number
  /**
   * Extra exact name prefixes to sweep beyond `playwright-<repository>-`.
   * Ephemeral VMs that a repository names by its own scheme (simple-todo's
   * relay runners are `simple-todo-e2e-<timestamp>`) never matched the
   * repository prefix and so leaked forever (#88).
   */
  additionalNamePrefixes?: readonly string[]
  /**
   * Exact name prefixes of long-lived instances the same wallet funds on
   * purpose — a production relay deployed from the E2E account. They are
   * never swept and never reported as unswept, so `fail_on_unswept` can stay
   * on for everything else. A prefix that a sweep prefix would also match is
   * refused: a name must not be both expendable and kept.
   */
  keepNamePrefixes?: readonly string[]
}): AlephRunnerJanitorSelection {
  const owner = options.ownerAddress.trim().toLowerCase()
  const repository = options.repository.trim().toLowerCase().replace(/[^a-z0-9]+/gu, '-')
  if (!/^0x[a-f0-9]{40}$/u.test(owner)) throw new Error('Janitor requires an exact EVM owner address')
  if (!repository) throw new Error('Janitor requires a repository name')
  const prefixes = [
    `playwright-${repository}-`,
    ...(options.additionalNamePrefixes ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean),
  ]
  const keep = (options.keepNamePrefixes ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean)
  const overlap = keep.filter((kept) => prefixes.some((swept) => kept.startsWith(swept) || swept.startsWith(kept)))
  if (overlap.length) throw new Error(`Janitor keep prefixes overlap the sweep prefixes: ${overlap.join(', ')}`)
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? 60 * 60_000
  if (!Number.isFinite(ttlMs) || ttlMs < 15 * 60_000) throw new Error('Janitor TTL must be at least 15 minutes')
  const selection: AlephRunnerJanitorSelection = { expired: [], retained: [], unswept: [] }

  for (const candidate of options.candidates) {
    let reason = ''
    const createdAt = Date.parse(candidate.createdAt)
    if (!/^[a-f0-9]{64}$/iu.test(candidate.itemHash)) reason = 'invalid exact INSTANCE hash'
    else if (candidate.ownerAddress.toLowerCase() !== owner) reason = 'different owner'
    else if (keep.some((prefix) => candidate.instanceName.toLowerCase().startsWith(prefix)))
      reason = ALEPH_RUNNER_KEPT_REASON
    else if (!prefixes.some((prefix) => candidate.instanceName.toLowerCase().startsWith(prefix)))
      reason = 'name outside repository scope'
    else if (!Number.isFinite(createdAt)) reason = 'invalid creation timestamp'
    else if (now - createdAt < ttlMs) reason = 'within TTL'
    else if (!['processed', 'pending'].includes(candidate.status.toLowerCase())) reason = `terminal status ${candidate.status}`

    if (reason) {
      selection.retained.push({ ...candidate, reason })
      // An unrecognised name is the only retention reason that can conceal a
      // live, credit-burning VM: every other reason means the instance is
      // either ours-and-still-young or not a real allocation.
      if (
        reason === 'name outside repository scope' &&
        Number.isFinite(createdAt) &&
        now - createdAt >= ttlMs &&
        ['processed', 'pending'].includes(candidate.status.toLowerCase())
      )
        selection.unswept.push({ ...candidate, ageMs: now - createdAt })
    } else selection.expired.push(candidate)
  }
  return selection
}

export async function waitForPubsubSubscriber(page: Page, options: WaitForPubsubSubscriberOptions): Promise<string[]> {
  const timeoutMs = options.timeoutMs ?? 30_000
  const pollIntervalMs = options.pollIntervalMs ?? 250
  const stableForMs = options.stableForMs ?? 1_000
  const deadline = Date.now() + timeoutMs
  let stableSince: number | null = null
  let subscribers: string[] = []

  while (Date.now() <= deadline) {
    subscribers = await page.evaluate((topic) => {
      const pubsub = (
        window as unknown as {
          libp2p?: {
            services?: {
              pubsub?: { getSubscribers(topic: string): unknown[] }
            }
          }
        }
      ).libp2p?.services?.pubsub
      if (!pubsub) return []
      try {
        return pubsub.getSubscribers(topic).map(String)
      } catch {
        return []
      }
    }, options.topic)

    if (subscribers.includes(options.peerId)) {
      stableSince ??= Date.now()
      if (Date.now() - stableSince >= stableForMs) return subscribers
    } else {
      stableSince = null
    }

    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) break
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remainingMs)))
  }

  throw new Error(
    `PubSub subscriber ${options.peerId} was not stable on ${options.topic} within ${timeoutMs}ms; last subscribers: ${subscribers.join(', ') || 'none'}`,
  )
}

/**
 * Default console filter for libp2p connectivity diagnostics — keeps the
 * relay/dial/peer/webrtc/circuit/reservation/connect lines plus errors/warnings
 * and drops the rest of the (very chatty) browser console.
 */
export const LIBP2P_DIAGNOSTIC_CONSOLE_FILTER = /error|warn|relay|dial|peer|webrtc|circuit|reservation|connect/i

export interface ProgressLogger {
  /** Log a free-form progress line: `[label HH:MM:SS.mmm] message`. */
  progress(message: string): void
  /** Log a stage marker: `[label HH:MM:SS.mmm] stage: name (detail)`. */
  stage(name: string, detail?: string): void
}

/**
 * A tiny timestamped stage/progress logger so consumers stream what a remote
 * E2E is doing instead of going silent for minutes. Mirrors simple-todo's
 * `[remote-e2e] stage: …` format so both consumers read the same way.
 */
export function createProgressLogger(options: { label?: string; log?: (line: string) => void } = {}): ProgressLogger {
  const label = options.label ?? 'e2e'
  const log = options.log ?? ((line: string) => console.log(line))
  const stamp = () => new Date().toISOString().slice(11, 23)
  return {
    progress(message) {
      log(`[${label} ${stamp()}] ${message}`)
    },
    stage(name, detail) {
      log(`[${label} ${stamp()}] stage: ${name}${detail ? ` (${detail})` : ''}`)
    },
  }
}

export interface ForwardBrowserConsoleOptions {
  /** Prefix identifying the browser, e.g. `local` or `aleph-remote`. */
  label: string
  log?: (line: string) => void
  /** Only forward matching lines. Defaults to {@link LIBP2P_DIAGNOSTIC_CONSOLE_FILTER}; pass `null` to forward everything. */
  filter?: RegExp | ((text: string) => boolean) | null
  /** Truncate each forwarded line to this length (default 300). */
  maxLength?: number
}

/**
 * Forward a page's browser console + page errors into the test log so libp2p
 * connection/discovery activity is visible in CI. Filtered by default to the
 * connectivity-relevant lines.
 */
export function forwardBrowserConsole(page: Page, options: ForwardBrowserConsoleOptions): void {
  const log = options.log ?? ((line: string) => console.log(line))
  const maxLength = options.maxLength ?? 300
  const filter = options.filter === undefined ? LIBP2P_DIAGNOSTIC_CONSOLE_FILTER : options.filter
  const matches = (text: string) => {
    if (!filter) return true
    return filter instanceof RegExp ? filter.test(text) : filter(text)
  }
  page.on('console', (message) => {
    const text = message.text()
    if (matches(text)) log(`[${options.label} ${message.type()}] ${text}`.slice(0, maxLength))
  })
  page.on('pageerror', (error) => log(`[${options.label} pageerror] ${error.message}`.slice(0, maxLength)))
}

export async function installEip1193WalletMock(context: BrowserContext, account: RelayWalletAccount): Promise<void> {
  await context.exposeBinding('__relayE2eWalletRequest', async (_source, request: unknown) => {
    const { method, params = [] } = request as {
      method?: string
      params?: unknown[]
    }
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return [account.address]
      case 'eth_chainId':
        return '0x1'
      case 'personal_sign': {
        const payload = params.find((value) => typeof value === 'string' && value.startsWith('0x') && value.toLowerCase() !== account.address.toLowerCase())
        if (typeof payload !== 'string') {
          throw new Error('personal_sign did not contain a payload')
        }
        return account.signMessage({
          message: { raw: payload as `0x${string}` },
        })
      }
      default:
        throw new Error(`Unsupported E2E wallet method: ${method ?? 'missing'}`)
    }
  })

  await context.addInitScript(() => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    Object.defineProperty(window, 'ethereum', {
      configurable: true,
      value: {
        isMetaMask: true,
        request: (request: unknown) =>
          (
            window as unknown as {
              __relayE2eWalletRequest: (value: unknown) => Promise<unknown>
            }
          ).__relayE2eWalletRequest(request),
        on(event: string, listener: (...args: unknown[]) => void) {
          const eventListeners = listeners.get(event) ?? new Set()
          eventListeners.add(listener)
          listeners.set(event, eventListeners)
        },
        removeListener(event: string, listener: (...args: unknown[]) => void) {
          listeners.get(event)?.delete(listener)
        },
      },
    })
  })
}

export class RelayButtonDriver {
  readonly page: Page
  readonly options: Required<RelayButtonDriverOptions>

  constructor(page: Page, options: RelayButtonDriverOptions = {}) {
    this.page = page
    this.options = {
      launcherName: options.launcherName ?? 'Relay Button',
      instanceNameLabel: options.instanceNameLabel ?? 'Instance Name',
      instanceNamePlaceholder: options.instanceNamePlaceholder ?? 'Instance name',
      sshPublicKeyLabel: options.sshPublicKeyLabel ?? 'SSH Public Key',
      sshPublicKeyPlaceholder: options.sshPublicKeyPlaceholder ?? 'SSH public key',
      connectWalletName: options.connectWalletName ?? 'Connect MetaMask',
      deployButtonName: options.deployButtonName ?? 'Deploy Relay',
      deleteButtonName: options.deleteButtonName ?? 'Delete',
      refreshButtonName: options.refreshButtonName ?? 'Refresh',
      advancedToggleName: options.advancedToggleName ?? 'Advanced',
      dragThresholdPx: options.dragThresholdPx ?? 6,
    }
  }

  /** The launcher itself — the thing a consumer places, and now drags. */
  launcher(): Locator {
    return this.page.getByRole('button', { name: this.options.launcherName })
  }

  /**
   * Where the launcher is, in viewport coordinates.
   *
   * The widget positions it with `position: fixed` and its own offsets, so
   * there is no layout box on any wrapper to read — an earlier consumer tried
   * exactly that and got 0×0, because a fixed child leaves its parent empty.
   * The launcher's own box is the only honest source.
   */
  async launcherBox(): Promise<{ x: number; y: number; width: number; height: number }> {
    const launcher = this.launcher()
    await launcher.waitFor({ state: 'visible', timeout: 30_000 })
    const box = await launcher.boundingBox()
    if (!box) throw new Error('The relay button launcher has no bounding box; is it rendered?')
    return box
  }

  /**
   * Drag the launcher by an offset, as a finger or a mouse would.
   *
   * Several intermediate moves rather than one jump: the widget follows
   * `pointermove` and decides between a tap and a drag on the distance
   * travelled, so a single move from A to B exercises neither the threshold nor
   * the clamping on the way. `steps` is deliberately low by default — enough to
   * cross the threshold and to move afterwards, few enough to stay quick.
   *
   * Returns the box before and after, because every assertion worth making
   * compares the two and reading it twice at the call site invites reading it
   * at the wrong moment.
   */
  async dragLauncherBy(
    dx: number,
    dy: number,
    options: { steps?: number } = {},
  ): Promise<{
    before: { x: number; y: number; width: number; height: number }
    after: { x: number; y: number; width: number; height: number }
  }> {
    const before = await this.launcherBox()
    const steps = Math.max(2, options.steps ?? 8)
    const startX = before.x + before.width / 2
    const startY = before.y + before.height / 2

    await this.page.mouse.move(startX, startY)
    await this.page.mouse.down()
    for (let step = 1; step <= steps; step += 1) {
      await this.page.mouse.move(startX + (dx * step) / steps, startY + (dy * step) / steps)
    }
    await this.page.mouse.up()

    return { before, after: await this.launcherBox() }
  }

  /**
   * Press and move less than the threshold — a tap, as far as the widget is
   * concerned, however jittery the hand holding the phone.
   *
   * This is the half that is easy to leave untested and expensive to get wrong:
   * a launcher that reads a one-pixel wobble as a drag never opens at all.
   */
  async tapLauncherWithWobble(): Promise<void> {
    const box = await this.launcherBox()
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    // Half the threshold on each axis, so the diagonal is still under it.
    const wobble = Math.max(1, Math.floor(this.options.dragThresholdPx / 2) - 1)

    await this.page.mouse.move(x, y)
    await this.page.mouse.down()
    await this.page.mouse.move(x + wobble, y + wobble)
    await this.page.mouse.up()
  }

  deployButton(): Locator {
    return this.page.getByRole('button', {
      name: this.options.deployButtonName,
    })
  }

  instance(instanceName: string): Locator {
    return this.page.locator('details').filter({ hasText: instanceName }).first()
  }

  /**
   * The instance-name field, matched by accessible label OR placeholder so the
   * driver works for both @le-space/ui builds: the Svelte form labels the field
   * (`<label><span>Instance Name</span><input>`) with no placeholder, while the
   * React build renders a `placeholder="Instance name"`.
   */
  instanceNameField(): Locator {
    return this.page
      .getByLabel(this.options.instanceNameLabel)
      .or(this.page.getByPlaceholder(this.options.instanceNamePlaceholder))
      .first()
  }

  /** The SSH-key field, matched by accessible label OR placeholder (see {@link instanceNameField}). */
  sshPublicKeyField(): Locator {
    return this.page
      .getByLabel(this.options.sshPublicKeyLabel)
      .or(this.page.getByPlaceholder(this.options.sshPublicKeyPlaceholder))
      .first()
  }

  async prepare(options: { instanceName: string; sshPublicKey: string }): Promise<void> {
    const launcher = this.launcher()
    await launcher.waitFor({ state: 'visible', timeout: 60_000 })
    await launcher.click()
    await this.instanceNameField().fill(options.instanceName)
    await this.page.getByText(this.options.advancedToggleName, { exact: true }).click()
    await this.sshPublicKeyField().fill(options.sshPublicKey)
    await this.page
      .getByRole('button', {
        name: this.options.connectWalletName,
        exact: true,
      })
      .click()
  }

  async requestDelete(instanceName: string): Promise<void> {
    await this.page
      .getByRole('button', { name: this.options.refreshButtonName })
      .click()
      .catch(() => {})
    const instance = this.instance(instanceName)
    await instance.waitFor({ state: 'visible', timeout: 60_000 })
    await instance.getByRole('button', { name: this.options.deleteButtonName, exact: true }).click()
  }
}

export async function waitForDeployableManifest(
  page: Page,
  options: {
    timeoutMs?: number
    terminalStates?: readonly string[]
  } = {},
): Promise<void> {
  const terminalStates = options.terminalStates ?? [
    'manifest rootfs not deployable',
    'manifest invalid',
    'not found on Aleph',
    'Rootfs unavailable — deployment blocked',
    'Rejected by Aleph',
  ]
  const outcome = await page.waitForFunction(
    ({ states }) => {
      const panelText = document.querySelector('aside')?.textContent ?? document.body.textContent ?? ''
      const failure = states.find((state) => panelText.includes(state))
      if (failure) return { status: 'error', message: failure }
      const deployButton = [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Deploy Relay') as
        | HTMLButtonElement
        | undefined
      return deployButton && !deployButton.disabled ? { status: 'ready' } : null
    },
    { states: terminalStates },
    { timeout: options.timeoutMs ?? 120_000, polling: 500 },
  )
  const result = (await outcome.jsonValue()) as {
    status?: string
    message?: string
  } | null
  if (result?.status === 'error') {
    throw new Error(`Relay Button manifest is not deployable: ${result.message}. Republish the rootfs and update the manifest before provisioning.`)
  }
}

export interface WaitForDeploymentUiOptions {
  /**
   * Called once per distinct text of an error shown inside an instance's
   * accordion. Such an error does not end the wait.
   */
  onInstanceAlert?: (message: string) => void
}

/**
 * Wait until the panel shows the deployed instance as registered, or fails.
 *
 * Only two things are fatal: the panel's own error (`state.errorText`, which
 * the controller sets when it gives up — every CRN failed, or Aleph rejected
 * the message) and the panel reading "Deployment failed" once the deploy
 * button is no longer "Deploying".
 *
 * The Svelte panel renders `.alert.error` in more places than that: each
 * instance accordion (`<details>`) shows that instance's lookup error, and its
 * Addresses tab shows a failed address read. Those say one CRN did not answer
 * one request — `Failed to fetch` while the controller is still waiting on it,
 * or about to try the next CRN — so they are reported through
 * `onInstanceAlert` and the wait goes on. Treating them as fatal aborted
 * deployments that went on to succeed.
 */
export async function waitForDeploymentUi(
  page: Page,
  instanceName: string,
  timeoutMs: number,
  options: WaitForDeploymentUiOptions = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const reported = new Set<string>()
  for (;;) {
    const outcome = await page.waitForFunction(
      ({ expectedName, alreadyReported }) => {
        const instance = [...document.querySelectorAll('details')].find(
          (element) =>
            element.textContent?.includes(expectedName) && [...element.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Delete'),
        )
        if (instance?.textContent?.includes('Aleph bootstrap registered')) {
          return { status: 'instance' }
        }
        // An alert whose nearest container is an accordion belongs to that
        // instance; one whose nearest container is the panel is the panel's.
        const alerts = [...document.querySelectorAll('aside.panel .alert.error')].map((alert) => ({
          message: alert.textContent?.trim() ?? '',
          inAccordion: alert.parentElement?.closest('details, aside.panel')?.matches('details') ?? false,
        }))
        const panelError = alerts.find((alert) => alert.message && !alert.inAccordion)
        if (panelError) return { status: 'error', message: panelError.message }
        const panelText = document.querySelector('aside')?.textContent ?? ''
        const deployButton = [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Deploy'))
        if (panelText.includes('Deployment failed') && !deployButton?.textContent?.includes('Deploying')) {
          return { status: 'error', message: panelText }
        }
        const instanceAlert = alerts.find((alert) => alert.message && alert.inAccordion && !alreadyReported.includes(alert.message))
        if (instanceAlert) return { status: 'instance-alert', message: instanceAlert.message }
        return null
      },
      { expectedName: instanceName, alreadyReported: [...reported] },
      { timeout: Math.max(deadline - Date.now(), 1), polling: 500 },
    )
    const result = (await outcome.jsonValue()) as {
      status?: string
      message?: string
    } | null
    if (result?.status === 'instance-alert' && result.message) {
      reported.add(result.message)
      options.onInstanceAlert?.(result.message)
      continue
    }
    if (result?.status === 'error') {
      throw new Error(`Relay Button deployment failed: ${result.message}`)
    }
    return
  }
}

export async function findAlephInstanceHash(options: {
  ownerAddress: string
  instanceName: string
  startedAt: number
  apiHosts?: readonly string[]
  timeoutMs?: number
  pollIntervalMs?: number
  fetch?: typeof fetch
}): Promise<string> {
  const fetchImpl = options.fetch ?? globalThis.fetch?.bind(globalThis)
  if (!fetchImpl) throw new Error('A fetch implementation is required for INSTANCE lookup')
  const deadline = Date.now() + (options.timeoutMs ?? 60_000)
  const hosts = resolveAlephApiHosts(options.apiHosts)
  let lastSummary = 'No Aleph replica responded.'

  while (Date.now() < deadline) {
    const observations: string[] = []
    for (const apiHost of hosts) {
      try {
        const url = new URL('/api/v0/messages.json', apiHost)
        url.searchParams.set('msgTypes', 'INSTANCE')
        url.searchParams.set('addresses', options.ownerAddress)
        url.searchParams.set('message_statuses', 'processed,pending,rejected')
        url.searchParams.set('pagination', '100')
        url.searchParams.set('page', '1')
        url.searchParams.set('sortOrder', '-1')
        const response = await fetchImpl(url, { cache: 'no-cache' })
        if (!response.ok) {
          observations.push(`${apiHost}: HTTP ${response.status}`)
          continue
        }
        const payload = (await response.json()) as {
          messages?: Record<string, unknown>[]
        }
        const instance = payload.messages?.find((message) => {
          const content = message.content as { metadata?: { name?: string } } | undefined
          const timestamp = Number(message.reception_time ?? message.time ?? 0) * 1000
          return content?.metadata?.name === options.instanceName && timestamp >= options.startedAt - 60_000
        })
        if (typeof instance?.item_hash === 'string' && instance.item_hash) {
          return instance.item_hash
        }
        observations.push(`${apiHost}: no matching INSTANCE`)
      } catch (error) {
        observations.push(`${apiHost}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    lastSummary = observations.join('; ')
    await delay(options.pollIntervalMs ?? 2_000)
  }
  throw new Error(`Could not resolve Aleph INSTANCE for ${options.instanceName}: ${lastSummary}`)
}

export async function waitForBootstrapRegistration(options: {
  ownerAddress: string
  instanceName: string
  startedAt: number
  apiHosts?: readonly string[]
  timeoutMs?: number
  pollIntervalMs?: number
  fetch?: typeof fetch
  fetchPosts?: typeof fetchAlephBootstrapPosts
}): Promise<RelayBootstrapPostRecord> {
  const deadline = Date.now() + (options.timeoutMs ?? 90_000)
  const hosts = resolveAlephApiHosts(options.apiHosts)
  const fetchPosts = options.fetchPosts ?? fetchAlephBootstrapPosts
  let lastSummary = 'No bootstrap posts returned.'

  while (Date.now() < deadline) {
    for (const apiHost of hosts) {
      try {
        const posts = await fetchPosts({
          apiHost,
          pagination: 200,
          fetch: options.fetch,
        })
        const registration = posts.find(({ address, content }) => {
          if (!content) return false
          const owner = (content.ownerAddress ?? content.publisherAddress ?? address)?.toLowerCase()
          const addresses = content.browserMultiaddrs?.length ? content.browserMultiaddrs : content.multiaddrs
          return (
            owner === options.ownerAddress.toLowerCase() &&
            content.registrationId?.includes(`:${options.instanceName}:`) &&
            content.updatedAt >= options.startedAt - 60_000 &&
            addresses.length > 0
          )
        })
        if (registration) return registration
        lastSummary = `${apiHost}: ${posts.length} posts checked`
      } catch (error) {
        lastSummary = `${apiHost}: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    await delay(options.pollIntervalMs ?? 10_000)
  }
  throw new Error(`Relay bootstrap registration timed out: ${lastSummary}`)
}

export function selectBrowserRelayAddresses(
  content: Pick<RelayBootstrapContent, 'browserMultiaddrs' | 'multiaddrs'>,
  policy: RelayAddressPolicy = {},
): string[] {
  const resolvedPolicy = {
    allowWebTransport: policy.allowWebTransport ?? true,
    allowWebRtcDirect: policy.allowWebRtcDirect ?? true,
    allowSecureWebSocket: policy.allowSecureWebSocket ?? true,
    requireCertificateHash: policy.requireCertificateHash ?? true,
  }
  const candidates = content.browserMultiaddrs?.length ? content.browserMultiaddrs : content.multiaddrs
  const rank = (address: string) => {
    if (address.includes('/webtransport/')) return 0
    if (address.includes('/webrtc-direct/')) return 1
    if (address.includes('.libp2p.direct/')) return 2
    if (address.includes('.2n6.me/')) return 3
    return 4
  }

  return [...new Set(candidates)]
    .filter((address) => {
      if (resolvedPolicy.allowSecureWebSocket && /\/(?:tls\/ws|wss)\/p2p\//u.test(address)) {
        return true
      }
      const hasPeer = /\/p2p\//u.test(address)
      const hasCertificate = /\/certhash\//u.test(address)
      const authenticated = !resolvedPolicy.requireCertificateHash || hasCertificate
      if (resolvedPolicy.allowWebTransport && /\/webtransport\//u.test(address)) {
        return hasPeer && authenticated
      }
      if (resolvedPolicy.allowWebRtcDirect && /\/webrtc-direct\//u.test(address)) {
        return hasPeer && authenticated
      }
      return false
    })
    .sort((left, right) => rank(left) - rank(right))
}

export async function provisionRelay(page: Page, options: ProvisionRelayOptions): Promise<ProvisionedRelay> {
  const startedAt = options.startedAt ?? Date.now()
  const driver = options.driver ?? new RelayButtonDriver(page)
  await driver.prepare({
    instanceName: options.instanceName,
    sshPublicKey: options.sshPublicKey,
  })
  await waitForDeployableManifest(page, {
    timeoutMs: options.manifestTimeoutMs,
  })
  options.onPhase?.('wallet-and-manifest-ready')
  await driver.deployButton().click()
  options.onDeploymentSubmitted?.()
  options.onPhase?.('deployment-submitted')
  await waitForDeploymentUi(page, options.instanceName, options.provisionTimeoutMs ?? 32 * 60_000, {
    onInstanceAlert: (message) => options.onPhase?.('instance-alert', message),
  })
  const instanceHash = await findAlephInstanceHash({
    ownerAddress: options.accountAddress,
    instanceName: options.instanceName,
    startedAt,
    apiHosts: options.apiHosts,
    fetch: options.fetch,
  })
  options.onPhase?.('instance-resolved', instanceHash)
  const registration = await waitForBootstrapRegistration({
    ownerAddress: options.accountAddress,
    instanceName: options.instanceName,
    startedAt,
    apiHosts: options.apiHosts,
    timeoutMs: options.registrationTimeoutMs,
    pollIntervalMs: options.registrationPollIntervalMs,
    fetch: options.fetch,
  })
  const content = registration.content
  if (!content?.peerId) throw new Error('Bootstrap registration did not include a peer ID')
  const addresses = selectBrowserRelayAddresses(content, options.addressPolicy)
  if (addresses.length === 0) {
    throw new Error('Relay did not advertise an authenticated browser-dialable address')
  }
  options.onPhase?.('bootstrap-resolved', `${content.peerId}: ${addresses.join(', ')}`)
  return {
    instanceName: options.instanceName,
    instanceHash,
    ownerAddress: options.accountAddress,
    startedAt,
    peerId: content.peerId,
    addresses,
    registration,
    driver,
  }
}

export async function waitForAlephMessageForgotten(options: {
  messageHash: string
  apiHosts?: readonly string[]
  timeoutMs?: number
  pollIntervalMs?: number
  fetch?: typeof fetch
}): Promise<string> {
  const fetchImpl = options.fetch ?? globalThis.fetch?.bind(globalThis)
  if (!fetchImpl) throw new Error('A fetch implementation is required for cleanup verification')
  const hosts = resolveAlephApiHosts(options.apiHosts)
  const deadline = Date.now() + (options.timeoutMs ?? 2 * 60_000)
  let lastSummary = 'Bootstrap deregistration has not been observed yet.'

  while (Date.now() < deadline) {
    let forgottenOnAllReplicas = true
    const observations: string[] = []
    for (const apiHost of hosts) {
      try {
        const response = await fetchImpl(new URL(`/api/v0/messages/${options.messageHash}`, apiHost), { cache: 'no-cache' })
        const payload = (await response.json().catch(() => null)) as {
          status?: string
          forgotten_by?: string[]
        } | null
        const forgotten = payload?.status === 'forgotten' || Boolean(payload?.forgotten_by?.length)
        forgottenOnAllReplicas &&= forgotten
        observations.push(`${apiHost}: ${forgotten ? 'forgotten' : (payload?.status ?? `HTTP ${response.status}`)}`)
      } catch (error) {
        forgottenOnAllReplicas = false
        observations.push(`${apiHost}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    lastSummary = observations.join('; ')
    if (forgottenOnAllReplicas) return lastSummary
    await delay(options.pollIntervalMs ?? 2_000)
  }
  throw new Error(
    `Aleph bootstrap registration ${options.messageHash} was not deregistered within ${options.timeoutMs ?? 2 * 60_000}ms: ${lastSummary}`,
  )
}

/**
 * The address that published `messageHash`, or `null` when no replica will say.
 *
 * Aleph only honours a FORGET signed by a message's original sender, so this is
 * what decides whether a cleanup account has any power over a message at all.
 *
 * `null` means "could not be read" — never "not owned". Callers must treat the
 * two differently: an unreadable sender is a transient API problem, and turning
 * it into a hard failure would make cleanup flaky for reasons unrelated to the
 * relay being cleaned up.
 */
export async function resolveAlephMessageSender(options: {
  messageHash: string
  apiHosts?: readonly string[]
  fetch?: typeof fetch
}): Promise<string | null> {
  const fetchImpl = options.fetch ?? globalThis.fetch?.bind(globalThis)
  if (!fetchImpl) throw new Error('A fetch implementation is required to resolve a message sender')

  for (const apiHost of resolveAlephApiHosts(options.apiHosts)) {
    try {
      const response = await fetchImpl(new URL(`/api/v0/messages/${options.messageHash}`, apiHost), {
        cache: 'no-cache',
      })
      const payload = (await response.json().catch(() => null)) as {
        message?: { sender?: string }
      } | null
      const sender = payload?.message?.sender
      if (typeof sender === 'string' && sender.length > 0) return sender
    } catch {
      // Try the next replica.
    }
  }

  return null
}

export async function cleanupRelay(options: CleanupRelayOptions): Promise<CleanupRelayResult> {
  if (!/^[a-f0-9]{64}$/iu.test(options.instanceHash)) {
    throw new Error(`Invalid Aleph INSTANCE hash: ${options.instanceHash}`)
  }
  const fetchImpl = options.fetch ?? globalThis.fetch?.bind(globalThis)
  if (!fetchImpl) throw new Error('A fetch implementation is required for Relay cleanup')
  const driver = options.driver ?? new RelayButtonDriver(options.page)
  const verify = options.hooks?.verify ?? waitForAlephInstanceDeletion
  const erase = options.hooks?.erase ?? eraseInstanceOnCrn
  const forget = options.hooks?.forget ?? forgetAlephMessages
  const hosts = resolveAlephApiHosts(options.apiHosts)
  let uiDeleteRequested = false

  // Who owns the bootstrap registration decides whether cleanup may wait for it
  // to be deregistered.
  //
  // A relay publishes its own `relay-bootstrap-v2` POST, signed with the *relay's*
  // key, so on a normal deployment the registration's sender is not the account
  // running cleanup. Aleph only honours a FORGET from the original sender, and
  // this function never included the registration in its own FORGET anyway — so
  // awaiting the deregistration burned the full `timeoutMs` and then threw, on
  // every single run, for a state that could not be reached from here. The relay
  // deregisters itself on graceful shutdown; erasing the VM denies it the chance.
  //
  // Resolved once and shared by both the UI and fallback paths below.
  let ownership: { owned: boolean; sender: string | null } | undefined
  const resolveRegistrationOwnership = async () => {
    if (!ownership) {
      const sender = options.registrationHash
        ? await resolveAlephMessageSender({
            messageHash: options.registrationHash,
            apiHosts: hosts,
            fetch: fetchImpl,
          })
        : null
      ownership = {
        owned: sender !== null && sender.toLowerCase() === options.account.address.toLowerCase(),
        sender,
      }
    }
    return ownership
  }

  // Wait only when the wait can actually succeed; otherwise say why it was
  // skipped. Reporting beats throwing here: a registration this account cannot
  // forget is not a cleanup failure, and nothing about it is billable.
  const verifyRegistrationDeregistered = async (): Promise<string | undefined> => {
    if (!options.registrationHash) return undefined
    const { owned, sender } = await resolveRegistrationOwnership()
    if (!owned) {
      return sender === null
        ? `Bootstrap registration ${options.registrationHash} was not awaited: its sender could not be read from any Aleph replica.`
        : `Bootstrap registration ${options.registrationHash} was not awaited: it belongs to ${sender}, not the cleanup account ${options.account.address}, so only the relay itself can deregister it.`
    }
    return waitForAlephMessageForgotten({
      messageHash: options.registrationHash,
      apiHosts: hosts,
      timeoutMs: options.timeoutMs,
      pollIntervalMs: options.pollIntervalMs,
      fetch: fetchImpl,
    })
  }

  try {
    await driver.requestDelete(options.instanceName)
    uiDeleteRequested = true
  } catch {
    // The owner-signed fallback below is authoritative.
  }

  if (uiDeleteRequested) {
    try {
      const verificationSummary = await verify({
        instanceHash: options.instanceHash,
        apiHosts: hosts,
        schedulerUrl: options.schedulerUrl,
        timeoutMs: options.uiGracePeriodMs ?? 20_000,
        pollIntervalMs: options.pollIntervalMs,
        fetch: fetchImpl,
      })
      const registrationVerificationSummary = await verifyRegistrationDeregistered()
      return {
        instanceHash: options.instanceHash,
        uiDeleteRequested,
        fallbackUsed: false,
        eraseSummary: 'Relay Button UI requested runtime erase',
        forgetSummary: 'Relay Button UI submitted FORGET',
        verificationSummary,
        registrationVerificationSummary,
      }
    } catch {
      // Continue with an awaited owner-signed fallback.
    }
  }

  const signer = (_sender: string, payload: string) => options.account.signMessage({ message: payload })
  let eraseSummary = 'CRN erase skipped by configuration'
  if (options.eraseFirst ?? true) {
    let lastError = 'No Aleph API host attempted.'
    for (const apiHost of hosts) {
      try {
        const result = await erase({
          sender: options.account.address,
          signer,
          instanceHash: options.instanceHash,
          fetch: fetchImpl,
          apiHost,
        })
        eraseSummary = `CRN ${result.status}${result.crnUrl ? ` at ${result.crnUrl}` : ''}`
        lastError = ''
        break
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
    }
    if (lastError) eraseSummary = `CRN erase unavailable: ${lastError}`
  }

  const hasher = (content: string) => createHash('sha256').update(content).digest('hex')
  let forgetSummary = ''
  let lastForgetError = 'No Aleph API host attempted.'
  // Forget the registration alongside the INSTANCE when — and only when — this
  // account is its sender. Waiting for a deregistration nothing had asked for
  // was the other half of the bug: even an owned registration was never
  // included here, so the wait could not succeed in that case either. Adding an
  // unowned hash would be worse than useless: Aleph rejects the whole FORGET,
  // which would take the INSTANCE cleanup down with it and leave a billing VM.
  const { owned: registrationOwned } = await resolveRegistrationOwnership()
  const forgetHashes =
    registrationOwned && options.registrationHash
      ? [options.instanceHash, options.registrationHash]
      : [options.instanceHash]
  for (const apiHost of hosts) {
    try {
      const result = await forget({
        sender: options.account.address,
        hashes: forgetHashes,
        reason: 'Relay Button Playwright cleanup',
        signer,
        hasher,
        fetch: fetchImpl,
        channel: options.channel,
        apiHost,
        sync: true,
      })
      if (result.status === 'rejected') {
        throw new Error(`Aleph rejected FORGET: ${JSON.stringify(result.response)}`)
      }
      forgetSummary = `FORGET ${result.itemHash} ${result.status} via ${apiHost}`
      lastForgetError = ''
      break
    } catch (error) {
      lastForgetError = error instanceof Error ? error.message : String(error)
    }
  }
  if (lastForgetError) throw new Error(`Relay cleanup FORGET failed: ${lastForgetError}`)

  const verificationSummary = await verify({
    instanceHash: options.instanceHash,
    apiHosts: hosts,
    schedulerUrl: options.schedulerUrl,
    timeoutMs: options.timeoutMs,
    pollIntervalMs: options.pollIntervalMs,
    fetch: fetchImpl,
  })
  const registrationVerificationSummary = await verifyRegistrationDeregistered()
  return {
    instanceHash: options.instanceHash,
    uiDeleteRequested,
    fallbackUsed: true,
    eraseSummary,
    forgetSummary,
    verificationSummary,
    registrationVerificationSummary,
  }
}

export function createRelayEvidence(options: { instanceName: string; ownerAddress: string; steps: Record<string, string>; startedAt?: number }): RelayEvidence {
  return {
    instanceName: options.instanceName,
    ownerAddress: options.ownerAddress,
    startedAt: new Date(options.startedAt ?? Date.now()).toISOString(),
    steps: Object.fromEntries(Object.entries(options.steps).map(([key, label]) => [key, { label, status: 'pending' as const }])),
  }
}

export function updateRelayEvidenceStep(evidence: RelayEvidence, step: string, status: RelayEvidenceStep['status'], detail = ''): void {
  const current = evidence.steps[step]
  if (!current) throw new Error(`Unknown Relay evidence step: ${step}`)
  evidence.steps[step] = { ...current, status, detail }
}

export async function writeRelayEvidence(path: string, evidence: RelayEvidence): Promise<void> {
  evidence.finishedAt ??= new Date().toISOString()
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`)
}

export function formatRelayGithubSummary(evidence: RelayEvidence, title = 'Relay Button E2E'): string {
  const icons: Record<RelayEvidenceStep['status'], string> = {
    passed: '✅',
    failed: '❌',
    pending: '⏳',
    skipped: '➖',
  }
  const rows = Object.values(evidence.steps).map((step) => {
    const detail = String(step.detail ?? '')
      .replaceAll('|', '\\|')
      .replaceAll('\n', ' ')
    return `| ${icons[step.status]} | ${step.label} | ${detail || '—'} |`
  })
  const failed = Object.values(evidence.steps).some((step) => step.status === 'failed') || evidence.error
  const metadata = [
    `- Instance: \`${evidence.instanceName}\``,
    evidence.instanceHash ? `- Aleph INSTANCE: \`${evidence.instanceHash}\`` : '',
    evidence.error ? `- Error: ${evidence.error.replaceAll('\n', ' ')}` : '',
  ].filter(Boolean)
  return (
    [
      `## ${title}`,
      '',
      `**Result:** ${failed ? '❌ Failed' : '✅ Passed'}`,
      '',
      '| Status | Test step | Details |',
      '| --- | --- | --- |',
      ...rows,
      '',
      ...metadata,
      '',
    ].join('\n') + '\n'
  )
}

export async function appendRelayGithubSummary(evidence: RelayEvidence, options: { path?: string; title?: string } = {}): Promise<string> {
  const summary = formatRelayGithubSummary(evidence, options.title)
  const path = options.path ?? process.env.GITHUB_STEP_SUMMARY
  if (path) await appendFile(path, summary)
  return summary
}

export function createRelayTest(options: CreateRelayTestOptions) {
  return playwrightTest.extend<{ relayLifecycle: RelayLifecycleFixture }>({
    relayLifecycle: async ({}, use) => {
      const tracked: { page: Page; relay: ProvisionedRelay }[] = []
      const lifecycle: RelayLifecycleFixture = {
        evidence: options.evidence,
        async provision(page, provisionOptions) {
          const startedAt = provisionOptions.startedAt ?? Date.now()
          try {
            const relay = await provisionRelay(page, {
              ...provisionOptions,
              accountAddress: options.account.address,
              startedAt,
            })
            tracked.push({ page, relay })
            options.evidence.instanceHash = relay.instanceHash
            return relay
          } catch (error) {
            const instanceHash = await findAlephInstanceHash({
              ownerAddress: options.account.address,
              instanceName: provisionOptions.instanceName,
              startedAt,
              apiHosts: provisionOptions.apiHosts,
              fetch: provisionOptions.fetch,
              timeoutMs: 15_000,
            }).catch(() => null)
            if (instanceHash) {
              tracked.push({
                page,
                relay: {
                  instanceName: provisionOptions.instanceName,
                  instanceHash,
                  ownerAddress: options.account.address,
                  startedAt,
                  peerId: '',
                  addresses: [],
                  registration: {} as RelayBootstrapPostRecord,
                  driver: provisionOptions.driver ?? new RelayButtonDriver(page),
                },
              })
              options.evidence.instanceHash = instanceHash
            }
            throw error
          }
        },
        async cleanupAll() {
          const results: CleanupRelayResult[] = []
          const errors: Error[] = []
          for (const { page, relay } of tracked.reverse()) {
            try {
              results.push(
                await cleanupRelay({
                  ...options.cleanup,
                  page,
                  account: options.account,
                  instanceName: relay.instanceName,
                  instanceHash: relay.instanceHash,
                  registrationHash:
                    relay.registration.itemHash ?? relay.registration.hash ?? undefined,
                  driver: relay.driver,
                }),
              )
            } catch (error) {
              errors.push(error instanceof Error ? error : new Error(String(error)))
            }
          }
          tracked.length = 0
          if (errors.length > 0) {
            throw new AggregateError(errors, 'One or more Relay Button cleanups failed')
          }
          return results
        },
      }
      await use(lifecycle)
      await lifecycle.cleanupAll()
    },
  })
}
