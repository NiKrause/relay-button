import { createHash } from "node:crypto";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import {
  CAPACITY_ALLOCATION_FAILURE_CODE,
  cleanupFailedDeployment,
  configureUcanStore,
  configureOrbitdbRelaySetup,
  configureUcGoPeer,
  appendSetupMarkerToSshPublicKey,
  createRelayBootstrapRegistrationId,
  createSetupSecret,
  setupSecretDigest,
  createInstanceContent,
  deployInstance,
  enrichCrnsWithTee,
  ensureInstancePortForwards,
  fetchVmRuntime,
  fetchCrnsWithSource,
  fetchUcGoPeerMetadata,
  filterDeployableCrns,
  filterReachableCrns,
  notifyCrnAllocationWithRetry,
  publishRelayBootstrapRegistration,
  reconcileOwnerRelayBootstrapRegistrations,
  rankCandidateCrns,
  verifyUcGoPeerReachability,
  waitForRelayBootstrapRegistration,
  waitForDeploymentResult,
  waitForSetupEndpoint,
  waitForVmRuntime,
} from "../../core/src/index.ts";
import {
  DEFAULT_ALEPH_BOOTSTRAP_CHANNEL,
  signRelayBootstrapAuthorization,
} from "../../aleph-bootstrap/src/index.ts";
import type {
  CrnRecord,
  DeploymentInspectionResult,
  MessageHasher,
  MessageSigner,
  RootfsManifest,
} from "@le-space/shared-types";

import type {
  DeployConfigurationResult,
  DeployOutputResult,
} from "./deploy-outputs.ts";
import type { DeployPlan } from "./deploy-plan.ts";
import { deriveBootstrapPublisherPrivateKey } from "./bootstrap-publisher.ts";
import { createPrivateKeyIdentity } from "./signer.ts";
import { deriveLibp2pSecp256k1IdentityFromEvmKey } from "./relay-identity.ts";
import { attachAlephDomain, normalizeDomainName } from "./domain-link.ts";
import {
  attestAndUnlock,
  createConfidentialInstance,
  runAlephCli,
  type AlephCliRunner,
} from "./confidential-cli.ts";

const UCAN_STORE_CUSTOM_DOMAIN_MIN_ATTEMPTS = 120;

export interface DeployExecutorDependencies {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  tcpProbe?: (
    host: string,
    port: number,
    timeoutMs?: number,
  ) => Promise<{ ok: boolean | null; error?: string }>;
  signer?: MessageSigner;
  sender?: string;
  hasher?: MessageHasher;
  manifest?: RootfsManifest | null;
  log?: (message: string) => void;
  /** Runs the aleph CLI on the confidential path; tests replace it. */
  alephCli?: AlephCliRunner;
}

type AlephBalanceSnapshot = {
  balance?: unknown;
  credit_balance?: unknown;
  locked_amount?: unknown;
};

type DeploymentPlacementCandidate =
  | {
      strategy: "scheduler";
      label: string;
      crn: null;
      crns: CrnRecord[];
    }
  | {
      strategy: "manual";
      label: string;
      crn: CrnRecord;
      crns: CrnRecord[];
    };

async function cleanupFailedDeploymentForPlan(
  plan: DeployPlan,
  log: (message: string) => void,
  args: Parameters<typeof cleanupFailedDeployment>[0],
): Promise<void> {
  if (plan.preserveFailedDeployment) {
    log(
      `[deploy] preserving failed deployment ${args.instanceItemHash} for debugging; cleanup skipped: ${args.reason}`,
    );
    return;
  }

  await cleanupFailedDeployment(args);
}

function defaultHasher(payload: string): string {
  return createHash("sha256").update(payload).digest("hex");
}

function normalizeOrigin(value: string | null | undefined): string | null {
  const trimmed = String(value ?? "").trim().replace(/\/+$/u, "");
  return trimmed ? trimmed : null;
}

function originForDomain(domain: string): string | null {
  const normalized = normalizeDomainName(domain);
  return normalized ? `https://${normalized}` : null;
}

async function defaultTcpProbe(
  host: string,
  port: number,
  timeoutMs = 5000,
): Promise<{ ok: boolean; error?: string }> {
  return await new Promise((resolve) => {
    const socket = net.createConnection({ host, port: Number(port) });
    const finalize = (result: { ok: boolean; error?: string }) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finalize({ ok: true }));
    socket.once("timeout", () =>
      finalize({ ok: false, error: `timeout after ${timeoutMs}ms` }),
    );
    socket.once("error", (error) =>
      finalize({ ok: false, error: error.message }),
    );
  });
}

function diagnosticsFromInspection(
  result: DeploymentInspectionResult,
  plan: DeployPlan,
) {
  if (result.status === "processed") {
    return {
      state: "aleph-processed",
      timedOut: false,
      reason: "Deployment message processed by Aleph.",
    };
  }

  if (result.status === "rejected") {
    return {
      state: "aleph-rejected",
      timedOut: false,
      reason: result.rejectionReason ?? "Aleph rejected the deployment.",
    };
  }

  return {
    state: "aleph-processing-timeout",
    timedOut: true,
    reason: `Deployment remained ${result.status} after ${plan.waitAttempts} poll attempt(s).`,
  };
}

const RETRYABLE_ROOTFS_DEPENDENCY_ERROR_CODES = new Set([300, 301]);

function rootfsDependencyRetryLimit(plan: DeployPlan): number {
  return Math.max(1, Math.min(3, plan.maxCrnAttempts));
}

function isRetryableRootfsDependencyRejection(
  result: DeploymentInspectionResult,
  rootfsRef: string,
): boolean {
  if (result.status !== "rejected") return false;
  if (!RETRYABLE_ROOTFS_DEPENDENCY_ERROR_CODES.has(Number(result.errorCode))) {
    return false;
  }

  const referencedByDetails =
    result.details &&
    typeof result.details === "object" &&
    Array.isArray((result.details as { errors?: unknown }).errors) &&
    (result.details as { errors?: unknown[] }).errors?.includes(rootfsRef);
  const rootfsReference = result.references.find(
    (reference) => reference.itemHash === rootfsRef,
  );

  return Boolean(referencedByDetails || rootfsReference);
}

function mergeVerificationState(args: {
  inspection: DeploymentInspectionResult;
  runtime?: DeployOutputResult["runtime"];
}) {
  const runtimeState = args.runtime?.diagnostics?.state ?? null;
  return {
    ok: args.inspection.status === "processed",
    state: runtimeState ?? args.inspection.status,
    rejectionReason: args.inspection.rejectionReason,
    references: args.inspection.references,
  };
}

function describeBalanceSnapshot(snapshot: AlephBalanceSnapshot): string {
  return [
    `balance=${snapshot.balance ?? "-"}`,
    `credit_balance=${snapshot.credit_balance ?? "-"}`,
    `locked_amount=${snapshot.locked_amount ?? "-"}`,
  ].join(" ");
}

async function logBalancePreflight(args: {
  address: string;
  apiHost: string;
  fetch: typeof fetch;
  log: (message: string) => void;
}): Promise<void> {
  try {
    const response = await args.fetch(
      `${args.apiHost}/api/v0/addresses/${args.address}/balance`,
      { cache: "no-cache" },
    );
    if (!response.ok) {
      args.log(
        `[deploy] balance preflight lookup failed: status=${response.status}`,
      );
      return;
    }

    const snapshot = (await response.json()) as AlephBalanceSnapshot;
    args.log(
      `[deploy] preflight balance for ${args.address}: ${describeBalanceSnapshot(
        snapshot,
      )}`,
    );
  } catch (error) {
    args.log(
      `[deploy] balance preflight lookup failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function waitForUcanStoreCustomDomainHttps(args: {
  domain: string;
  fetch: typeof fetch;
  attempts: number;
  delayMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
}): Promise<{
  ok: boolean;
  url: string;
  status?: number;
  error?: string;
}> {
  const attempts = Math.max(
    args.attempts,
    UCAN_STORE_CUSTOM_DOMAIN_MIN_ATTEMPTS,
  );
  const domain = normalizeDomainName(args.domain);
  const url = `https://${domain}/.well-known/ucan-store.json`;
  let latest: {
    ok: boolean;
    url: string;
    status?: number;
    error?: string;
  } = {
    ok: false,
    url,
    error: "not attempted",
  };

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), args.timeoutMs);
    try {
      const response = await args.fetch(url, {
        cache: "no-cache",
        signal: controller.signal,
      });
      latest = {
        ok: response.ok,
        url,
        status: response.status,
        error: response.ok ? undefined : `HTTP ${response.status}`,
      };
    } catch (error) {
      latest = {
        ok: false,
        url,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timeout);
    }

    args.log(
      `[deploy] ucan-store custom domain HTTPS ${attempt + 1}/${attempts}: ok=${latest.ok} status=${latest.status ?? "-"} url=${url}${latest.error ? ` error=${latest.error}` : ""}`,
    );
    if (latest.ok) {
      break;
    }
    if (attempt < attempts - 1) {
      await args.sleep(args.delayMs);
    }
  }

  return latest;
}

async function deploymentPlacementsForPlan(
  plan: DeployPlan,
  fetchImpl: typeof fetch,
): Promise<DeploymentPlacementCandidate[]> {
  // A confidential instance must be pinned to a node that can protect it.
  if (plan.placementStrategy === "scheduler" && !plan.crnHash && !plan.confidential) {
    return [
      {
        strategy: "scheduler",
        label: "Aleph scheduler",
        crn: null,
        crns: [],
      },
    ];
  }

  const { crns: listedCrns, source } = await fetchCrnsWithSource({
    url: plan.crnListUrl,
    fetch: fetchImpl,
    preferAggregate: plan.crnSource === "aggregate",
    onDiagnostic: (message) => console.log(`[deploy] ${message}`),
  });
  console.log(`[deploy] CRN candidates: ${listedCrns.length} from ${source}`);
  let crns = listedCrns;
  if (plan.confidential) {
    // Neither source says whether a node runs SEV-SNP on a safe aleph-vm, so
    // each node is asked; unknown is refused (isConfidentialCrn).
    const probeFetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      fetchImpl(input, { ...init, signal: AbortSignal.timeout(8000) })) as typeof fetch;
    crns = filterDeployableCrns(
      await enrichCrnsWithTee(listedCrns, { fetch: probeFetch, concurrency: 16 }),
      { confidential: {} },
    );
    console.log(`[deploy] confidential: ${crns.length} SEV-SNP candidates`);
  }

  if (plan.crnHash) {
    const explicit = crns.find((crn) => crn.hash === plan.crnHash);
    return explicit
      ? [
          {
            strategy: "manual",
            label: explicit.name ?? explicit.hash,
            crn: explicit,
            crns,
          },
        ]
      : [];
  }

  const maxCrnAttempts = Math.max(1, plan.maxCrnAttempts);
  const ranked = await rankCandidateCrns(crns, {
    fetch: fetchImpl,
    preferredCountryCode: plan.preferredCountryCode,
    geoLimit: plan.geoCrnLimit,
  });

  // The aggregate carries no live status, so reachability has to be verified
  // here instead of being inherited from the polled list.
  const rankedCrns = (
    source === "aggregate"
      ? await filterReachableCrns(ranked, {
          fetch: fetchImpl,
          limit: maxCrnAttempts * 2,
          onDiagnostic: (message) => console.log(`[deploy] ${message}`),
        })
      : ranked
  ).slice(0, maxCrnAttempts);

  return rankedCrns.map((crn) => ({
    strategy: "manual",
    label: crn.name ?? crn.hash,
    crn,
    crns: rankedCrns,
  }));
}

function selectedCrnForRuntime(args: {
  runtime?: DeployOutputResult["runtime"] | null;
  fallbackCrn?: CrnRecord | null;
}): CrnRecord | null {
  const runtimeSelectedCrn = args.runtime?.selectedCrn ?? null;
  if (runtimeSelectedCrn) {
    return runtimeSelectedCrn;
  }

  const allocation = args.runtime?.allocation ?? null;
  if (allocation?.crnHash || allocation?.crnUrl) {
    return {
      hash: allocation.crnHash ?? "",
      name: allocation.crnUrl ?? "Aleph scheduler",
      address: allocation.crnUrl ?? undefined,
    };
  }

  return args.fallbackCrn ?? null;
}

function buildManifest(
  plan: DeployPlan,
  manifest: RootfsManifest | null | undefined,
): RootfsManifest {
  return (
    manifest ?? {
      version: "1.0",
      profile: plan.profile,
      rootfsItemHash: plan.rootfsItemHash,
      rootfsSizeMiB: plan.rootfsSizeMiB,
      rootfsInstallStrategy: "thin",
      requiredPortForwards: plan.requiredPorts,
      createdAt: new Date().toISOString(),
      notes: "Synthetic manifest assembled by the shared deploy executor.",
    }
  );
}

function supportsRelayBootstrapProfile(profile: string): boolean {
  return profile === "uc-go-peer" || profile === "orbitdb-relay";
}

function supportsGuestSetupProfile(profile: string): boolean {
  return (
    profile === "uc-go-peer" ||
    profile === "orbitdb-relay" ||
    profile === "ucan-store"
  );
}

function shouldWaitForProxyActivationBeforeConfigure(plan: DeployPlan): boolean {
  if (
    plan.profile === "uc-go-peer" ||
    plan.profile === "orbitdb-relay" ||
    plan.profile === "ucan-store"
  ) {
    return false;
  }

  return true;
}

// The instance of the attempt in flight: processed on Aleph, not yet handed
// back as a result and not yet forgotten. Anything that throws between those
// points (a failed /configure, a metadata timeout) would otherwise leave it
// running and paid for.
export interface DeployPhaseTiming {
  phase: string;
  ms: number;
  crn: string | null;
}

interface DeployCleanupState {
  activeItemHash: string | null;
  forget: ((itemHash: string, reason: string) => Promise<void>) | null;
}

export interface DeployVmSize {
  vcpus: number;
  memoryMiB: number;
  diskMiB: number;
}

export function formatDeployVmSize(size: DeployVmSize): string {
  return `${size.vcpus} vCPU, ${size.memoryMiB} MiB memory, ${size.diskMiB} MiB disk`;
}

/**
 * Every candidate node answered `insufficient_capacity`. A node decides this
 * on its own admission, not on the free memory and disk it publishes: on
 * 2026-12-18 two nodes with over 40 GiB of memory and about 700 GiB of disk
 * available refused 2 vCPU / 4096 MiB / 40960 MiB, and one of them took
 * 1 vCPU / 2048 MiB / 20480 MiB. So the size that was asked for is the one
 * thing the caller can change, and the message names it.
 */
export class DeployCapacityError extends Error {
  override readonly name = "DeployCapacityError";
  readonly size: DeployVmSize;
  readonly crns: string[];

  constructor(size: DeployVmSize, crns: string[]) {
    super(
      crns.length === 1
        ? `${crns[0]} has no room for a VM of ${formatDeployVmSize(size)} (${CAPACITY_ALLOCATION_FAILURE_CODE}).`
        : `None of the ${crns.length} candidate CRNs has room for a VM of ${formatDeployVmSize(size)} (${CAPACITY_ALLOCATION_FAILURE_CODE}): ${crns.join(", ")}.`,
    );
    this.size = size;
    this.crns = crns;
  }
}

type DeployRuntimeSnapshot = Awaited<ReturnType<typeof waitForVmRuntime>>;

/** ` allocation=…` for the runtime log line; empty for a node that publishes no allocation block. */
function allocationLogSuffix(
  runtime: Pick<DeployRuntimeSnapshot, "execution" | "diagnostics">,
): string {
  const allocation = runtime.execution?.allocation;
  if (!allocation?.state) return "";
  const failure = runtime.diagnostics?.allocationFailure;
  if (!failure) return ` allocation=${allocation.state}`;
  return ` allocation=${allocation.state} code=${failure.code}${
    failure.attempts != null ? ` attempts=${failure.attempts}` : ""
  }${failure.message ? ` message="${failure.message}"` : ""}`;
}

export async function executeDeployPlan(
  plan: DeployPlan,
  dependencies: DeployExecutorDependencies = {},
): Promise<DeployOutputResult> {
  const state: DeployCleanupState = { activeItemHash: null, forget: null };
  try {
    return await runDeployPlan(plan, dependencies, state);
  } catch (error) {
    if (state.activeItemHash && state.forget) {
      const reason = error instanceof Error ? error.message : String(error);
      (dependencies.log ?? console.log)(
        `[deploy] deployment ${state.activeItemHash} failed after it started; cleaning up: ${reason}`,
      );
      await state.forget(state.activeItemHash, `Deployment failed: ${reason}`.slice(0, 500)).catch(() => undefined);
    }
    throw error;
  }
}

async function runDeployPlan(
  plan: DeployPlan,
  dependencies: DeployExecutorDependencies,
  state: DeployCleanupState,
): Promise<DeployOutputResult> {
  const fetchImpl = dependencies.fetch ?? globalThis.fetch?.bind(globalThis);
  if (typeof fetchImpl !== "function") {
    throw new Error(
      "A fetch implementation is required to execute the shared deploy plan.",
    );
  }

  const hasher = dependencies.hasher ?? defaultHasher;
  const tcpProbe = dependencies.tcpProbe ?? defaultTcpProbe;
  const sleepImpl =
    dependencies.sleep ?? ((ms) => sleep(ms).then(() => undefined));
  const log = dependencies.log ?? ((message: string) => console.log(message));
  const alephCli = dependencies.alephCli ?? runAlephCli(plan.alephCli);
  // Publish, wait for and reconcile bootstrap posts in one channel: the one
  // readers use. Passing plan.channel to the wait alone made every deploy
  // with channel != the bootstrap default report "did not become visible".
  const bootstrapChannel = plan.bootstrapChannel || DEFAULT_ALEPH_BOOTSTRAP_CHANNEL;
  if (plan.confidential && !plan.luksPassphrase) {
    throw new Error(
      "A confidential deployment needs the LUKS passphrase of its encrypted rootfs (luks_passphrase).",
    );
  }
  const resolvedBootstrapPublisherPrivateKey =
    plan.bootstrapPublisherPrivateKey ||
    deriveBootstrapPublisherPrivateKey({
      sourcePrivateKey: plan.privateKey,
      profile: plan.profile,
    });
  const identity =
    dependencies.sender && dependencies.signer
      ? { address: dependencies.sender, signer: dependencies.signer }
      : await createPrivateKeyIdentity(plan.privateKey);
  const bootstrapPublisherIdentity = await createPrivateKeyIdentity(
    resolvedBootstrapPublisherPrivateKey,
  );
  const forgetDeployment = async (
    args: Parameters<typeof cleanupFailedDeployment>[0],
  ): Promise<void> => {
    await cleanupFailedDeploymentForPlan(plan, log, args);
    if (state.activeItemHash === args.instanceItemHash) {
      state.activeItemHash = null;
    }
  };
  // Aleph's "rejected" is not always its last word. On 2026-11-19 the daily
  // relay smoke saw every attempt rejected (error 6) within a second of the
  // broadcast, moved on to the next CRN each time, and left eight INSTANCE
  // messages that Aleph processed after all — running, charging credits, and
  // known to nothing: the hash of a rejected attempt was never kept. So a
  // rejected attempt is forgotten like any other failed one. When the
  // rejection was final, the FORGET finds nothing to remove; that costs
  // nothing, and cleanupFailedDeployment does not throw.
  const forgetRejectedAttempt = async (
    itemHash: string,
    rejectionReason: string | null | undefined,
  ): Promise<void> => {
    log(`[deploy] forgetting rejected attempt ${itemHash} in case Aleph processes it after all`);
    await forgetDeployment({
      sender: identity.address,
      instanceItemHash: itemHash,
      reason: `Rejected attempt: ${rejectionReason ?? "no reason given"}`.slice(0, 500),
      signer: identity.signer,
      hasher,
      fetch: fetchImpl,
      channel: plan.channel,
      apiHost: plan.apiHost,
    });
  };
  state.forget = (itemHash, reason) =>
    forgetDeployment({
      sender: identity.address,
      instanceItemHash: itemHash,
      reason,
      signer: identity.signer,
      hasher,
      fetch: fetchImpl,
      channel: plan.channel,
      apiHost: plan.apiHost,
    });
  const bootstrapOwnerIdentity = plan.bootstrapOwnerPrivateKey
    ? await createPrivateKeyIdentity(plan.bootstrapOwnerPrivateKey)
    : null;
  const isOrbitdbRelayProfile = plan.profile === "orbitdb-relay";
  // Preseeding the relay's libp2p identity is deliberately disabled.
  //
  // It made the peerId predictable before the VM booted, which let us publish
  // the bootstrap registration early — but only by sending the identity key
  // (and the bootstrap publisher key) to the guest's setup endpoint, which is
  // plain HTTP by design. Those secrets crossed the network in the clear on
  // every deployment, and the publisher key is derived deterministically from
  // the deploy wallet, so a single capture would compromise that publishing
  // identity for good.
  //
  // The guest generates both keys itself now, so nothing has to be sent. The
  // no-preseed path already existed as the fallback: a second /configure pass
  // signs the owner authorization against the guest's real reported metadata.
  // The runner never attested its own registration anyway — it passes no
  // relayProof — so no attestation is lost; the guest's refresh remains the
  // dual-key-attested source of truth.
  // Phase timestamps for benchmarking (timings_json): milliseconds since the
  // deploy started, with the node each attempt ran on.
  const startedAt = Date.now();
  const timings: DeployPhaseTiming[] = [];
  let timingCrn: string | null = null;
  const mark = (phase: string) => {
    timings.push({ phase, ms: Date.now() - startedAt, crn: timingCrn });
  };
  const placementCandidates = await deploymentPlacementsForPlan(plan, fetchImpl);
  mark("candidates");
  if (placementCandidates.length === 0) {
    throw new Error("No compatible CRN was available for deployment.");
  }

  log(`[deploy] profile=${plan.profile} sender=${identity.address}`);
  log(`[deploy] channel=${plan.channel} api_host=${plan.apiHost}`);
  await logBalancePreflight({
    address: identity.address,
    apiHost: plan.apiHost,
    fetch: fetchImpl,
    log,
  });
  if (
    placementCandidates.length === 1 &&
    placementCandidates[0]?.strategy === "scheduler"
  ) {
    log("[deploy] placement=Aleph scheduler (no pinned CRN requirement)");
  } else {
    log(
      `[deploy] placement=manual candidate CRNs=${placementCandidates
        .map((candidate) => {
          const crn = candidate.strategy === "manual" ? candidate.crn : null;
          if (!crn) return candidate.label;
          return `${crn.name ?? crn.hash}:${crn.hash}`;
        })
        .join(", ")}`,
    );
  }

  let lastError: Error | null = null;
  const vmSize: DeployVmSize = {
    vcpus: plan.vcpus,
    memoryMiB: plan.memoryMiB,
    diskMiB: plan.rootfsSizeMiB,
  };
  // The candidates whose node answered `insufficient_capacity`, by label.
  const noRoom: string[] = [];

  for (const [candidateIndex, placement] of placementCandidates.entries()) {
    const candidateCrn = placement.crn;
    // The guest takes its configuration only from whoever holds this secret;
    // the INSTANCE message carries just its digest, next to the SSH key.
    const setupSecret = createSetupSecret();
    const instanceSshPublicKey = appendSetupMarkerToSshPublicKey(
      plan.sshPublicKey,
      identity.address,
      await setupSecretDigest(setupSecret),
    );
    const placementLabel = placement.label;
    timingCrn = candidateCrn?.hash ?? null;
    log(
      placement.strategy === "scheduler"
        ? `[deploy] attempting scheduler placement ${candidateIndex + 1}/${placementCandidates.length}`
        : `[deploy] attempting CRN ${candidateIndex + 1}/${placementCandidates.length}: ${placementLabel} (${placement.crn.hash})`,
    );
    const placementAttemptLimit = rootfsDependencyRetryLimit(plan);
    let deployment: Awaited<ReturnType<typeof deployInstance>> | null = null;
    let inspection: DeploymentInspectionResult | null = null;

    for (
      let placementAttempt = 1;
      placementAttempt <= placementAttemptLimit;
      placementAttempt += 1
    ) {
      if (plan.confidential) {
        if (!candidateCrn) {
          throw new Error("A confidential deployment needs a pinned SEV-SNP node.");
        }
        const itemHash = await createConfidentialInstance({
          run: alephCli,
          privateKey: plan.privateKey,
          name: plan.name,
          rootfsItemHash: plan.rootfsItemHash,
          rootfsSizeMiB: plan.rootfsSizeMiB,
          vcpus: plan.vcpus,
          memoryMiB: plan.memoryMiB,
          crnHash: candidateCrn.hash,
          sshPublicKey: plan.sshPublicKey,
          channel: plan.channel,
        });
        deployment = { itemHash, status: "unknown" };
        mark("created");
        log(
          `[deploy] created confidential INSTANCE ${itemHash} via ${placementLabel} (aleph CLI, measured launch)`,
        );
      } else {
      const content = createInstanceContent({
        address: identity.address,
        name: plan.name,
        sshPublicKey: instanceSshPublicKey,
        rootfsItemHash: plan.rootfsItemHash,
        rootfsSizeMiB: plan.rootfsSizeMiB,
        vcpus: plan.vcpus,
        memoryMiB: plan.memoryMiB,
        seconds: plan.seconds,
        rootfsVersion: plan.rootfsVersion || "custom-rootfs",
        crnHash: candidateCrn?.hash,
        deployer: "relay-button",
      });

      deployment = await deployInstance({
        sender: identity.address,
        content,
        hasher,
        signer: identity.signer,
        fetch: fetchImpl,
        apiHost: plan.apiHost,
        channel: plan.channel,
        sync: true,
        broadcastAttempts: 5,
        broadcastRetryDelayMs: Math.max(1000, plan.waitDelayMs),
        broadcastSleep: sleepImpl,
      });

      log(
        `[deploy] broadcasted INSTANCE message ${deployment.itemHash} via ${placementLabel}`,
      );
      mark("created");
      }

      inspection = await waitForDeploymentResult(deployment.itemHash, {
        rootfsRef: plan.rootfsItemHash,
        apiHost: plan.apiHost,
        fetch: fetchImpl,
        attempts: plan.waitAttempts,
        delayMs: plan.waitDelayMs,
        sleep: sleepImpl,
        onAttempt: (result, attempt, attempts) => {
          log(
            `[deploy] Aleph processing ${attempt}/${attempts} for ${deployment?.itemHash}: status=${result.status}${
              result.rejectionReason ? ` reason=${result.rejectionReason}` : ""
            }`,
          );
        },
      });

      if (
        placementAttempt < placementAttemptLimit &&
        isRetryableRootfsDependencyRejection(inspection, plan.rootfsItemHash)
      ) {
        if (inspection.details) {
          log(
            `[deploy] raw rejection details for ${deployment.itemHash}: ${JSON.stringify(
              inspection.details,
            )}`,
          );
        }
        log(
          `[deploy] ${placementLabel} rejected ${deployment.itemHash} because the rootfs STORE is not visible to the VM processor yet; retrying instance broadcast ${placementAttempt + 1}/${placementAttemptLimit}`,
        );
        await forgetRejectedAttempt(deployment.itemHash, inspection.rejectionReason);
        await sleepImpl(plan.waitDelayMs);
        continue;
      }

      break;
    }

    if (!deployment || !inspection) {
      throw new Error(`Deployment via ${placementLabel} did not start.`);
    }

    if (inspection.status === "rejected") {
      if (inspection.details) {
        log(
          `[deploy] raw rejection details for ${deployment.itemHash}: ${JSON.stringify(
            inspection.details,
          )}`,
        );
      }
      log(
        `[deploy] placement ${placementLabel} rejected deployment ${deployment.itemHash}: ${
          inspection.rejectionReason ?? "no additional reason"
        }`,
      );
      lastError = new Error(
        `Deployment via ${placementLabel} was rejected: ${inspection.rejectionReason ?? "no additional rejection reason from Aleph"}.`,
      );
      await forgetRejectedAttempt(deployment.itemHash, inspection.rejectionReason);
      continue;
    }

    if (inspection.status !== "processed") {
      log(
        `[deploy] deployment ${deployment.itemHash} via ${placementLabel} did not become processed; cleaning up`,
      );
      await forgetDeployment({
        sender: identity.address,
        instanceItemHash: deployment.itemHash,
        reason: `Deployment message stayed ${inspection.status}`,
        signer: identity.signer,
        hasher,
        fetch: fetchImpl,
        channel: plan.channel,
        apiHost: plan.apiHost,
      });
      lastError = new Error(
        `Deployment message ${deployment.itemHash} via ${placementLabel} stayed ${inspection.status} without becoming processed.`,
      );
      continue;
    }

    state.activeItemHash = deployment.itemHash;
    mark("processed");
    let portForwarding: DeployOutputResult["portForwarding"] = null;
    let instanceDomain: DeployOutputResult["instanceDomain"] = null;
    const attachInstanceCustomDomain = async () => {
      if (!plan.instanceCustomDomain) {
        return null;
      }
      if (instanceDomain) {
        return instanceDomain;
      }
      log(
        `[deploy] linking Aleph instance custom domain ${plan.instanceCustomDomain} to ${deployment.itemHash}`,
      );
      const attachedDomain = await attachAlephDomain({
        sender: identity.address,
        domain: plan.instanceCustomDomain,
        itemHash: deployment.itemHash,
        kind: "instance",
        signer: identity.signer,
        hasher,
        fetch: fetchImpl,
        apiHost: plan.apiHost,
        updatedAt: Date.now() / 1000,
      });
      instanceDomain = {
        domain: attachedDomain.domain,
        url: `https://${attachedDomain.domain}`,
        itemHash: attachedDomain.itemHash,
        aggregateItemHash: attachedDomain.aggregateItemHash,
        aggregateStatus: attachedDomain.aggregateStatus,
        httpStatus: attachedDomain.httpStatus,
      };
      log(
        `[deploy] linked Aleph instance custom domain ${attachedDomain.domain}: status=${attachedDomain.aggregateStatus} aggregate=${attachedDomain.aggregateItemHash}`,
      );
      return instanceDomain;
    };

    if (plan.publishPortForwards && plan.requiredPorts.length > 0) {
      log(
        `[deploy] publishing required port-forward aggregate for ${deployment.itemHash}`,
      );
      const aggregate = await ensureInstancePortForwards({
        sender: identity.address,
        instanceItemHash: deployment.itemHash,
        manifest: buildManifest(plan, dependencies.manifest),
        signer: identity.signer,
        hasher,
        fetch: fetchImpl,
        channel: plan.channel,
        apiHost: plan.apiHost,
        sync: true,
      });

      portForwarding = {
        aggregateItemHash: aggregate.aggregateItemHash,
        aggregateStatus: aggregate.aggregateStatus,
      };
      log(
        `[deploy] port-forward aggregate published: item_hash=${aggregate.aggregateItemHash} status=${aggregate.aggregateStatus}`,
      );
    }

    if (candidateCrn?.address) {
      log(`[deploy] notifying CRN allocation endpoint ${candidateCrn.address}`);
      await notifyCrnAllocationWithRetry({
        crnUrl: candidateCrn.address,
        itemHash: deployment.itemHash,
        fetch: fetchImpl,
      }).catch(() => null);
    }

    if (plan.confidential && candidateCrn) {
      try {
        await attestAndUnlock({
          run: alephCli,
          privateKey: plan.privateKey,
          itemHash: deployment.itemHash,
          crnHash: candidateCrn.hash,
          luksPassphrase: plan.luksPassphrase,
          attempts: 12,
          delayMs: 15_000,
          sleep: sleepImpl,
          log: (message: string) => {
            if (message.startsWith("[deploy] attested ")) mark("attested");
            if (message.startsWith("[deploy] unlocked ")) mark("unlocked");
            log(message);
          },
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        log(`[deploy] confidential start via ${placementLabel} failed: ${reason}`);
        await forgetDeployment({
          sender: identity.address,
          instanceItemHash: deployment.itemHash,
          reason: "Confidential attestation or unlock failed",
          signer: identity.signer,
          hasher,
          fetch: fetchImpl,
          channel: plan.channel,
          apiHost: plan.apiHost,
        });
        lastError = new Error(`Confidential start via ${placementLabel} failed: ${reason}`);
        continue;
      }
    }

    log(
      `[deploy] waiting for runtime networking via ${placementLabel}`,
    );
    let runtime = await waitForVmRuntime({
      itemHash: deployment.itemHash,
      fetch: fetchImpl,
      crnHash: candidateCrn?.hash,
      crns: placement.crns,
      crnListUrl: plan.crnListUrl,
      requirePublicGuestIpv6ForProxy: plan.enableCaddyProxy === true,
      attempts: plan.runtimeAttempts,
      delayMs: plan.runtimeDelayMs,
      sleep: sleepImpl,
      onAttempt: (runtimeAttempt, attempt, attempts) => {
        log(
          `[deploy] runtime ${attempt}/${attempts} for ${deployment.itemHash}: state=${
            runtimeAttempt.diagnostics?.state ?? "unknown"
          } host=${runtimeAttempt.hostIpv4 ?? "-"} mapped_ports=${
            Object.keys(runtimeAttempt.mappedPorts ?? {}).length
          }${allocationLogSuffix(runtimeAttempt)}`,
        );
      },
    }).catch(() => null);
    if (runtime) mark("runtime");

    const runtimeMetadata: NonNullable<DeployOutputResult["runtime"]> = runtime
      ? {
          allocation: runtime.allocation,
          hostIpv4: runtime.hostIpv4,
          ipv6: runtime.ipv6,
          proxyUrl: runtime.proxyUrl,
          sshCommand: runtime.sshCommand,
          setupHealth: null,
          mappedPorts: runtime.mappedPorts,
          diagnostics: runtime.diagnostics,
          selectedCrn: selectedCrnForRuntime({
            runtime,
            fallbackCrn: candidateCrn,
          }),
        }
      : {
          allocation: null,
          hostIpv4: null,
          ipv6: null,
          proxyUrl: null,
          sshCommand: null,
          setupHealth: null,
          mappedPorts: {},
          diagnostics: diagnosticsFromInspection(inspection, plan),
          selectedCrn: candidateCrn,
        };

    if (runtime?.diagnostics?.state !== "ready") {
      // What the node itself said about the start, when it said anything:
      // without it a full node reads as one that is merely slow.
      const allocationFailure =
        runtime?.diagnostics?.state === "allocation-failed"
          ? (runtime.diagnostics.allocationFailure ?? null)
          : null;
      const nodeSaid = allocationFailure
        ? `${allocationFailure.code}${allocationFailure.message ? ` (${allocationFailure.message})` : ""}`
        : "";
      log(
        allocationFailure
          ? `[deploy] ${placementLabel} did not start ${deployment.itemHash}: ${nodeSaid}; cleaning up`
          : `[deploy] processed deployment ${deployment.itemHash} never exposed usable runtime networking via ${placementLabel}; cleaning up`,
      );
      await forgetDeployment({
        sender: identity.address,
        instanceItemHash: deployment.itemHash,
        reason: allocationFailure
          ? `CRN did not start the instance: ${nodeSaid}`.slice(0, 500)
          : `Processed deployment never exposed runtime networking${runtime?.diagnostics?.state ? ` (${runtime.diagnostics.state})` : ""}`,
        signer: identity.signer,
        hasher,
        fetch: fetchImpl,
        channel: plan.channel,
        apiHost: plan.apiHost,
      });
      if (allocationFailure?.code === CAPACITY_ALLOCATION_FAILURE_CODE) {
        noRoom.push(placementLabel);
      }
      lastError = new Error(
        allocationFailure
          ? `Deployment ${deployment.itemHash} via ${placementLabel} was processed, but the node did not start it: ${nodeSaid}.`
          : `Deployment ${deployment.itemHash} via ${placementLabel} was processed but did not expose runtime networking in time.${runtime?.diagnostics?.reason ? ` ${runtime.diagnostics.reason}` : ""}`,
      );
      continue;
    }

    let configuration: DeployOutputResult["configuration"] = null;
    let verification: DeployOutputResult["verification"] = null;

    if (
      runtime.hostIpv4 &&
      plan.autoConfigure !== false &&
      supportsGuestSetupProfile(plan.profile)
    ) {
      const mappedPorts = runtime.mappedPorts ?? {};
      const setupPort = mappedPorts["80"]?.host ?? null;
      let proxyUrl = plan.enableCaddyProxy ? (runtime.proxyUrl ?? null) : null;

      if (
        plan.enableCaddyProxy &&
        proxyUrl &&
        runtime.webAccess?.active !== true &&
        shouldWaitForProxyActivationBeforeConfigure(plan)
      ) {
        log(
          `[deploy] proxy URL reserved but not active yet for ${deployment.itemHash}; waiting before guest configure`,
        );
        let latestRuntime = runtime;
        for (let attempt = 0; attempt < plan.setupAttempts; attempt += 1) {
          if (latestRuntime.webAccess?.active === true) {
            break;
          }
          await sleepImpl(plan.setupDelayMs);
          latestRuntime = await fetchVmRuntime({
            itemHash: deployment.itemHash,
            fetch: fetchImpl,
            crnHash: candidateCrn?.hash,
            crns: placement.crns,
            crnListUrl: plan.crnListUrl,
          }).catch(() => latestRuntime);
          log(
            `[deploy] proxy activation ${attempt + 1}/${plan.setupAttempts}: active=${
              latestRuntime.webAccess?.active === true
            } proxy=${latestRuntime.proxyUrl ?? "-"}`,
          );
        }
        runtime = latestRuntime;
        runtimeMetadata.allocation = runtime.allocation;
        runtimeMetadata.hostIpv4 = runtime.hostIpv4;
        runtimeMetadata.ipv6 = runtime.ipv6;
        runtimeMetadata.proxyUrl = runtime.proxyUrl;
        runtimeMetadata.sshCommand = runtime.sshCommand;
        runtimeMetadata.mappedPorts = runtime.mappedPorts;
        runtimeMetadata.diagnostics = runtime.diagnostics;
        runtimeMetadata.selectedCrn = selectedCrnForRuntime({
          runtime,
          fallbackCrn: candidateCrn,
        });
        proxyUrl = runtime.proxyUrl ?? proxyUrl;
        if (runtime.webAccess?.active !== true) {
          log(
            `[deploy] proxy URL still inactive for ${deployment.itemHash}; configuring guest Caddy with reserved proxy URL and verifying it directly`,
          );
        }
      }

      if (plan.profile === "ucan-store" && plan.instanceCustomDomain) {
        await attachInstanceCustomDomain();
      }

      if (setupPort && runtime.hostIpv4) {
        log(
          `[deploy] waiting for temporary setup endpoint on http://${runtime.hostIpv4}:${setupPort}/health`,
        );
        const setupHealth = await waitForSetupEndpoint({
          hostIpv4: runtime.hostIpv4,
          setupPort,
          fetch: fetchImpl,
          attempts: plan.setupAttempts,
          delayMs: plan.setupDelayMs,
          httpTimeoutMs: plan.httpTimeoutMs,
          sleep: sleepImpl,
          onAttempt: (result, attempt, attempts) => {
            log(
              `[deploy] setup endpoint ${attempt}/${attempts}: ok=${result.ok} status=${
                result.status ?? "-"
              } error=${result.error ?? "-"}`,
            );
          },
        });

        runtimeMetadata.setupHealth = setupHealth;
        if (setupHealth.ok) mark("setup_endpoint");
        if (!setupHealth.ok) {
          log(
            `[deploy] setup endpoint never became reachable; cleaning up ${deployment.itemHash}`,
          );
          await forgetDeployment({
            sender: identity.address,
            instanceItemHash: deployment.itemHash,
            reason: "Temporary setup endpoint never became reachable",
            signer: identity.signer,
            hasher,
            fetch: fetchImpl,
            channel: plan.channel,
            apiHost: plan.apiHost,
          });
          lastError = new Error(
            `Temporary setup endpoint did not become reachable at http://${runtime.hostIpv4}:${setupPort}/health.`,
          );
          continue;
        }

        if (isOrbitdbRelayProfile) {
          const orbitdbTcpPort = mappedPorts["9091"]?.host ?? null;
          // No fallback to 443: that port is Caddy's, and standing in for the
          // WebSocket listener made the relay announce three addresses on it
          // that nothing answers. 9092 or nothing.
          const orbitdbWsPort = mappedPorts["9092"]?.host ?? null;
          if (!orbitdbTcpPort || !orbitdbWsPort) {
            const missing = [
              orbitdbTcpPort ? null : "9091 (libp2p TCP)",
              orbitdbWsPort ? null : "9092 (libp2p WebSocket)",
            ].filter(Boolean);
            log(
              `[deploy] orbitdb relay runtime has no mapped host port for ${missing.join(" and ")}; cleaning up ${deployment.itemHash}`,
            );
            await forgetDeployment({
              sender: identity.address,
              instanceItemHash: deployment.itemHash,
              reason: "OrbitDB relay runtime missing mapped TCP/WS ports",
              signer: identity.signer,
              hasher,
              fetch: fetchImpl,
              channel: plan.channel,
              apiHost: plan.apiHost,
            });
            lastError = new Error(
              "OrbitDB relay runtime did not expose the required mapped TCP/WS ports in time.",
            );
            continue;
          }
        }
        if (
          plan.profile === "ucan-store" &&
          !String(runtime.proxyUrl ?? proxyUrl ?? "").trim()
        ) {
          log(
            `[deploy] ucan-store runtime is missing a proxy URL; cleaning up ${deployment.itemHash}`,
          );
          await forgetDeployment({
            sender: identity.address,
            instanceItemHash: deployment.itemHash,
            reason: "ucan-store runtime missing proxy URL",
            signer: identity.signer,
            hasher,
            fetch: fetchImpl,
            channel: plan.channel,
            apiHost: plan.apiHost,
          });
          lastError = new Error(
            "ucan-store runtime did not expose a proxy URL for public service wiring in time.",
          );
          continue;
        }

        log(`[deploy] calling guest /configure for ${deployment.itemHash}`);
        const registrationId = createRelayBootstrapRegistrationId(
          plan.profile,
          plan.name,
          deployment.itemHash,
        );
        const publisherAddress =
          bootstrapPublisherIdentity?.address ?? identity.address;
        // Cannot be precomputed any more: an owner authorization commits to a
        // specific peerId, and the guest generates its own identity now, so
        // the peerId is only known once the guest reports its metadata. It is
        // signed below, against the real values, and pushed in a second pass.
        const precomputedOwnerAuthorization = undefined;
        const ucanStoreProxyUrl = runtime.proxyUrl ?? proxyUrl ?? null;
        const ucanStorePublicOrigin =
          normalizeOrigin(plan.ucanStoreBootstrapPackage?.serviceOrigin) ??
          originForDomain(plan.instanceCustomDomain) ??
          normalizeOrigin(ucanStoreProxyUrl);
        const configureResult =
          isOrbitdbRelayProfile
            ? await configureOrbitdbRelaySetup({
                hostIpv4: runtime.hostIpv4,
                publicIpv6: runtime.ipv6,
                setupPort,
                tcpPort: mappedPorts["9091"]?.host ?? 0,
                wsPort:
                  mappedPorts["9092"]?.host ?? 0,
                proxyUrl,
                metricsPort: mappedPorts["9090"]?.host ?? null,
                metricsHttpsPort: mappedPorts["443"]?.host ?? null,
                webrtcPort: mappedPorts["9093"]?.host ?? null,
                quicPort: mappedPorts["9094"]?.host ?? null,
                // No key material: this endpoint is plain HTTP. The guest
                // generates its own bootstrap publisher key and libp2p
                // identity.
                bootstrapOwnerAuthorizationBase64: precomputedOwnerAuthorization
                  ? Buffer.from(
                      JSON.stringify(precomputedOwnerAuthorization),
                      "utf8",
                    ).toString("base64")
                  : null,
                // With the instance hash, as the uc-go-peer branch and the
                // second pass below use it: consumers such as paperless-anywhere
                // match registrations by the hash at the end.
                bootstrapRegistrationId: registrationId,
                announcePublicIpv6: plan.announcePublicIpv6,
                setupSecret,
                fetch: fetchImpl,
                timeoutMs: plan.configureTimeoutMs,
              })
            : plan.profile === "ucan-store"
              ? await configureUcanStore({
                  hostIpv4: runtime.hostIpv4,
                  publicIpv6: runtime.ipv6,
                  setupPort,
                  proxyUrl: ucanStoreProxyUrl,
                  webauthnOrigin: ucanStorePublicOrigin,
                  serviceDid:
                    plan.ucanStoreBootstrapPackage?.serviceDid ?? null,
                  serviceOrigin: ucanStorePublicOrigin,
                  publicStorageOrigin: ucanStorePublicOrigin,
                  adminDid: plan.adminDid ?? null,
                  adminApiToken: plan.ucanStoreAdminApiToken ?? null,
                  bootstrapPackage: plan.ucanStoreBootstrapPackage ?? null,
                  fetch: fetchImpl,
                  timeoutMs: plan.configureTimeoutMs,
                })
            : await configureUcGoPeer({
                hostIpv4: runtime.hostIpv4,
                publicIpv6: runtime.ipv6,
                setupPort,
                tcpPort: mappedPorts["9095"]?.host ?? null,
                wsPort:
                  mappedPorts["9097"]?.host ??
                  mappedPorts["9095"]?.host ??
                  null,
                udpPort:
                  mappedPorts["9095"]?.udp === true
                    ? (mappedPorts["9095"]?.host ?? null)
                    : null,
                quicPort:
                  mappedPorts["9095"]?.udp === true
                    ? (mappedPorts["9095"]?.host ?? null)
                    : null,
                webrtcPort:
                  mappedPorts["9095"]?.udp === true
                    ? (mappedPorts["9095"]?.host ?? null)
                    : null,
                proxyUrl,
                // No key material: this endpoint is plain HTTP. The guest
                // generates its own bootstrap publisher key and libp2p
                // identity.
                bootstrapOwnerAuthorizationBase64: precomputedOwnerAuthorization
                  ? Buffer.from(
                      JSON.stringify(precomputedOwnerAuthorization),
                      "utf8",
                    ).toString("base64")
                  : null,
                bootstrapRegistrationId: registrationId,
                setupSecret,
                fetch: fetchImpl,
                timeoutMs: plan.configureTimeoutMs,
              });

        mark("configured");
        log(`[deploy] polling guest /metadata until ready`);
        // With an owner key, the authorization can only be signed once the
        // guest reports its peer ID and publisher address, and it goes to the
        // guest through the same setup server. A plain GET /metadata shuts
        // that server down, so ask it to stay open and close it below.
        const keepSetupOpen =
          isOrbitdbRelayProfile && bootstrapOwnerIdentity != null;
        const metadataResult = await fetchUcGoPeerMetadata({
          hostIpv4: runtime.hostIpv4,
          setupPort,
          ...(keepSetupOpen
            ? {
                metadataUrl: `http://${runtime.hostIpv4}:${setupPort}/metadata?keep_open=1`,
              }
            : {}),
          fetch: fetchImpl,
          attempts: plan.metadataAttempts,
          delayMs: plan.metadataDelayMs,
          timeoutMs: plan.metadataTimeoutMs,
          sleep: sleepImpl,
          isReady: ({ payload, ok }) => {
            if (!ok || !payload || typeof payload !== "object") return false;
            const metadata =
              (payload as { metadata?: unknown }).metadata &&
              typeof (payload as { metadata?: unknown }).metadata === "object"
                ? ((payload as { metadata: Record<string, unknown> }).metadata)
                : null;
            if (plan.profile === "ucan-store") {
              const pwaEnv =
                metadata?.pwa_env && typeof metadata.pwa_env === "object"
                  ? (metadata.pwa_env as Record<string, unknown>)
                  : null;
              return Boolean(
                typeof metadata?.upload_service_did === "string" &&
                  metadata.upload_service_did.length > 0 &&
                  typeof pwaEnv?.VITE_UPLOAD_SERVICE_URL === "string" &&
                  pwaEnv.VITE_UPLOAD_SERVICE_URL.length > 0,
              );
            }
            return Boolean(
              typeof metadata?.peer_id === "string" &&
                Array.isArray(metadata?.probe_multiaddrs) &&
                metadata.probe_multiaddrs.some(
                  (entry) => typeof entry === "string" && entry.length > 0,
                ),
            );
          },
          onAttempt: ({ ready, attempt, attempts, status, requestUrl, error }) => {
            log(
              `[deploy] guest metadata ${attempt}/${attempts}: ready=${ready} status=${status ?? "-"} url=${requestUrl}${error ? ` error=${error}` : ""}`,
            );
          },
        });

        configuration = {
          ...(configureResult && typeof configureResult === "object"
            ? (configureResult as Record<string, unknown>)
            : {}),
          metadata:
            metadataResult && typeof metadataResult === "object"
              ? (((metadataResult as { metadata?: unknown }).metadata ??
                  null) as DeployConfigurationResult["metadata"])
              : null,
        };

        if (plan.verifyReachability !== false) {
          let latestVerification: DeployOutputResult["verification"] = null;
          for (let attempt = 0; attempt < plan.verifyAttempts; attempt += 1) {
            log(
              `[deploy] reachability verification ${attempt + 1}/${plan.verifyAttempts}`,
            );
            latestVerification =
              plan.profile === "ucan-store"
                ? await verifyUcGoPeerReachability({
                    hostIpv4: runtime.hostIpv4,
                    mappedPorts,
                    proxyUrl:
                      runtime.webAccess?.active === true
                        ? (runtime.proxyUrl ?? proxyUrl)
                        : null,
                    verifyProxyHttp: runtime.webAccess?.active === true,
                    skipInternalPorts: ["80"],
                    tcpTimeoutMs: plan.tcpTimeoutMs,
                    httpTimeoutMs: plan.httpTimeoutMs,
                    fetch: fetchImpl,
                    tcpProbe,
                  })
                : await verifyUcGoPeerReachability({
                    hostIpv4: runtime.hostIpv4,
                    mappedPorts,
                    proxyUrl,
                    verifyProxyHttp: !plan.enableCaddyProxy,
                    skipInternalPorts: plan.enableCaddyProxy ? ["80"] : ["80", "443"],
                    tcpTimeoutMs: plan.tcpTimeoutMs,
                    httpTimeoutMs: plan.httpTimeoutMs,
                    fetch: fetchImpl,
                    tcpProbe,
                  });
            if (latestVerification?.ok) {
              log(`[deploy] reachability verification succeeded`);
              mark("verified");
              break;
            }
            if (attempt < plan.verifyAttempts - 1) {
              log(
                `[deploy] reachability verification not ready yet; sleeping ${plan.verifyDelayMs}ms`,
              );
              await sleepImpl(plan.verifyDelayMs);
            }
          }
          verification = latestVerification;
        }

        if (
          plan.profile === "ucan-store" &&
          plan.instanceCustomDomain &&
          plan.verifyReachability !== false
        ) {
          const customDomainVerification =
            await waitForUcanStoreCustomDomainHttps({
              domain: plan.instanceCustomDomain,
              fetch: fetchImpl,
              attempts: plan.verifyAttempts,
              delayMs: plan.verifyDelayMs,
              timeoutMs: plan.httpTimeoutMs,
              sleep: sleepImpl,
              log,
            });
          const existingVerification =
            verification && typeof verification === "object"
              ? verification
              : { ok: true };
          const existingChecks =
            existingVerification.checks &&
            typeof existingVerification.checks === "object"
              ? (existingVerification.checks as Record<string, unknown>)
              : {};
          verification = {
            ...existingVerification,
            ok:
              existingVerification.ok !== false &&
              customDomainVerification.ok,
            checks: {
              ...existingChecks,
              "https:instance-custom-domain": customDomainVerification,
            },
          };

          if (!customDomainVerification.ok) {
            log(
              `[deploy] ucan-store custom domain HTTPS verification failed for ${deployment.itemHash}; cleaning up`,
            );
            await forgetDeployment({
              sender: identity.address,
              instanceItemHash: deployment.itemHash,
              reason: `ucan-store custom domain HTTPS verification failed for ${customDomainVerification.url}`,
              signer: identity.signer,
              hasher,
              fetch: fetchImpl,
              channel: plan.channel,
              apiHost: plan.apiHost,
            });
            lastError = new Error(
              `ucan-store custom domain HTTPS verification failed for ${customDomainVerification.url}: ${
                customDomainVerification.error ??
                customDomainVerification.status ??
                "not reachable"
              }.`,
            );
            continue;
          }
        }

        const metadata = configuration?.metadata ?? null;
        // The peerId-match assertion that used to sit here compared the guest
        // against a preseeded identity. With the guest generating its own,
        // there is nothing to compare — the reported peerId *is* the source of
        // truth, and it is what the registration and authorization now use.
        if (
          metadata?.peer_id &&
          Array.isArray(metadata.probe_multiaddrs) &&
          metadata.probe_multiaddrs.length > 0 &&
          (plan.verifyReachability === false || verification?.ok !== false)
        ) {
          try {
            log(`[deploy] publishing relay bootstrap registration to Aleph`);
            // The guest owns the key it signs its own registrations with, so
            // the authorization has to name the guest's publisher address —
            // otherwise the relayProof the guest attaches on refresh would not
            // match what the owner authorized. Older images that do not report
            // it fall back to the deployer-derived address.
            const attestedPublisherAddress =
              typeof metadata?.bootstrap_publisher_address === "string" &&
              metadata.bootstrap_publisher_address.trim()
                ? metadata.bootstrap_publisher_address.trim()
                : publisherAddress;
            const ownerAuthorization =
              precomputedOwnerAuthorization ??
              (bootstrapOwnerIdentity != null
                ? await signRelayBootstrapAuthorization({
                    ownerAddress: bootstrapOwnerIdentity.address,
                    publisherAddress: attestedPublisherAddress,
                    peerId: metadata.peer_id,
                    registrationId,
                    profile: plan.profile,
                    version: plan.rootfsVersion || "custom-rootfs",
                    issuedAt: Date.now(),
                    signer: bootstrapOwnerIdentity.signer,
                  })
                : undefined);
            const publication = await publishRelayBootstrapRegistration({
              sender: publisherAddress,
              signer: bootstrapPublisherIdentity?.signer ?? identity.signer,
              hasher,
              fetch: fetchImpl,
              apiHost: plan.apiHost,
              channel: bootstrapChannel,
              peerId: metadata.peer_id,
              multiaddrs: metadata.probe_multiaddrs,
              browserMultiaddrs: metadata.browser_bootstrap_multiaddrs,
              ownerAddress: bootstrapOwnerIdentity?.address,
              publisherAddress: attestedPublisherAddress,
              ownerAuthorization,
              publisherSigner:
                bootstrapPublisherIdentity?.signer ?? undefined,
              registrationId,
              forgetPrevious: true,
              profile: plan.profile,
              version: plan.rootfsVersion || "custom-rootfs",
              sync: true,
            });
            const visibleRegistration = await waitForRelayBootstrapRegistration({
              sender: publisherAddress,
              registrationId,
              peerId: metadata.peer_id,
              fetch: fetchImpl,
              apiHost: plan.apiHost,
              channel: bootstrapChannel,
              attempts: 12,
              delayMs: 2500,
              sleep: sleepImpl,
            });
            // Aleph's post index can lag well past this wait (2026-11-15: the
            // post landed, the wait still missed it). Throwing here skipped
            // persisting the owner authorization below, so the guest's own
            // refresh posts named no owner and apps that trust relays by
            // owner never found the relay. The post was sent; go on.
            if (!visibleRegistration) {
              log(
                "[deploy] relay bootstrap registration not visible on Aleph yet; continuing so the guest still gets the owner authorization",
              );
            }
            const reconcileResult =
              await reconcileOwnerRelayBootstrapRegistrations({
                instanceOwnerAddress: identity.address,
                sender: publisherAddress,
                signer: bootstrapPublisherIdentity?.signer ?? identity.signer,
                hasher,
                fetch: fetchImpl,
                apiHost: plan.apiHost,
                channel: bootstrapChannel,
                profile: plan.profile,
                ownerAddress: bootstrapOwnerIdentity?.address,
                ownerSigner: bootstrapOwnerIdentity?.signer,
                publisherAddress,
                publisherSigner:
                  bootstrapPublisherIdentity?.signer ?? undefined,
                crns: placement.crns,
                crnListUrl: plan.crnListUrl,
                current: {
                  itemHash: deployment.itemHash,
                  registrationId,
                  peerId: metadata.peer_id,
                  probeMultiaddrs: metadata.probe_multiaddrs,
                  browserBootstrapMultiaddrs:
                    metadata.browser_bootstrap_multiaddrs,
                },
              });
            if (reconcileResult.errors.length > 0) {
              log(
                `[deploy] owner relay bootstrap reconcile completed with ${reconcileResult.errors.length} warning(s): ${JSON.stringify(
                  reconcileResult.errors,
                )}`,
              );
            }
            // Always runs now, and for every relay profile: the authorization
            // commits to the guest's real peerId, so it can only be signed
            // after the guest reports metadata. It used to be precomputed from
            // a preseeded identity and sent in the first configure call, which
            // is exactly what required shipping the identity key.
            if (
              ownerAuthorization &&
              runtime.hostIpv4 &&
              supportsRelayBootstrapProfile(plan.profile)
            ) {
              const ownerAuthorizationBase64 = Buffer.from(
                JSON.stringify(ownerAuthorization),
                "utf8",
              ).toString("base64");

              log(`[deploy] persisting relay bootstrap authorization in guest`);
              const persistAuthorization = isOrbitdbRelayProfile
                ? configureOrbitdbRelaySetup
                : configureUcGoPeer;
              await persistAuthorization({
                hostIpv4: runtime.hostIpv4,
                publicIpv6: runtime.ipv6,
                setupPort,
                tcpPort:
                  mappedPorts[isOrbitdbRelayProfile ? "9091" : "9095"]?.host ?? 0,
                wsPort: isOrbitdbRelayProfile
                  ? (mappedPorts["9092"]?.host ?? 0)
                  : (mappedPorts["9097"]?.host ?? 0),
                proxyUrl,
                metricsPort: mappedPorts["9090"]?.host ?? null,
                metricsHttpsPort: mappedPorts["443"]?.host ?? null,
                webrtcPort: mappedPorts["9093"]?.host ?? null,
                quicPort: mappedPorts["9094"]?.host ?? null,
                // No key material: this endpoint is plain HTTP.
                bootstrapOwnerAuthorizationBase64: ownerAuthorizationBase64,
                bootstrapRegistrationId: registrationId,
                // Every configure call rewrites the guest's IPv6 setting, so
                // the second pass has to say the same as the first.
                ...(isOrbitdbRelayProfile
                  ? { announcePublicIpv6: plan.announcePublicIpv6 }
                  : {}),
                noStart: true,
                setupSecret,
                fetch: fetchImpl,
                timeoutMs: plan.configureTimeoutMs,
              });
            }
            configuration = {
              ...(configuration ?? {}),
              metadata: {
                ...(configuration?.metadata ?? {}),
                bootstrap_registration: publication,
              },
            };
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            log(`[deploy] relay bootstrap registration failed: ${reason}`);
            configuration = {
              ...(configuration ?? {}),
              metadata: {
                ...(configuration?.metadata ?? {}),
                bootstrap_registration: {
                  status: "error",
                  reason,
                },
              },
            };
          }
        }
        if (keepSetupOpen) {
          // A plain GET /metadata ends the setup phase. After a configure with
          // the authorization the guest regenerates its metadata, so wait for
          // it; a guest that stays silent closes on its own timer.
          await fetchUcGoPeerMetadata({
            hostIpv4: runtime.hostIpv4,
            setupPort,
            fetch: fetchImpl,
            attempts: 20,
            delayMs: 3000,
            timeoutMs: 15000,
            sleep: sleepImpl,
          }).catch((error: unknown) => {
            log(
              `[deploy] closing the guest setup endpoint failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
        }
      }
    }

    verification =
      verification ??
      mergeVerificationState({
        inspection,
        runtime: runtimeMetadata,
      });

    await attachInstanceCustomDomain();
    mark("done");

    return {
      sender: identity.address,
      itemHash: deployment.itemHash,
      httpStatus: deployment.httpStatus,
      status: inspection.status,
      selectedCrn: selectedCrnForRuntime({
        runtime: runtimeMetadata,
        fallbackCrn: candidateCrn,
      }),
      portForwarding,
      instanceDomain,
      runtime: runtimeMetadata,
      configuration,
      verification,
      timings,
    };
  }

  log(`[deploy] no candidate CRN succeeded`);
  if (noRoom.length > 0 && noRoom.length === placementCandidates.length) {
    throw new DeployCapacityError(vmSize, noRoom);
  }
  if (noRoom.length > 0) {
    log(
      `[deploy] ${noRoom.length} of ${placementCandidates.length} candidates had no room for ${formatDeployVmSize(vmSize)}: ${noRoom.join(", ")}`,
    );
  }
  throw (
    lastError ?? new Error("No compatible CRN deployment attempt succeeded.")
  );
}
