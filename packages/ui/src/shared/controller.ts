import {
  createAlephBrowserClient,
  fetchInstancePricing,
  normalizeExecution,
  resolveRootfsReference,
  verifyRootfsExists,
  filterReachableCrns,
  type Crn,
  type CrnSource,
  type CrnSourcePreference,
  type InstanceExecution,
  type InstanceMessage,
  type RootfsManifest,
  type RootfsManifestState,
  fetchWithTimeout,
  formatRootfsVersionLabel,
  CREDITS_PER_USD,
  CREDITS_PER_USD_SOURCE,
  DEFAULT_EXCHANGE_RATE_URL,
  creditsToUsd,
  fetchUsdEurRate,
  pricingSourceUrl,
  usdToEur,
  type UsdEurRate,
} from "../../../browser/src/index.ts";
import {
  appendDeploymentTokenToSshPublicKey,
  appendSetupMarkerToSshPublicKey,
  buildPaymentQuote,
  createRelayBootstrapRegistrationId,
  configureUcanStore,
  configureOrbitdbRelaySetup,
  createDeploymentToken,
  createInstanceContent,
  createSetupSecret,
  setupSecretDigest,
  VM_BOOTSTRAP_CONFIG_HISTORY_RETENTION_MS,
  deleteVmBootstrapConfig,
  deployInstance as deploySharedInstance,
  eraseInstanceOnCrn,
  ensureInstancePortForwards,
  fetchVmRuntime,
  fetchRelayMetadataForRuntime,
  fetchUcGoPeerMetadata,
  enrichCrnsWithTee,
  filterDeployableCrns,
  forgetAlephMessages,
  listStaleVmBootstrapConfigAggregateMessageHashes,
  notifyCrnAllocationWithRetry,
  publishRelayBootstrapRegistration,
  publishVmBootstrapConfig,
  tierSpec,
  waitForRelayBootstrapRegistration,
  waitForDeploymentResult,
  waitForSetupEndpoint,
  waitForVmBootstrapConfigSignal,
  crnExecutionAbsent,
  waitForVmRuntime,
} from "../../../core/src/index.ts";
import {
  fetchAlephBootstrapPosts,
  selectCurrentRelayBootstrapPosts,
} from "../../../aleph-bootstrap/src/index.ts";

import {
  DEFAULT_INSTANCE_NAME,
  DEFAULT_MANIFEST_URL,
  DEFAULT_TIER_ID,
  DEFAULT_UCAN_STORE_ALLOWED_CAPABILITIES,
  DEFAULT_UCAN_STORE_MAX_DELEGATION_EXPIRATION_SECONDS,
  DEFAULT_UCAN_STORE_PWA_ORIGIN,
  DEFAULT_UCAN_STORE_SERVICE_DID,
  DEFAULT_UCAN_STORE_SERVICE_ORIGIN,
  DEFAULT_UCAN_STORE_USER_DELEGATION_EXPIRATION_SECONDS,
  DEPLOYMENT_PENDING_WARNING_MS,
  IDLE_DEPLOYMENT_PROGRESS,
  MANIFEST_SOURCE_REFRESH_DEBOUNCE_MS,
  RECENT_INSTANCE_RUNTIME_GRACE_MS,
  REFRESH_INTERVAL_MS,
  ROOTFS_MISSING_STATE,
  STALE_INSTANCE_ALLOCATION_COOLDOWN_MS,
} from "./constants";
import { createDeploymentProgressEmitter } from "./events";
import { buildSshCommand, formatElapsed } from "./format";
import { resolveManifestFromSources } from "./manifest-source";
import { connectWallet, personalSign, watchWallet } from "./wallet-controller";
import {
  confidentialTrustedExecution,
  unlockInstance,
  type AttestWasm,
  type SnpTrustedExecution,
} from "../../../browser/src/confidential.ts";
import {
  demoteUnverifiableCrns,
  isUnverifiableNodeError,
  rememberUnverifiableCrn,
  unverifiableCrnHashes,
} from "./unverifiable-crns.ts";
import type {
  UcanStoreBootstrapPackage,
  UcanStoreBootstrapValidationResult,
} from "../../../shared-types/src/index.ts";
import { validateUcanStoreBootstrapPackage } from "../../../shared-types/src/index.ts";
import type {
  CompactBootstrapRegistrationRecord,
  CompactInstanceDetails,
  CompactInstanceRecord,
  SponsorRelayInstanceAddresses,
  SponsorRelayProps,
  SponsorRelayRootfsHealth,
  SponsorRelayState,
  SponsorRelaySubscriber,
  SponsorRelayUcanStoreBootstrapInput,
} from "./types";
import type {
  DeploymentProgressEvent,
  DeploymentProgressListener,
} from "../../../shared-types/src/deployment.ts";
import type { RootfsManifest as SharedRootfsManifest } from "../../../shared-types/src/manifest.ts";
import type { VmBootstrapConfigRecord } from "../../../shared-types/src/bootstrap-config.ts";

type DeploymentProfile = "uc-go-peer" | "orbitdb-relay" | "ucan-store";
type BootstrapRelayProfile = "uc-go-peer" | "orbitdb-relay";

function deploymentNoun(
  profile: DeploymentProfile | null,
): "relay" | "service" {
  return profile === "ucan-store" ? "service" : "relay";
}

/**
 * What a request was, for an error that otherwise says nothing.
 *
 * `fetch` rejects with a bare `TypeError: Failed to fetch` for every network
 * failure — no URL, no method, no cause. Carried up through the deploy path
 * that becomes "Relay Button deployment failed: Failed to fetch", which is
 * where a run of this project ended with no way to tell which of a dozen calls
 * had failed.
 *
 * Exported for its test; `init.method` is read defensively because a call site
 * may pass none.
 */
export function describeRequest(
  input: RequestInfo | URL,
  init?: RequestInit,
): string {
  const method = String(init?.method ?? "GET").toUpperCase();
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : typeof (input as Request)?.url === "string"
          ? (input as Request).url
          : "<unknown url>";
  return `${method} ${url}`;
}

/**
 * The failure message, with the step it happened in.
 *
 * A deployment walks two dozen calls across Aleph, a CRN and a guest VM. When
 * one of them fails with a message that names none of them — `Failed to fetch`
 * is the standard case — the step is the only thing that narrows it down, and
 * it is already known.
 *
 * Exported for its test.
 */
/**
 * Say what was thrown, even when it was not an `Error`.
 *
 * `String(value)` on a plain object is `"[object Object]"`, and that is what a
 * user saw when every CRN failed at once: five candidates, five identical
 * `[object Object]`, and no way to tell whether they had failed for one reason
 * or five. Not every rejection in this path is an `Error` — an Aleph or CRN
 * response rejected as `{ code, message }` is an object, and so is anything a
 * dependency throws as a bare literal.
 *
 * Order matters: a `message` field is what the thrower meant to say, so it wins
 * over a dump of the whole object. The dump is the fallback, truncated, because
 * an unreadable line is still better than a line saying nothing — and a cyclic
 * object must not take the error handler down with it.
 *
 * Exported for its test.
 */
export function describeThrown(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeText =
      cause != null && cause !== error ? ` (cause: ${describeThrown(cause)})` : "";
    return `${error.message}${causeText}`;
  }

  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;

    try {
      const json = JSON.stringify(error);
      if (json && json !== "{}") {
        return json.length > 400 ? `${json.slice(0, 400)}…` : json;
      }
    } catch {
      // Cyclic, or a getter that throws. Fall through to the constructor name,
      // which at least says what kind of thing arrived.
    }

    const name = error.constructor?.name;
    return name && name !== "Object" ? `<${name}>` : "<object with no message>";
  }

  return String(error);
}

export function deploymentFailureMessage(
  error: unknown,
  stage: string | null | undefined,
): string {
  const message = describeThrown(error);
  const step = String(stage ?? "").trim();
  return step ? `${message} (while: ${step})` : message;
}

function asJsonFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> {
  return fetch(input, init).then(
    async (response) => ({
      ok: response.ok,
      status: response.status,
      json: async () => await response.json(),
    }),
    (error: unknown) => {
      // Only network failures land here — an HTTP error is a resolved response
      // and is handled by the caller reading `ok`. So this rethrow adds the two
      // facts the original lacks and keeps everything else it had.
      const reason = describeThrown(error);
      throw new Error(`${reason} (${describeRequest(input, init)})`, {
        cause: error,
      });
    },
  );
}

function isConfirmedGuestSetupResult(
  value: unknown,
): value is { status: "configured" } {
  return Boolean(
    value &&
      typeof value === "object" &&
      "status" in value &&
      (value as { status?: unknown }).status === "configured",
  );
}

function defaultUcanStoreBootstrapInput(
  props: SponsorRelayProps,
): SponsorRelayUcanStoreBootstrapInput {
  return {
    adminDid: props.ucanStoreBootstrap?.adminDid ?? "",
    serviceDid:
      props.ucanStoreBootstrap?.serviceDid ?? DEFAULT_UCAN_STORE_SERVICE_DID,
    spaceDid: props.ucanStoreBootstrap?.spaceDid ?? "",
    rootDelegationProof: props.ucanStoreBootstrap?.rootDelegationProof ?? "",
    allowedCapabilities:
      props.ucanStoreBootstrap?.allowedCapabilities ??
      DEFAULT_UCAN_STORE_ALLOWED_CAPABILITIES.join("\n"),
    defaultUserDelegationExpiration:
      props.ucanStoreBootstrap?.defaultUserDelegationExpiration ??
      DEFAULT_UCAN_STORE_USER_DELEGATION_EXPIRATION_SECONDS,
    maxUserDelegationExpiration:
      props.ucanStoreBootstrap?.maxUserDelegationExpiration ??
      DEFAULT_UCAN_STORE_MAX_DELEGATION_EXPIRATION_SECONDS,
    pwaOrigin:
      props.ucanStoreBootstrap?.pwaOrigin ?? DEFAULT_UCAN_STORE_PWA_ORIGIN,
    serviceOrigin:
      props.ucanStoreBootstrap?.serviceOrigin ??
      DEFAULT_UCAN_STORE_SERVICE_ORIGIN,
  };
}

function currentPageOrigin(): string | null {
  try {
    const origin = globalThis.location?.origin?.trim();
    return origin ? origin : null;
  } catch {
    return null;
  }
}

function parseOptionalExpiration(value: string): number | null | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

function parseAllowedCapabilities(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function draftUcanStoreBootstrapErrors(args: {
  input: SponsorRelayUcanStoreBootstrapInput;
  operatorAddress: string | null;
}): string[] {
  const errors: string[] = [];
  const { input } = args;

  if (!args.operatorAddress) {
    errors.push(
      "Connect MetaMask before configuring the ucan-store bootstrap package.",
    );
  }
  if (!input.adminDid.trim().startsWith("did:")) {
    errors.push("Admin DID must be a non-empty DID string.");
  }
  if (input.serviceDid.trim() && !input.serviceDid.trim().startsWith("did:")) {
    errors.push("Service DID must be empty or a non-empty DID string.");
  }
  if (!input.spaceDid.trim().startsWith("did:")) {
    errors.push("Space DID must be a non-empty DID string.");
  }
  if (!input.rootDelegationProof.trim()) {
    errors.push("Root delegation proof is required.");
  }
  if (parseAllowedCapabilities(input.allowedCapabilities).length === 0) {
    errors.push("Add at least one allowed capability.");
  }

  const defaultExpiration = parseOptionalExpiration(
    input.defaultUserDelegationExpiration,
  );
  if (defaultExpiration === null) {
    errors.push(
      "Default user delegation expiration must be a non-negative integer number of seconds.",
    );
  }

  const maxExpiration = parseOptionalExpiration(
    input.maxUserDelegationExpiration,
  );
  if (maxExpiration === null) {
    errors.push(
      "Max user delegation expiration must be a non-negative integer number of seconds.",
    );
  }
  if (
    typeof defaultExpiration === "number" &&
    typeof maxExpiration === "number" &&
    defaultExpiration > maxExpiration
  ) {
    errors.push(
      "Default user delegation expiration cannot exceed the max user delegation expiration.",
    );
  }

  const pwaOrigin = input.pwaOrigin.trim() || currentPageOrigin() || "";
  if (!pwaOrigin) {
    errors.push("PWA origin is required for the ucan-store bootstrap package.");
  }

  return errors;
}

function buildUcanStoreBootstrapPackage(args: {
  input: SponsorRelayUcanStoreBootstrapInput;
  operatorAddress: string;
  serviceOriginFallback?: string | null;
  pwaOriginFallback?: string | null;
}): UcanStoreBootstrapValidationResult {
  const candidate: Record<string, unknown> = {
    operatorAddress: args.operatorAddress,
    adminDid: args.input.adminDid.trim(),
    serviceDid: args.input.serviceDid.trim() || null,
    spaceDid: args.input.spaceDid.trim(),
    rootDelegationProof: args.input.rootDelegationProof.trim(),
    allowedCapabilities: parseAllowedCapabilities(
      args.input.allowedCapabilities,
    ),
    defaultUserDelegationExpiration: parseOptionalExpiration(
      args.input.defaultUserDelegationExpiration,
    ),
    maxUserDelegationExpiration: parseOptionalExpiration(
      args.input.maxUserDelegationExpiration,
    ),
    pwaOrigin:
      args.input.pwaOrigin.trim() ||
      args.pwaOriginFallback?.trim() ||
      currentPageOrigin() ||
      "",
    serviceOrigin:
      args.input.serviceOrigin.trim() ||
      args.serviceOriginFallback?.trim() ||
      "",
  };

  if (candidate.defaultUserDelegationExpiration === undefined) {
    delete candidate.defaultUserDelegationExpiration;
  }
  if (candidate.maxUserDelegationExpiration === undefined) {
    delete candidate.maxUserDelegationExpiration;
  }
  if (candidate.serviceDid === null) {
    delete candidate.serviceDid;
  }

  return validateUcanStoreBootstrapPackage(
    candidate as unknown as UcanStoreBootstrapPackage,
  );
}

function defaultState(props: SponsorRelayProps = {}): SponsorRelayState {
  return {
    ready: false,
    open: Boolean(props.openByDefault),
    wallet: {
      connected: false,
      address: null,
      chainId: null,
      isMetaMask: false,
    },
    manifestUrl: props.manifestUrl ?? DEFAULT_MANIFEST_URL,
    manifestJson: props.manifestJson ?? "",
    sshPublicKey: props.sshPublicKey ?? "",
    instanceName: props.instanceName ?? DEFAULT_INSTANCE_NAME,
    ucanStoreBootstrap: defaultUcanStoreBootstrapInput(props),
    tierId: DEFAULT_TIER_ID,
    confidential: props.confidential ?? false,
    confidentialStartAvailable: Boolean(props.confidentialStart),
    confidentialPassphrase: "",
    showAdvanced: false,
    showInstances: props.showInstances ?? true,
    showPasteManifest: Boolean(props.manifestJson?.trim()),
    busy: {
      connectingWallet: false,
      refreshing: false,
      deploying: false,
      deletingInstanceHash: null,
      deletingRegistrationHash: null,
    },
    statusText: "Ready",
    errorText: null,
    manifestState: {
      manifest: null,
      valid: false,
      errors: ["Manifest not loaded yet."],
    },
    manifest: null,
    manifestSource: null,
    manifestVersionLabel: "",
    rootfsResolution: null,
    rootfsVerified: false,
    rootfsHealth: ROOTFS_MISSING_STATE,
    pricingSummary: {
      pricing: null,
      tier: null,
      requiredCredits: null,
      availableCredits: null,
      vcpus: null,
      memoryMiB: null,
      diskMiB: null,
      money: moneyOf(null, null, null, pricingSourceUrl()),
    },
    balance: null,
    crns: [],
    crnSource: null,
    selectedCrn: null,
    crnOptions: [],
    crnPinnedByUser: false,
    instances: [],
    bootstrapRegistrations: [],
    orphanBootstrapRegistrations: [],
    lastDeploymentHash: null,
    deploymentProgress: IDLE_DEPLOYMENT_PROGRESS,
    instanceAddresses: {},
  };
}

function manifestLoadErrorState(error: unknown): RootfsManifestState {
  const message = describeThrown(error);
  return {
    manifest: null,
    valid: false,
    errors: [message],
  };
}

function isDebugEnabled(props: SponsorRelayProps): boolean {
  if (props.debug) {
    return true;
  }

  try {
    return globalThis.localStorage?.getItem("LE_SPACE_UI_DEBUG") === "1";
  } catch {
    return false;
  }
}

// Read at request time rather than at construction, so flipping the switch in
// the browser console takes effect on the next refresh instead of needing a
// page reload. That is the whole point of having it: the crns.json outage this
// guards against is not something you can reproduce on demand.
/**
 * Credits in money. Dollars follow from the credits; euros only where a rate
 * was read, so a host never shows a euro figure nobody can date.
 */
export function moneyOf(
  requiredCredits: number | null,
  availableCredits: number | null,
  eurRate: UsdEurRate | null,
  pricingSource: string,
): SponsorRelayState["pricingSummary"]["money"] {
  const requiredUsd = creditsToUsd(requiredCredits);
  const availableUsd = creditsToUsd(availableCredits);
  return {
    requiredUsd,
    availableUsd,
    requiredEur: usdToEur(requiredUsd, eurRate),
    availableEur: usdToEur(availableUsd, eurRate),
    eurRate,
    creditsPerUsd: CREDITS_PER_USD,
    creditsPerUsdSource: CREDITS_PER_USD_SOURCE,
    pricingSource,
  };
}

/**
 * The address the euro rate is read from; null where the host asked for
 * dollars only (`exchangeRateUrl` null or empty).
 */
function exchangeRateUrlOf(props: SponsorRelayProps): string | null {
  if (props.exchangeRateUrl === undefined) return DEFAULT_EXCHANGE_RATE_URL;
  const url = String(props.exchangeRateUrl ?? "").trim();
  return url || null;
}

function crnSourcePreference(props: SponsorRelayProps): CrnSourcePreference {
  const fromStorage = (() => {
    try {
      return globalThis.localStorage?.getItem("LE_SPACE_CRN_SOURCE") ?? null;
    } catch {
      return null;
    }
  })();

  const raw = (fromStorage ?? props.crnSource ?? "auto").trim().toLowerCase();
  return raw === "aggregate" || raw === "list" ? raw : "auto";
}

async function sha256Hex(payload: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(payload),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function hostnameOfUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname || null;
  } catch {
    return null;
  }
}

const INSTANCE_ADDRESS_TIMEOUT_MS = 10000;

/**
 * Turns a transport-level failure into something a person can act on.
 *
 * The raw messages are actively misleading here. An abort surfaces as Chrome's
 * "signal is aborted without reason", and the most common cause of all --
 * a guest whose image predates the address-document routes -- surfaces as a
 * bare "Failed to fetch". That guest is not silent: its proxy falls through to
 * the WebSocket backend, which hangs up on a plain GET, so the 404 branch that
 * would have explained the situation is never reached.
 */
function describeInstanceAddressFailure(error: unknown, sourceUrl: string): string {
  const raw = describeThrown(error);

  if (error instanceof Error && error.name === "AbortError") {
    return `${sourceUrl} did not answer within ${INSTANCE_ADDRESS_TIMEOUT_MS / 1000}s. Press Refresh to try again.`;
  }

  if (error instanceof TypeError || /failed to fetch|load failed|networkerror/i.test(raw)) {
    return (
      `${sourceUrl} closed the connection without answering. ` +
      `Relays built before rootfs 0.8.0 do not serve an address document, and their proxy hangs up instead of returning 404 — ` +
      `redeploying from a current rootfs fixes it. (${raw})`
    );
  }

  return raw;
}

function emptyInstanceAddresses(): SponsorRelayInstanceAddresses {
  return {
    status: "idle",
    groups: [],
    pwaEnv: null,
    payload: null,
    peerId: null,
    version: null,
    fetchedAt: null,
    error: null,
    sourceUrl: null,
  };
}

const TRANSPORT_LABELS: Record<string, string> = {
  tcp: "TCP",
  websocket: "WebSocket",
  webrtc: "WebRTC",
  direct_tcp: "Direct TCP",
  autotls_wss: "AutoTLS WSS",
  proxy_wss: "Proxy WSS",
  webtransport: "WebTransport",
  webrtc_direct: "WebRTC Direct",
  browser_bootstrap: "Browser bootstrap",
  probe: "Probe",
};

function transportLabel(key: string): string {
  return (
    TRANSPORT_LABELS[key] ??
    key.replace(/[_-]+/g, " ").replace(/^./, (first) => first.toUpperCase())
  );
}

function addressList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
    : [];
}

/**
 * Normalise the two address documents in the fleet into one list of groups.
 *
 * orbitdb-relay reports `byTransport`; uc-go-peer's describe output uses
 * `<transport>_multiaddrs` keys. Neither is rewritten or ranked here — the card
 * shows what the relay said, and picking an address is the consumer's job.
 */
export function parseInstanceAddressPayload(
  payload: Record<string, unknown>,
): SponsorRelayInstanceAddresses {
  const groups: SponsorRelayInstanceAddresses["groups"] = [];

  const byTransport = payload.byTransport;
  if (byTransport && typeof byTransport === "object") {
    for (const [key, value] of Object.entries(
      byTransport as Record<string, unknown>,
    )) {
      const addresses = addressList(value);
      if (addresses.length > 0) {
        groups.push({ key, label: transportLabel(key), addresses });
      }
    }
  }

  for (const [key, value] of Object.entries(payload)) {
    if (!key.endsWith("_multiaddrs")) continue;
    const addresses = addressList(value);
    if (addresses.length === 0) continue;
    const groupKey = key.replace(/_multiaddrs$/, "");
    groups.push({
      key: groupKey,
      label: transportLabel(groupKey),
      addresses,
    });
  }

  const pwaEnvRaw = payload.pwa_env;
  const pwaEnv =
    pwaEnvRaw && typeof pwaEnvRaw === "object"
      ? Object.fromEntries(
          Object.entries(pwaEnvRaw as Record<string, unknown>)
            .filter(([, entry]) => typeof entry === "string")
            .map(([entryKey, entry]) => [entryKey, entry as string]),
        )
      : null;

  const peerId =
    typeof payload.peerId === "string"
      ? payload.peerId
      : typeof payload.peer_id === "string"
        ? payload.peer_id
        : null;

  return {
    ...emptyInstanceAddresses(),
    groups,
    pwaEnv,
    payload,
    peerId,
    version: typeof payload.version === "string" ? payload.version : null,
  };
}

function mappedPorts(
  execution: InstanceExecution | null,
): CompactInstanceDetails["mappedPorts"] {
  return Object.entries(execution?.networking?.mapped_ports ?? {}).map(
    ([port, mapping]) => ({
      label: `${port}/${mapping.udp ? "udp" : "tcp"}`,
      hostPort: mapping.host ?? null,
    }),
  );
}

function runtimeMappedPorts(
  mappedPortsRecord:
    | Record<
        string,
        { host?: number | null; tcp?: boolean | null; udp?: boolean | null }
      >
    | null
    | undefined,
): CompactInstanceDetails["mappedPorts"] {
  return Object.entries(mappedPortsRecord ?? {}).map(([port, mapping]) => ({
    label: `${port}/${mapping.udp ? "udp" : "tcp"}`,
    hostPort: mapping.host ?? null,
  }));
}

export function rootfsHealth(args: {
  manifestState: RootfsManifestState;
  rootfsVerified: boolean;
  resolution: SponsorRelayState["rootfsResolution"];
}): SponsorRelayRootfsHealth {
  if (!args.manifestState.valid || !args.manifestState.manifest) {
    return {
      tone: "error",
      label: "manifest invalid",
      detail: args.manifestState.errors[0] ?? "Manifest could not be parsed.",
      code: "manifest-invalid",
    };
  }

  if (!args.rootfsVerified) {
    return {
      tone: "error",
      label: "not found on Aleph",
      detail:
        "The manifest points to a rootfs STORE message that Aleph cannot find. Check that the manifest URL is correct and that the referenced rootfs was not forgotten.",
      code: "rootfs-not-found",
    };
  }

  if (!args.resolution) {
    return {
      tone: "caution",
      label: "verifying rootfs",
      detail: "The rootfs reference is still being resolved.",
      code: "rootfs-verifying",
    };
  }

  if (args.resolution.messageStatus === "processed") {
    return {
      tone: "ok",
      label: "deployable",
      detail: args.resolution.gatewayUrl ?? "Rootfs verified on Aleph.",
      code: "rootfs-ready",
    };
  }

  if (
    args.resolution.messageStatus === "pending" &&
    args.resolution.gatewayStatus === "reachable"
  ) {
    return {
      tone: "caution",
      label: "pending but reachable",
      detail:
        "Gateway probe succeeded even though Aleph still reports pending.",
      code: "rootfs-pending",
    };
  }

  if (args.resolution.messageStatus === "pending") {
    return {
      tone: "caution",
      label: "pending on Aleph",
      detail: "Wait until the STORE message is processed.",
      code: "rootfs-pending",
    };
  }

  return {
    tone: "error",
    label: "manifest rootfs not deployable",
    detail:
      args.resolution.rejectionReason ??
      (args.resolution.messageType === "STORE"
        ? "This manifest points to a rootfs STORE message that exists but is not deployable anymore, for example because it was forgotten or replaced. Double-check the manifest URL."
        : "Aleph rejected the rootfs reference. Double-check that the manifest URL points to the intended current rootfs."),
    code: "rootfs-unavailable",
  };
}


function deploymentProfileForManifest(
  manifest: RootfsManifest | null | undefined,
): DeploymentProfile | null {
  if (manifest?.profile === "uc-go-peer") return "uc-go-peer";
  if (manifest?.profile === "orbitdb-relay") {
    return manifest.profile;
  }
  if (manifest?.profile === "ucan-store") return "ucan-store";
  return null;
}

/**
 * Whether the guest fetches its bootstrap configuration from the Aleph
 * aggregate itself instead of the browser pushing it to the guest's
 * plain-HTTP setup endpoint.
 *
 * `uc-go-peer` has always worked this way. Other profiles opt in via the
 * rootfs manifest, so a browser running on an HTTPS origin can deploy them:
 * a HTTPS page can never reach `http://<vm-ip>:<port>/configure` (mixed
 * content), and images predating the guest-side fetch must keep using the
 * legacy push path.
 */
function usesBootstrapConfigAggregate(
  manifest: RootfsManifest | null | undefined,
): boolean {
  if (deploymentProfileForManifest(manifest) === "uc-go-peer") return true;
  return manifest?.supportsBootstrapConfigAggregate === true;
}

function bootstrapRelayProfileForManifest(
  manifest: RootfsManifest | null | undefined,
): BootstrapRelayProfile | null {
  const profile = deploymentProfileForManifest(manifest);
  if (profile === "uc-go-peer" || profile === "orbitdb-relay") {
    return profile;
  }
  return null;
}

function supportsBootstrapRegistrationsForManifest(
  manifest: RootfsManifest | null | undefined,
): boolean {
  return bootstrapRelayProfileForManifest(manifest) != null;
}

function deploymentReadyLabel(profile: DeploymentProfile | null): string {
  return profile === "ucan-store" ? "Service ready" : "Relay ready";
}

function deploymentReadyDetail(
  profile: DeploymentProfile | null,
  fallback: string,
): string {
  if (profile === "ucan-store") {
    return "The upload service runtime is available and the deployment finished successfully.";
  }
  return fallback;
}

function registrationIdInstanceItemHash(
  registrationId: string | null | undefined,
): string | null {
  const normalized = String(registrationId ?? "").trim();
  if (!normalized) return null;
  const parts = normalized
    .split(":")
    .map((part) => part.trim())
    .filter(Boolean);
  const candidate = parts.at(-1) ?? "";
  return /^[0-9a-f]{64}$/i.test(candidate) ? candidate : null;
}

function relayBootstrapInstanceItemHash(
  entry:
    | {
        content?: {
          registrationId?: string;
          ownerAddress?: string;
          publisherAddress?: string;
          authorization?: {
            payload?: {
              instanceItemHash?: string | null;
              ownerAddress?: string;
              publisherAddress?: string;
            };
          };
        } | null;
      }
    | null
    | undefined,
): string | null {
  const authorizedInstanceItemHash =
    typeof entry?.content?.authorization?.payload?.instanceItemHash === "string"
      ? entry.content.authorization.payload.instanceItemHash.trim()
      : "";
  if (authorizedInstanceItemHash) {
    return authorizedInstanceItemHash;
  }
  return registrationIdInstanceItemHash(entry?.content?.registrationId);
}

function relayBootstrapMatchesCurrentWallet(
  entry:
    | {
        address?: string | null;
        content?: {
          ownerAddress?: string;
          publisherAddress?: string;
          registrationId?: string;
          authorization?: {
            payload?: {
              ownerAddress?: string;
              publisherAddress?: string;
              instanceItemHash?: string | null;
            };
          };
        } | null;
      }
    | null
    | undefined,
  normalizedWalletAddress: string,
  activeInstanceHashes: Set<string>,
): boolean {
  const instanceItemHash = relayBootstrapInstanceItemHash(entry);
  if (instanceItemHash && activeInstanceHashes.has(instanceItemHash)) {
    return true;
  }

  const candidateAddresses = [
    entry?.address,
    entry?.content?.ownerAddress,
    entry?.content?.authorization?.payload?.ownerAddress,
    entry?.content?.publisherAddress,
    entry?.content?.authorization?.payload?.publisherAddress,
  ];

  return candidateAddresses.some(
    (value) =>
      typeof value === "string" &&
      value.trim().toLowerCase() === normalizedWalletAddress,
  );
}

async function inspectInstanceRuntime(args: {
  client: ReturnType<typeof createAlephBrowserClient>;
  instance: InstanceMessage;
  crns: Crn[];
}): Promise<{
  details: CompactInstanceDetails;
  lookup: {
    allocationFound: boolean;
    allocationSource: string | null;
    crnUrl: string | null;
    webUrl: string | null;
    executionPayloadFound: boolean;
    executionLookupBlocked: boolean;
    executionLookupRequestUrl: string | null;
    executionLookupVersion: string | null;
  };
}> {
  const details: CompactInstanceDetails = {
    messageStatus: String(
      args.instance.status ??
        (args.instance.confirmed ? "processed" : "unknown"),
    ).toLowerCase(),
    allocationSource: null,
    crnUrl: null,
    hostIpv4: null,
    ipv6: null,
    vmIpv4: null,
    webUrl: null,
    sshCommand: null,
    proxyHostname: null,
    mappedPorts: [],
    execution: null,
    error: null,
  };
  const lookup = {
    allocationFound: false,
    allocationSource: null as string | null,
    crnUrl: null as string | null,
    webUrl: null as string | null,
    executionPayloadFound: false,
    executionLookupBlocked: false,
    executionLookupRequestUrl: null as string | null,
    executionLookupVersion: null as string | null,
  };

  if (details.messageStatus === "rejected") {
    return { details, lookup };
  }

  try {
    const allocation =
      (await args.client.fetchSchedulerAllocation(args.instance.item_hash)) ??
      (() => {
        const nodeHash = args.instance.content?.requirements?.node?.node_hash;
        const crn = args.crns.find((candidate) => candidate.hash === nodeHash);
        return nodeHash
          ? {
              source: "manual" as const,
              crnHash: nodeHash,
              crnUrl: crn?.address ?? null,
              node: crn ? { url: crn.address } : null,
              vmIpv6: null,
              period: null,
            }
          : null;
      })();

    lookup.allocationFound = Boolean(allocation);
    lookup.allocationSource = allocation?.source ?? null;
    details.allocationSource = allocation?.source ?? null;
    details.crnUrl = allocation?.crnUrl ?? null;
    details.ipv6 = allocation?.vmIpv6 ?? null;
    details.webUrl = await args.client.fetch2n6WebAccessUrl(
      args.instance.item_hash,
    );
    lookup.crnUrl = details.crnUrl;
    lookup.webUrl = details.webUrl;

    if (!allocation?.crnUrl) {
      return { details, lookup };
    }

    const executionLookup = await args.client.fetchCrnExecutionMap(
      allocation.crnUrl,
    );
    lookup.executionLookupBlocked = executionLookup.blocked;
    lookup.executionLookupRequestUrl = executionLookup.requestUrl ?? null;
    lookup.executionLookupVersion = executionLookup.version ?? null;
    const executionPayload = executionLookup.payload?.[args.instance.item_hash];
    lookup.executionPayloadFound = Boolean(executionPayload);
    if (!executionPayload) {
      return { details, lookup };
    }

    const execution = normalizeExecution(executionPayload, allocation.crnUrl);
    if (!execution.networking.proxy_url && details.webUrl) {
      execution.networking.proxy_url = details.webUrl;
    }

    details.messageStatus = "processed";
    details.execution = execution;
    details.hostIpv4 =
      execution.networking.host_ipv4 ?? execution.networking.ipv4 ?? null;
    details.ipv6 =
      execution.networking.ipv6_ip ?? execution.networking.ipv6 ?? details.ipv6;
    details.vmIpv4 = execution.networking.ipv4_ip ?? null;
    details.webUrl = execution.networking.proxy_url ?? details.webUrl;
    details.proxyHostname = hostnameOfUrl(details.webUrl);
    details.mappedPorts = mappedPorts(execution);
    details.sshCommand = buildSshCommand(details.hostIpv4, details.mappedPorts);
    return { details, lookup };
  } catch (error) {
    return {
      details: {
        ...details,
        error: describeThrown(error),
      },
      lookup,
    };
  }
}

function instanceTimestampMs(instance: InstanceMessage): number | null {
  const value = instance.reception_time ?? instance.time;
  if (!value) return null;

  if (typeof value === "number") {
    return value > 0 && value < 10_000_000_000 ? value * 1000 : value;
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function compatibleCrnsForTier(crns: Crn[], state: SponsorRelayState): Crn[] {
  if (!state.pricingSummary.pricing || !state.pricingSummary.tier) {
    return [];
  }

  const spec = tierSpec(
    state.pricingSummary.pricing,
    state.pricingSummary.tier,
  );
  return filterDeployableCrns(crns, {
    spec,
    confidential: state.confidential ? {} : null,
  });
}

// How many of the best-scored nodes to ask about their TEE when the source
// gives no hint (the corechannel aggregate carries none).
const CONFIDENTIAL_PROBE_LIMIT = 80;

/**
 * The nodes that might take a confidential instance, asked about their TEE
 * and aleph-vm version. crns.json flags candidates with confidential_support;
 * without such a flag the best-scored nodes are probed. Nodes that cannot be
 * confidential are dropped here; filterDeployableCrns checks the rest.
 */
async function confidentialCandidates(crns: Crn[]): Promise<Crn[]> {
  const flagged = crns.filter(
    (crn) =>
      crn.confidential_support === true ||
      (crn.cpu_features ?? []).some((feature) => feature.startsWith("sev")),
  );
  const score = (crn: Crn) => Number(crn.score ?? Number.NEGATIVE_INFINITY);
  const pool =
    flagged.length > 0
      ? flagged
      : [...crns]
          .sort((left, right) => score(right) - score(left))
          .slice(0, CONFIDENTIAL_PROBE_LIMIT);
  return enrichCrnsWithTee(pool, {
    fetch: (url, init) => fetchWithTimeout(url, init, 8000),
  });
}

function shortOperator(address: string | null | undefined): string | null {
  if (!address) return null;
  return address.length > 12
    ? `${address.slice(0, 6)}…${address.slice(-4)}`
    : address;
}

const UI_DEPLOY_WAIT_ATTEMPTS = 60;
const UI_DEPLOY_WAIT_DELAY_MS = 5_000;
// 2n6 web-access activation wait. Activation latency varies with service
// load: observed fast (<1 min) on quiet evenings and >3.5 min under load —
// a 40×5 s window gave up right before activation completed, leaving the
// guest with a hostname whose DNS never resolved, so no ACME cert and no
// browser-dialable address. 120×5 s (10 min) covers the observed slow case;
// the loop exits early the moment activation flips to active.
const UI_RUNTIME_WAIT_ATTEMPTS = 120;
const UI_RUNTIME_WAIT_DELAY_MS = 5_000;
// Shown while the 2n6 wait runs, so a slow activation does not look like a
// hang. Keep it in line with the observations above.
const UI_2N6_ACTIVATION_HINT =
  "This is usually done within 4 minutes, and can take up to 10 when Aleph's 2n6 service is busy. The deploy continues on its own.";

type SponsorRelayStatePatch = Omit<
  Partial<SponsorRelayState>,
  "busy" | "wallet" | "pricingSummary"
> & {
  busy?: Partial<SponsorRelayState["busy"]>;
  wallet?: Partial<SponsorRelayState["wallet"]>;
  pricingSummary?: Partial<SponsorRelayState["pricingSummary"]>;
};

function hasUsableRuntime(details: CompactInstanceDetails): boolean {
  return (
    Boolean(details.hostIpv4) ||
    Boolean(details.vmIpv4) ||
    details.mappedPorts.length > 0 ||
    Boolean(details.webUrl) ||
    Boolean(details.execution)
  );
}

function toSharedRootfsManifest(
  manifest: SponsorRelayState["manifest"],
): SharedRootfsManifest | null {
  if (!manifest) {
    return null;
  }

  return {
    profile: manifest.profile,
    version: manifest.version,
    rootfsInstallStrategy:
      manifest.rootfsInstallStrategy === "thin" ||
      manifest.rootfsInstallStrategy === "prebaked"
        ? manifest.rootfsInstallStrategy
        : undefined,
    requiresBootstrapNetwork: manifest.requiresBootstrapNetwork,
    bootstrapSummary: manifest.bootstrapSummary,
    rootfsItemHash: manifest.rootfsItemHash,
    rootfsSizeMiB: manifest.rootfsSizeMiB,
    rootfsSourceSizeBytes: manifest.rootfsSourceSizeBytes,
    requiredPortForwards: manifest.requiredPortForwards,
    createdAt: manifest.createdAt,
    notes: manifest.notes,
  };
}

export class SponsorRelayController {
  private state: SponsorRelayState;
  private subscribers = new Set<SponsorRelaySubscriber>();
  private client: ReturnType<typeof createAlephBrowserClient>;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private manifestRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private stopWalletWatch: (() => void) | null = null;
  private props: SponsorRelayProps;
  private progressEmitter = createDeploymentProgressEmitter();
  private runtimeCooldownByHash = new Map<string, number>();
  private runtimeDetailsByHash = new Map<string, CompactInstanceDetails>();
  private debugEnabled: boolean;
  private lastCompletedDeploymentHash: string | null = null;

  constructor(props: SponsorRelayProps = {}) {
    this.props = props;
    this.state = defaultState(props);
    this.debugEnabled = isDebugEnabled(props);
    this.client = createAlephBrowserClient({
      apiHost: props.apiHost,
      apiHosts: props.apiHosts,
      crnListUrl: props.crnListUrl,
      crnSource: crnSourcePreference(props),
      schedulerApiHost: props.schedulerApiHost,
      twoN6ApiHost: props.twoN6ApiHost,
    });
  }

  subscribeToDeploymentProgress(
    listener: DeploymentProgressListener,
  ): () => void {
    return this.progressEmitter.subscribe(listener);
  }

  subscribe(subscriber: SponsorRelaySubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  getState(): SponsorRelayState {
    return this.state;
  }

  updateProps(props: Partial<SponsorRelayProps>): void {
    this.props = { ...this.props, ...props };
    this.debugEnabled = isDebugEnabled(this.props);
  }

  private emit() {
    const next = this.state;
    this.subscribers.forEach((subscriber) => subscriber(next));
  }

  private trace(message: string, data?: unknown) {
    if (!this.debugEnabled) {
      return;
    }

    if (data === undefined) {
      console.debug("[le-space/ui]", message);
      return;
    }

    console.debug("[le-space/ui]", message, data);
  }

  private patch(patch: SponsorRelayStatePatch) {
    this.state = {
      ...this.state,
      ...patch,
      busy: patch.busy
        ? { ...this.state.busy, ...patch.busy }
        : this.state.busy,
      wallet: patch.wallet
        ? { ...this.state.wallet, ...patch.wallet }
        : this.state.wallet,
      pricingSummary: patch.pricingSummary
        ? { ...this.state.pricingSummary, ...patch.pricingSummary }
        : this.state.pricingSummary,
    };
    this.emit();
  }

  private lastProgressLabel: string | null = null;

  private emitProgress(event: Omit<DeploymentProgressEvent, "timestamp">) {
    const nextEvent: DeploymentProgressEvent = {
      ...event,
      timestamp: Date.now(),
    };
    // Kept so a failure can say *when* it happened. The progress events are
    // already emitted for the operator's benefit; this costs one assignment and
    // turns "Failed to fetch" into "Failed to fetch, while waiting for guest
    // config" — which is the difference between a log that names a suspect and
    // one that names a dozen.
    if (nextEvent.stage !== "error") {
      this.lastProgressLabel = nextEvent.label;
    }
    this.trace(`progress:${nextEvent.stage}`, {
      label: nextEvent.label,
      progress: nextEvent.progress,
      status: nextEvent.status,
      itemHash: nextEvent.itemHash ?? null,
      detail: nextEvent.detail ?? null,
      error: nextEvent.error ?? null,
    });
    this.patch({
      deploymentProgress: nextEvent,
      statusText: event.error ?? event.detail ?? event.label,
      errorText:
        event.status === "error"
          ? (event.error ?? event.detail ?? event.label)
          : this.state.errorText,
    });
    this.progressEmitter.emit(nextEvent);
  }

  private async configureRelayBootstrapRegistration(args: {
    itemHash: string;
    runtime: Awaited<ReturnType<typeof waitForVmRuntime>>;
    deploymentToken?: string | null;
    setupSecret?: string | null;
    crnUrl?: string | null;
  }): Promise<void> {
    const deploymentProfile = deploymentProfileForManifest(this.state.manifest);
    const profile = bootstrapRelayProfileForManifest(this.state.manifest);
    if (!profile && deploymentProfile !== "ucan-store") return;

    if (profile && !this.state.wallet.address) {
      throw new Error(
        "A connected wallet is required to register relay bootstrap addresses.",
      );
    }
    const runtimeHostIpv4 = args.runtime.hostIpv4;
    if (!runtimeHostIpv4) {
      throw new Error(
        `${
          deploymentProfile === "ucan-store" ? "Service" : "Relay"
        } runtime did not expose a host IPv4 address.`,
      );
    }

    let runtime = args.runtime;
    let mappedPorts = runtime.mappedPorts ?? {};
    const setupPort = mappedPorts["80"]?.host ?? null;
    if (!setupPort) {
      throw new Error(
        `${
          deploymentProfile === "ucan-store" ? "Service" : "Relay"
        } runtime did not expose the temporary setup endpoint.`,
      );
    }

    if (deploymentProfile === "ucan-store") {
      const serviceHostIpv4 = runtimeHostIpv4;
      const serviceProxyUrl = runtime.proxyUrl;
      if (!serviceProxyUrl) {
        throw new Error("Service runtime did not expose a proxy URL.");
      }
      const walletAddress = this.state.wallet.address;
      if (!walletAddress) {
        throw new Error(
          "A connected wallet is required to configure the ucan-store bootstrap package.",
        );
      }
      const bootstrapValidation = buildUcanStoreBootstrapPackage({
        input: this.state.ucanStoreBootstrap,
        operatorAddress: walletAddress,
        serviceOriginFallback: serviceProxyUrl,
        pwaOriginFallback: currentPageOrigin(),
      });
      if (!bootstrapValidation.valid || !bootstrapValidation.bootstrapPackage) {
        throw new Error(
          bootstrapValidation.errors[0] ??
            "The ucan-store bootstrap package is invalid.",
        );
      }

      this.emitProgress({
        stage: "deployment-confirmed",
        label: "Configuring service",
        progress: 93,
        status: "info",
        itemHash: args.itemHash,
        detail:
          "Waiting for the guest setup endpoint before applying the upload service configuration.",
      });

      const setupHealth = await waitForSetupEndpoint({
        hostIpv4: serviceHostIpv4,
        setupPort,
        fetch: (url, init) => fetch(url, init),
        // 15 attempts (~1 min) regularly expired while a freshly booted VM
        // was still starting its setup service (ERR_CONNECTION_REFUSED in
        // simple-todo E2E run #42); the Actions path reaches the same guest
        // successfully because it arrives minutes later. Allow ~3 minutes.
        attempts: 45,
        delayMs: 4000,
        httpTimeoutMs: 10000,
        onAttempt: (result, attempt, attempts) => {
          this.emitProgress({
            stage: "deployment-confirmed",
            label: "Waiting for guest setup",
            progress: 93,
            status: result.ok ? "success" : "info",
            itemHash: args.itemHash,
            detail: result.ok
              ? `Setup endpoint ${attempt}/${attempts}: ready at http://${serviceHostIpv4}:${setupPort}/health.`
              : `Setup endpoint ${attempt}/${attempts}: waiting for http://${serviceHostIpv4}:${setupPort}/health.`,
          });
        },
      });
      if (!setupHealth.ok) {
        throw new Error(
          `Service setup endpoint did not become reachable at http://${serviceHostIpv4}:${setupPort}/health.`,
        );
      }

      this.emitProgress({
        stage: "deployment-confirmed",
        label: "Applying service config",
        progress: 94,
        status: "info",
        itemHash: args.itemHash,
        detail:
          "Publishing the public HTTPS origin into the guest upload service configuration.",
      });

      const configureResult = await configureUcanStore({
        hostIpv4: serviceHostIpv4,
        publicIpv6: runtime.ipv6,
        setupPort,
        proxyUrl: serviceProxyUrl,
        webauthnOrigin: serviceProxyUrl,
        serviceDid: bootstrapValidation.bootstrapPackage.serviceDid,
        serviceOrigin: bootstrapValidation.bootstrapPackage.serviceOrigin,
        adminDid: bootstrapValidation.bootstrapPackage.adminDid,
        bootstrapPackage: bootstrapValidation.bootstrapPackage,
        fetch: (url, init) => fetch(url, init),
        timeoutMs: 180000,
      });
      if (!isConfirmedGuestSetupResult(configureResult)) {
        throw new Error(
          `Service guest configuration could not be confirmed at http://${serviceHostIpv4}:${setupPort}/configure.`,
        );
      }

      this.emitProgress({
        stage: "deployment-confirmed",
        label: "Waiting for service metadata",
        progress: 95,
        status: "info",
        itemHash: args.itemHash,
        detail:
          "Waiting for the upload service metadata endpoint to report the public service DID and PWA environment.",
      });

      const serviceMetadata = await fetchUcGoPeerMetadata({
        hostIpv4: serviceHostIpv4,
        setupPort,
        fetch: (url, init) => fetch(url, init),
        attempts: 80,
        delayMs: 3000,
        timeoutMs: 240000,
        isReady: ({ payload, ok }) => {
          if (!ok || !payload || typeof payload !== "object") return false;
          const metadata =
            (payload as { metadata?: unknown }).metadata &&
            typeof (payload as { metadata?: unknown }).metadata === "object"
              ? (payload as { metadata: Record<string, unknown> }).metadata
              : null;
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
        },
        onAttempt: ({ ready, attempt, attempts, requestUrl }) => {
          this.emitProgress({
            stage: "deployment-confirmed",
            label: ready
              ? "Service metadata ready"
              : "Waiting for service metadata",
            progress: 95,
            status: ready ? "success" : "info",
            itemHash: args.itemHash,
            detail: ready
              ? `Service metadata ${attempt}/${attempts}: public upload service wiring is ready.`
              : `Service metadata ${attempt}/${attempts}: waiting for ${requestUrl}.`,
          });
        },
      });

      const metadata =
        serviceMetadata && typeof serviceMetadata === "object"
          ? ((serviceMetadata as { metadata?: unknown }).metadata ?? null)
          : null;
      if (
        !metadata ||
        typeof metadata !== "object" ||
        typeof (metadata as { upload_service_did?: unknown })
          .upload_service_did !== "string"
      ) {
        throw new Error(
          "Service metadata did not include the public upload service DID.",
        );
      }

      return;
    }

    if (!profile) return;
    const walletAddress = this.state.wallet.address;
    if (!walletAddress) {
      throw new Error(
        "A connected wallet is required to register relay bootstrap addresses.",
      );
    }

    let bootstrapSignalRelayMetadata: {
      peerId: string;
      probeMultiaddrs: string[];
      browserBootstrapMultiaddrs: string[];
    } | null = null;

    if (profile === "orbitdb-relay" && !usesBootstrapConfigAggregate(this.state.manifest)) {
      // Legacy push handoff: the browser talks to the guest's setup endpoint
      // over plain HTTP. That is impossible from an HTTPS origin — the browser
      // blocks it as mixed content — and previously burned every CRN candidate
      // with a generic "did not become reachable" error. Fail immediately with
      // an actionable message instead.
      if (globalThis.location?.protocol === "https:") {
        throw new Error(
          "This rootfs image requires the browser to configure the guest over plain HTTP " +
            `(http://${runtimeHostIpv4}:${setupPort}/configure), which a page served over HTTPS ` +
            "cannot do (mixed content). Deploy from an HTTP origin, or use a rootfs image that " +
            "supports the Aleph bootstrap config handoff (manifest: supportsBootstrapConfigAggregate).",
        );
      }

      this.emitProgress({
        stage: "deployment-confirmed",
        label: "Configuring relay",
        progress: 93,
        status: "info",
        itemHash: args.itemHash,
        detail:
          "Waiting for the guest setup endpoint before collecting relay metadata.",
      });

      const setupHealth = await waitForSetupEndpoint({
        hostIpv4: runtimeHostIpv4,
        setupPort,
        fetch: (url, init) => fetch(url, init),
        // 15 attempts (~1 min) regularly expired while a freshly booted VM
        // was still starting its setup service (ERR_CONNECTION_REFUSED in
        // simple-todo E2E run #42); the Actions path reaches the same guest
        // successfully because it arrives minutes later. Allow ~3 minutes.
        attempts: 45,
        delayMs: 4000,
        httpTimeoutMs: 10000,
        onAttempt: (result, attempt, attempts) => {
          this.emitProgress({
            stage: "deployment-confirmed",
            label: "Waiting for guest setup",
            progress: 93,
            status: result.ok ? "success" : "info",
            itemHash: args.itemHash,
            detail: result.ok
              ? `Setup endpoint ${attempt}/${attempts}: ready at http://${runtimeHostIpv4}:${setupPort}/health.`
              : `Setup endpoint ${attempt}/${attempts}: waiting for http://${runtimeHostIpv4}:${setupPort}/health.`,
          });
        },
      });
      if (!setupHealth.ok) {
        throw new Error(
          `Relay setup endpoint did not become reachable at http://${runtimeHostIpv4}:${setupPort}/health.`,
        );
      }

      this.emitProgress({
        stage: "deployment-confirmed",
        label: "Applying relay networking",
        progress: 93,
        status: "info",
        itemHash: args.itemHash,
        detail:
          "Publishing the host port mapping into the guest relay configuration.",
      });

      const tcpPort = mappedPorts["9091"]?.host ?? 0;
      // No fallback to 443. That port belongs to Caddy, and handing it over as
      // the WebSocket port made the relay announce three addresses that nothing
      // answers: a plain /ws that Caddy rejects for not being TLS, and two
      // AutoTLS /tls/sni forms that Caddy aborts because it has no certificate
      // for a libp2p.direct name. The relay's own listener is 9092 and only
      // 9092 - if the CRN did not map it, say so.
      const wsPort = mappedPorts["9092"]?.host ?? 0;
      if (!tcpPort || !wsPort) {
        const missing = [
          tcpPort ? null : "9091 (libp2p TCP)",
          wsPort ? null : "9092 (libp2p WebSocket)",
        ].filter(Boolean);

        throw new Error(
          `OrbitDB relay runtime has no mapped host port for ${missing.join(" and ")}. ` +
            "Deploy a rootfs whose manifest requests these forwards.",
        );
      }

      const configureResult = await configureOrbitdbRelaySetup({
        hostIpv4: runtimeHostIpv4,
        publicIpv6: args.runtime.ipv6,
        setupPort,
        tcpPort,
        wsPort,
        proxyUrl: args.runtime.proxyUrl ?? undefined,
        metricsPort: mappedPorts["9090"]?.host ?? null,
        metricsHttpsPort: mappedPorts["443"]?.host ?? null,
        webrtcPort: mappedPorts["9093"]?.host ?? null,
        quicPort: mappedPorts["9094"]?.host ?? null,
        setupSecret: args.setupSecret ?? null,
        fetch: (url, init) => fetch(url, init),
        timeoutMs: 180000,
      });
      if (!isConfirmedGuestSetupResult(configureResult)) {
        throw new Error(
          `Relay guest configuration could not be confirmed at http://${args.runtime.hostIpv4}:${setupPort}/configure.`,
        );
      }
    } else {
      if (!args.deploymentToken) {
        throw new Error(
          "Missing deployment token for Aleph bootstrap config handoff.",
        );
      }

      if (runtime.proxyUrl && runtime.webAccess?.active !== true) {
        this.emitProgress({
          stage: "deployment-confirmed",
          label: "Waiting for HTTPS route",
          progress: 93,
          status: "warning",
          itemHash: args.itemHash,
          detail: `The relay received a 2n6 hostname, but it is not active yet. ${UI_2N6_ACTIVATION_HINT}`,
        });

        const activationStartedAt = Date.now();
        let latestRuntime = runtime;
        // Early failover during the activation wait too (relay-button#83): a
        // CRN that never scheduled the VM otherwise burns the full 2n6 window
        // (up to 10 min) before the signal-wait watchdog gets its chance.
        let activationAbsentStreak = 0;
        for (
          let attempt = 0;
          attempt < UI_RUNTIME_WAIT_ATTEMPTS;
          attempt += 1
        ) {
          if (latestRuntime.webAccess?.active === true) {
            break;
          }

          if (attempt > 0 && attempt % 6 === 0) {
            const absent = await crnExecutionAbsent({
              crnUrl: args.crnUrl,
              itemHash: args.itemHash,
              fetch: asJsonFetch,
            });
            activationAbsentStreak = absent ? activationAbsentStreak + 1 : 0;
            if (activationAbsentStreak >= 4) {
              this.trace("deploy:crn-execution-absent-abort", {
                itemHash: args.itemHash,
                crnUrl: args.crnUrl ?? null,
                phase: "https-activation",
              });
              throw new Error(
                "The CRN never scheduled the relay VM (execution absent while waiting for HTTPS activation).",
              );
            }
          }

          await new Promise((resolve) =>
            globalThis.setTimeout(resolve, UI_RUNTIME_WAIT_DELAY_MS),
          );
          latestRuntime = await fetchVmRuntime({
            itemHash: args.itemHash,
            fetch: (url, init) => fetch(url, init),
            crnHash:
              runtime.selectedCrn?.hash ??
              runtime.allocation?.crnHash ??
              undefined,
            crns: this.state.crns,
            crnListUrl: this.props.crnListUrl,
            requirePublicGuestIpv6ForProxy: true,
          }).catch(() => latestRuntime);
          this.emitProgress({
            stage: "deployment-confirmed",
            label: "Waiting for HTTPS route",
            progress: 93,
            status:
              latestRuntime.webAccess?.active === true ? "info" : "warning",
            itemHash: args.itemHash,
            detail:
              `2n6 activation for ${latestRuntime.proxyUrl ?? runtime.proxyUrl ?? "reserved proxy URL"}: ` +
              (latestRuntime.webAccess?.active === true
                ? `active after ${formatElapsed(Date.now() - activationStartedAt)}.`
                : `still pending after ${formatElapsed(Date.now() - activationStartedAt)}. ${UI_2N6_ACTIVATION_HINT}`),
          });
          this.trace("deploy:bootstrap-proxy-activation", {
            itemHash: args.itemHash,
            attempt: attempt + 1,
            attempts: UI_RUNTIME_WAIT_ATTEMPTS,
            active: latestRuntime.webAccess?.active === true,
            proxyUrl: latestRuntime.proxyUrl ?? null,
          });
        }

        runtime = latestRuntime;
        mappedPorts = runtime.mappedPorts ?? mappedPorts;
      }

      if (!runtime.hostIpv4) {
        throw new Error(
          "Relay runtime lost its host IPv4 address while waiting for HTTPS activation.",
        );
      }

      const runtimeHostIpv4 = runtime.hostIpv4;
      const activeProxyUrl =
        runtime.webAccess?.active === true ? (runtime.proxyUrl ?? null) : null;

      this.emitProgress({
        stage: "deployment-confirmed",
        label: "Publishing relay config",
        progress: 93,
        status: "info",
        itemHash: args.itemHash,
        detail:
          "Publishing runtime networking into the Aleph guest bootstrap config aggregate.",
      });

      const record: VmBootstrapConfigRecord = {
        deploymentToken: args.deploymentToken,
        profile,
        ownerAddress: walletAddress,
        instanceItemHash: args.itemHash,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        status: "pending",
        runtime: {
          publicIpv4: runtimeHostIpv4,
          publicIpv6: runtime.ipv6 ?? null,
          proxyUrl: activeProxyUrl,
          mappedPorts: mappedPorts,
        },
        bootstrap: {
          registrationId: createRelayBootstrapRegistrationId(
            profile,
            this.state.instanceName.trim(),
            args.itemHash,
          ),
        },
      };

      const bootstrapConfigPublication = await publishVmBootstrapConfig({
        sender: walletAddress,
        record,
        signer: personalSign,
        hasher: sha256Hex,
        fetch: asJsonFetch,
        apiHost: this.client.apiHost,
        sync: true,
      });
      this.trace("deploy:bootstrap-config-published", {
        itemHash: args.itemHash,
        deploymentToken: args.deploymentToken,
        registrationId: record.bootstrap?.registrationId ?? null,
        proxyUrl: record.runtime.proxyUrl ?? null,
        mappedPorts: record.runtime.mappedPorts,
        aggregateItemHash: bootstrapConfigPublication.aggregateItemHash,
        aggregateStatus: bootstrapConfigPublication.aggregateStatus,
      });

      this.emitProgress({
        stage: "deployment-confirmed",
        label: "Waiting for guest config",
        progress: 94,
        status: "info",
        itemHash: args.itemHash,
        detail:
          "Waiting for the relay VM to acknowledge that it consumed the Aleph bootstrap config.",
      });

      const bootstrapConfigSignal = await waitForVmBootstrapConfigSignal({
        deploymentToken: args.deploymentToken,
        ownerAddress: walletAddress,
        instanceItemHash: args.itemHash,
        fetch: asJsonFetch,
        apiHost: this.client.apiHost,
        // The guest publishes this signal only after its describe step has a
        // browser-dialable address, which waits on AutoTLS for up to ~240 s.
        // Wait comfortably longer than that (100 × 3 s = 300 s) so the complete
        // signal arrives instead of timing out — a timeout here drops into the
        // recovery path, which used to poll the guest over plain HTTP (mixed
        // content on an HTTPS origin).
        attempts: 100,
        delayMs: 3000,
        // Early failover (relay-button#83): a silently broken CRN accepts the
        // allocation but never schedules the VM. Probe the CRN's execution
        // list alongside the signal wait; after 4 consecutive "absent"
        // sightings (~2 min into the window) stop waiting — the full window
        // costs ~5 min and the VM will never publish a signal.
        shouldAbort: (() => {
          let absentStreak = 0;
          let probeCountdown = 0;
          return async () => {
            if (probeCountdown > 0) {
              probeCountdown -= 1;
              return false;
            }
            probeCountdown = 9; // one probe per ~30 s (10 × 3 s attempts)
            const absent = await crnExecutionAbsent({
              crnUrl: args.crnUrl,
              itemHash: args.itemHash,
              fetch: asJsonFetch,
            });
            absentStreak = absent ? absentStreak + 1 : 0;
            if (absentStreak >= 4) {
              this.trace("deploy:crn-execution-absent-abort", {
                itemHash: args.itemHash,
                crnUrl: args.crnUrl ?? null,
              });
              return true;
            }
            return false;
          };
        })(),
      });

      this.trace("deploy:bootstrap-config-signal-visible", {
        itemHash: args.itemHash,
        deploymentToken: args.deploymentToken,
        bootstrapConfigSignal,
      });

      if (!bootstrapConfigSignal) {
        throw new Error(
          "The relay VM did not confirm that it applied the Aleph bootstrap config in time.",
        );
      }

      bootstrapSignalRelayMetadata =
        typeof bootstrapConfigSignal.peerId === "string" &&
        bootstrapConfigSignal.peerId.length > 0 &&
        Array.isArray(bootstrapConfigSignal.probeMultiaddrs) &&
        bootstrapConfigSignal.probeMultiaddrs.length > 0
          ? {
              peerId: bootstrapConfigSignal.peerId,
              probeMultiaddrs: bootstrapConfigSignal.probeMultiaddrs,
              browserBootstrapMultiaddrs:
                bootstrapConfigSignal.browserBootstrapMultiaddrs ?? [],
            }
          : null;

      if (runtime.proxyUrl && runtime.webAccess?.active !== true) {
        this.trace("deploy:bootstrap-proxy-fallback", {
          itemHash: args.itemHash,
          deploymentToken: args.deploymentToken,
          proxyUrl: runtime.proxyUrl,
          bootstrapSignalRelayMetadata,
        });
        this.emitProgress({
          stage: "deployment-confirmed",
          label: "Continuing without HTTPS route",
          progress: 94,
          status: "warning",
          itemHash: args.itemHash,
          detail:
            "The 2n6 HTTPS route stayed inactive, so guest setup continued without Caddy. Secure browser routing can be enabled later when the proxy becomes available.",
        });
        runtime = {
          ...runtime,
          proxyUrl: null,
          webAccess: runtime.webAccess
            ? {
                ...runtime.webAccess,
                active: false,
              }
            : runtime.webAccess,
        };
      }
    }

    let relayMetadata = bootstrapSignalRelayMetadata;
    if (relayMetadata) {
      this.trace("deploy:relay-metadata-from-bootstrap-signal", {
        itemHash: args.itemHash,
        peerId: relayMetadata.peerId,
        probeMultiaddrCount: relayMetadata.probeMultiaddrs.length,
        browserBootstrapMultiaddrCount:
          relayMetadata.browserBootstrapMultiaddrs.length,
      });
    } else {
      // The only HTTPS-safe way to read this metadata is over the proxy
      // (uc-go-peer serves it there). orbitdb-relay has no such endpoint, so
      // for an aggregate-handoff image its metadata must come from the signal
      // — never from a plain-HTTP guest fetch, which a HTTPS page blocks as
      // mixed content. With the extended signal wait above the signal should
      // always be present here; refuse the insecure fetch rather than break an
      // HTTPS deploy silently.
      const canReadMetadataSecurely =
        profile === "uc-go-peer" && Boolean(runtime.proxyUrl);
      if (
        usesBootstrapConfigAggregate(this.state.manifest) &&
        !canReadMetadataSecurely
      ) {
        throw new Error(
          "The relay applied its bootstrap config but the acknowledgement did not carry its final multiaddrs, " +
            "and this image exposes no HTTPS metadata endpoint. Reading them over plain HTTP would be blocked as " +
            "mixed content on an HTTPS origin, so the deployment cannot be completed.",
        );
      }

      this.emitProgress({
        stage: "publishing-bootstrap",
        label: "Waiting for secure relay metadata",
        progress: 95,
        status: "warning",
        itemHash: args.itemHash,
        detail:
          "Runtime networking is available. Waiting for the secure relay metadata endpoint to report final public multiaddrs.",
      });

      relayMetadata = await fetchRelayMetadataForRuntime({
        runtime,
        fetch: (url, init) => fetch(url, init),
        preferSecureMetadata: canReadMetadataSecurely,
        attempts: 80,
        delayMs: 3000,
        timeoutMs: 240000,
        onAttempt: (result) => {
          const payload =
            result.payload && typeof result.payload === "object"
              ? (result.payload as Record<string, unknown>)
              : null;
          const metadata =
            payload?.metadata && typeof payload.metadata === "object"
              ? (payload.metadata as Record<string, unknown>)
              : null;
          this.trace("deploy:relay-metadata-attempt", {
            itemHash: args.itemHash,
            attempt: result.attempt,
            attempts: result.attempts,
            requestUrl: result.requestUrl,
            metadataUrl: result.metadataUrl,
            hostIpv4: result.hostIpv4,
            setupPort: result.setupPort,
            ok: result.ok,
            status: result.status,
            ready: result.ready,
            error: result.error ?? null,
            payloadStatus:
              payload && typeof payload.status === "string"
                ? payload.status
                : null,
            peerId:
              metadata && typeof metadata.peer_id === "string"
                ? metadata.peer_id
                : null,
            probeMultiaddrCount: Array.isArray(metadata?.probe_multiaddrs)
              ? metadata.probe_multiaddrs.length
              : 0,
            browserBootstrapMultiaddrCount: Array.isArray(
              metadata?.browser_bootstrap_multiaddrs,
            )
              ? metadata.browser_bootstrap_multiaddrs.length
              : 0,
          });
          this.emitProgress({
            stage: "publishing-bootstrap",
            label: result.ready
              ? "Secure relay metadata ready"
              : "Waiting for secure relay metadata",
            progress: 95,
            status: result.ready ? "success" : "warning",
            itemHash: args.itemHash,
            detail: result.ready
              ? `Relay metadata ${result.attempt}/${result.attempts}: secure endpoint responded and public multiaddrs are available.`
              : `Relay metadata ${result.attempt}/${result.attempts}: waiting for ${result.metadataUrl}.`,
          });
        },
      });
    }
    if (!relayMetadata) {
      await this.refresh().catch(() => undefined);

      const confirmedAfterRefresh = this.state.bootstrapRegistrations.some(
        (entry) => entry.instanceItemHash === args.itemHash && entry.confirmed,
      );

      if (confirmedAfterRefresh) {
        this.trace("deploy:relay-metadata-recovered-from-refresh", {
          itemHash: args.itemHash,
        });
        return;
      }

      throw new Error(
        "Relay metadata did not include a peer ID and public multiaddrs.",
      );
    }

    // Every relay profile, not just uc-go-peer: a deploy whose metadata has no
    // browser-dialable address is a failed attempt, and throwing here lets the
    // CRN loop clean up and fail over to another host. This used to be gated
    // to uc-go-peer, so an orbitdb-relay whose 2n6 hostname never activated
    // (guest correctly withheld the cert-less proxy address) sailed through as
    // "deployed" and consumers discovered the undialable relay only afterward.
    {
      const browserDialableMultiaddrs =
        relayMetadata.browserBootstrapMultiaddrs.filter(
          (multiaddr) =>
            /\/(?:tls\/ws|wss)\/p2p\//.test(multiaddr) ||
            (/\/(?:webtransport|webrtc-direct)\//.test(multiaddr) &&
              /\/certhash\//.test(multiaddr)),
        );
      if (browserDialableMultiaddrs.length === 0) {
        throw new Error(
          "Relay metadata did not include a browser-dialable WSS address or a WebTransport/WebRTC Direct address with certhash.",
        );
      }
    }

    const { peerId } = relayMetadata;
    const registrationId = createRelayBootstrapRegistrationId(
      profile,
      this.state.instanceName.trim(),
      args.itemHash,
    );

    this.emitProgress({
      stage: "publishing-bootstrap",
      label: "Waiting for guest bootstrap registration",
      progress: 97,
      status: "info",
      itemHash: args.itemHash,
      detail:
        "Waiting for the relay VM to publish its own bootstrap registration to Aleph.",
    });

    const visibleRegistration = await waitForRelayBootstrapRegistration({
      registrationId,
      peerId,
      fetch: asJsonFetch,
      apiHost: this.client.apiHost,
      attempts: 24,
      delayMs: 2500,
      onAttempt: (match, attempt, attempts) => {
        this.emitProgress({
          stage: "publishing-bootstrap",
          label: "Waiting for guest bootstrap registration",
          progress: 97,
          status: match ? "success" : "info",
          itemHash: args.itemHash,
          detail: match
            ? `Guest bootstrap registration ${attempt}/${attempts}: visible on Aleph.`
            : `Guest bootstrap registration ${attempt}/${attempts}: still waiting for the relay VM registration on Aleph.`,
        });
      },
    });

    this.trace("deploy:bootstrap-registration-visible", {
      itemHash: args.itemHash,
      registrationId,
      peerId,
      visibleRegistration,
    });

    if (!visibleRegistration) {
      this.trace("deploy:bootstrap-registration-fallback-start", {
        itemHash: args.itemHash,
        registrationId,
        peerId,
        probeMultiaddrCount: relayMetadata.probeMultiaddrs.length,
        browserBootstrapMultiaddrCount:
          relayMetadata.browserBootstrapMultiaddrs.length,
      });
      this.emitProgress({
        stage: "publishing-bootstrap",
        label: "Publishing bootstrap fallback",
        progress: 98,
        status: "warning",
        itemHash: args.itemHash,
        detail:
          "Guest bootstrap registration was delayed. Publishing the relay bootstrap record from the browser.",
      });

      const fallbackPublication = await publishRelayBootstrapRegistration({
        sender: walletAddress,
        signer: personalSign,
        hasher: sha256Hex,
        fetch: asJsonFetch,
        apiHost: this.client.apiHost,
        peerId,
        multiaddrs: relayMetadata.probeMultiaddrs,
        browserMultiaddrs: relayMetadata.browserBootstrapMultiaddrs,
        registrationId,
        profile,
        sync: true,
        forgetPrevious: true,
      });
      this.trace("deploy:bootstrap-registration-fallback-published", {
        itemHash: args.itemHash,
        registrationId,
        peerId,
        fallbackPublication,
      });

      const fallbackVisibleRegistration =
        await waitForRelayBootstrapRegistration({
          sender: walletAddress,
          registrationId,
          peerId,
          fetch: asJsonFetch,
          apiHost: this.client.apiHost,
          attempts: 24,
          delayMs: 2500,
          onAttempt: (match, attempt, attempts) => {
            this.emitProgress({
              stage: "publishing-bootstrap",
              label: "Waiting for bootstrap fallback",
              progress: 98,
              status: match ? "success" : "warning",
              itemHash: args.itemHash,
              detail: match
                ? `Bootstrap fallback ${attempt}/${attempts}: visible on Aleph.`
                : `Bootstrap fallback ${attempt}/${attempts}: waiting for the browser-published registration on Aleph.`,
            });
          },
        });
      this.trace("deploy:bootstrap-registration-fallback-visible", {
        itemHash: args.itemHash,
        registrationId,
        peerId,
        fallbackVisibleRegistration,
      });

      if (!fallbackVisibleRegistration) {
        throw new Error(
          "Relay bootstrap registration did not become visible on Aleph.",
        );
      }
    }

    // Reachability gate (orbitdb-relay). The browser path historically
    // declared success as soon as the registration was visible on Aleph,
    // without ever checking the relay was actually dialable. A VM whose 2n6
    // proxy never started forwarding — or whose Caddy 443 was down — therefore
    // counted as a successful deploy, and consumers only discovered it was
    // unreachable afterward, with no CRN failover. Probe the relay over its
    // HTTPS proxy (the same Caddy :443 that fronts the browser WSS transport,
    // so /health answering is a strong signal that WSS works too); if it never
    // reports this relay's peerId, throw so the CRN loop fails over to another
    // host instead of shipping an undialable relay.
    if (profile === "orbitdb-relay") {
      const proxyHostname = (() => {
        try {
          return runtime.proxyUrl ? new URL(runtime.proxyUrl).hostname : null;
        } catch {
          return null;
        }
      })();
      if (proxyHostname) {
        const reachable = await this.probeRelayReachableOverProxy({
          proxyHostname,
          peerId,
          itemHash: args.itemHash,
        });
        if (!reachable) {
          throw new Error(
            `Relay ${peerId} never became reachable over its HTTPS proxy ` +
              `(https://${proxyHostname}/health) within the readiness window — ` +
              `the CRN's proxy is not forwarding to the relay. Failing this ` +
              `attempt so another host can be tried.`,
          );
        }
      }
    }

    if (profile === "uc-go-peer" && args.deploymentToken) {
      let cleanupAggregateItemHash: string | null = null;
      await deleteVmBootstrapConfig({
        sender: walletAddress,
        deploymentToken: args.deploymentToken,
        signer: personalSign,
        hasher: sha256Hex,
        fetch: asJsonFetch,
        apiHost: this.client.apiHost,
        sync: true,
      })
        .then((cleanupResult) => {
          cleanupAggregateItemHash = cleanupResult.aggregateItemHash;
          this.trace("deploy:bootstrap-config-cleanup-complete", {
            itemHash: args.itemHash,
            deploymentToken: args.deploymentToken,
            aggregateItemHash: cleanupResult.aggregateItemHash,
            aggregateStatus: cleanupResult.aggregateStatus,
          });
        })
        .catch((error) => {
          this.trace("deploy:bootstrap-config-cleanup-error", {
            itemHash: args.itemHash,
            deploymentToken: args.deploymentToken,
            error: describeThrown(error),
          });
        });

      await this.cleanupStaleVmBootstrapConfigHistory({
        itemHash: args.itemHash,
        currentAggregateItemHash: cleanupAggregateItemHash,
        stage: "publishing-bootstrap",
        progress: 99,
      });
    }
  }

  private async probeRelayReachableOverProxy(args: {
    proxyHostname: string;
    peerId: string;
    itemHash: string;
  }): Promise<boolean> {
    const healthUrl = `https://${args.proxyHostname}/health`;
    const attempts = 30;
    const delayMs = 4000;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const abort = new AbortController();
        const timeout = globalThis.setTimeout(() => abort.abort(), 10000);
        const response = await fetch(healthUrl, {
          cache: "no-cache",
          signal: abort.signal,
        });
        globalThis.clearTimeout(timeout);
        if (response.ok) {
          const payload = (await response.json().catch(() => null)) as {
            peerId?: unknown;
          } | null;
          if (
            typeof payload?.peerId === "string" &&
            payload.peerId === args.peerId
          ) {
            this.emitProgress({
              stage: "publishing-bootstrap",
              label: "Relay reachable over HTTPS",
              progress: 98,
              status: "success",
              itemHash: args.itemHash,
              detail: `Relay answered on ${healthUrl} with its peer id (attempt ${attempt}/${attempts}).`,
            });
            return true;
          }
        }
      } catch {
        // network error / abort — retry below
      }
      this.emitProgress({
        stage: "publishing-bootstrap",
        label: "Waiting for relay to be reachable",
        progress: 98,
        status: "warning",
        itemHash: args.itemHash,
        detail: `Relay not yet reachable over ${healthUrl} (attempt ${attempt}/${attempts}).`,
      });
      if (attempt < attempts) {
        await new Promise((resolve) => globalThis.setTimeout(resolve, delayMs));
      }
    }
    return false;
  }

  private async cleanupStaleVmBootstrapConfigHistory(args: {
    itemHash: string;
    currentAggregateItemHash?: string | null;
    stage: DeploymentProgressEvent["stage"];
    progress: number;
  }): Promise<void> {
    if (!this.state.wallet.address || !args.currentAggregateItemHash) {
      return;
    }

    const staleHashes = await listStaleVmBootstrapConfigAggregateMessageHashes({
      address: this.state.wallet.address,
      currentAggregateItemHash: args.currentAggregateItemHash,
      olderThanMs: VM_BOOTSTRAP_CONFIG_HISTORY_RETENTION_MS,
      fetch: asJsonFetch,
      apiHost: this.client.apiHost,
    }).catch((error) => {
      this.trace("deploy:bootstrap-config-history-scan-error", {
        itemHash: args.itemHash,
        currentAggregateItemHash: args.currentAggregateItemHash,
        error: describeThrown(error),
      });
      return [];
    });

    if (staleHashes.length === 0) {
      return;
    }

    const staleCount = staleHashes.length;
    this.emitProgress({
      stage: args.stage,
      label: "Cleaning up stale handoff history",
      progress: args.progress,
      status: "warning",
      itemHash: args.itemHash,
      detail:
        `Forgetting ${staleCount} superseded Aleph handoff aggregate message${staleCount === 1 ? "" : "s"} ` +
        "older than 6 hours. MetaMask may request another cleanup signature.",
    });
    this.trace("deploy:bootstrap-config-history-cleanup-start", {
      itemHash: args.itemHash,
      currentAggregateItemHash: args.currentAggregateItemHash,
      staleHashes,
    });

    await forgetAlephMessages({
      sender: this.state.wallet.address,
      hashes: staleHashes,
      reason:
        "Prune stale vm-bootstrap-config aggregate history older than 6 hours",
      signer: personalSign,
      hasher: sha256Hex,
      fetch: asJsonFetch,
      apiHost: this.client.apiHost,
      sync: true,
    })
      .then((cleanupResult) => {
        this.trace("deploy:bootstrap-config-history-cleanup-complete", {
          itemHash: args.itemHash,
          currentAggregateItemHash: args.currentAggregateItemHash,
          staleHashes,
          forgetItemHash: cleanupResult.itemHash,
          forgetStatus: cleanupResult.status,
        });
      })
      .catch((error) => {
        this.trace("deploy:bootstrap-config-history-cleanup-error", {
          itemHash: args.itemHash,
          currentAggregateItemHash: args.currentAggregateItemHash,
          staleHashes,
          error: describeThrown(error),
        });
      });
  }

  private syncLatestDeploymentProgress(
    instances: CompactInstanceRecord[],
  ): void {
    const itemHash = this.state.lastDeploymentHash;
    if (!itemHash) {
      return;
    }

    const latest = instances.find(
      (entry) => entry.instance.item_hash === itemHash,
    );
    if (!latest) {
      return;
    }

    const currentProgress = this.state.deploymentProgress;
    const currentProgressIsForLatestHash =
      currentProgress.itemHash === itemHash ||
      (currentProgress.itemHash == null &&
        currentProgress.stage !== "idle" &&
        currentProgress.stage !== "error");

    const keepTerminalSuccess =
      this.lastCompletedDeploymentHash === itemHash ||
      (currentProgressIsForLatestHash &&
        currentProgress.stage === "completed" &&
        currentProgress.status === "success");

    if (
      currentProgressIsForLatestHash &&
      currentProgress.stage === "publishing-bootstrap"
    ) {
      this.trace("progress:retain-active-phase", {
        reason:
          "latest refresh would overwrite active relay metadata/bootstrap progress",
        itemHash,
        label: currentProgress.label,
        progress: currentProgress.progress,
      });
      return;
    }

    const status = latest.details.messageStatus;

    if (status === "rejected") {
      this.emitProgress({
        stage: "deployment-rejected",
        label: "Deployment rejected",
        progress: 100,
        status: "error",
        itemHash,
        detail: "Aleph rejected the deployment.",
        error: "Aleph rejected the deployment.",
      });
      return;
    }

    if (status !== "processed") {
      if (keepTerminalSuccess) {
        this.trace("progress:retain-completed", {
          reason: "latest refresh still reports non-processed status",
          itemHash,
          status,
        });
        return;
      }

      const submittedAtMs = instanceTimestampMs(latest.instance);
      const pendingTooLong =
        submittedAtMs != null &&
        Date.now() - submittedAtMs >= DEPLOYMENT_PENDING_WARNING_MS;

      this.emitProgress({
        stage: "waiting-for-aleph",
        label: pendingTooLong
          ? "Aleph processing delayed"
          : "Waiting for Aleph",
        progress: 76,
        status: pendingTooLong ? "warning" : "info",
        itemHash,
        detail: pendingTooLong
          ? "The instance is still pending on Aleph after several minutes. Retry, inspect the Aleph message, or delete and redeploy."
          : "Deployment submitted. Waiting for Aleph to process the instance message.",
      });
      return;
    }

    if (!hasUsableRuntime(latest.details)) {
      if (keepTerminalSuccess) {
        this.trace("progress:retain-completed", {
          reason: "latest refresh lacks runtime details after completed state",
          itemHash,
        });
        return;
      }

      this.emitProgress({
        stage: "deployment-confirmed",
        label: "Waiting for runtime",
        progress: 88,
        status: "warning",
        itemHash,
        detail:
          "Aleph processed the deployment. Waiting for scheduler/runtime allocation details.",
      });
      return;
    }

    const currentProfile = deploymentProfileForManifest(this.state.manifest);
    const hasConfirmedBootstrapRegistration =
      this.state.bootstrapRegistrations.some(
        (entry) => entry.instanceItemHash === itemHash && entry.confirmed,
      );

    if (currentProfile === "ucan-store") {
      this.emitProgress({
        stage: "completed",
        label: deploymentReadyLabel(currentProfile),
        progress: 100,
        status: "success",
        itemHash,
        detail: deploymentReadyDetail(
          currentProfile,
          "Runtime networking is available and the deployment finished successfully.",
        ),
      });
      return;
    }

    if (hasConfirmedBootstrapRegistration) {
      this.emitProgress({
        stage: "completed",
        label: deploymentReadyLabel(currentProfile),
        progress: 100,
        status: "success",
        itemHash,
        detail: deploymentReadyDetail(
          currentProfile,
          "Runtime networking is available and the relay bootstrap registration is confirmed on Aleph.",
        ),
      });
      return;
    }

    this.emitProgress({
      stage: "deployment-confirmed",
      label: "Runtime ready",
      progress: 92,
      status: "info",
      itemHash,
      detail: `Deployment processed and runtime networking is available. Finishing ${deploymentNoun(currentProfile)} setup and verification.`,
    });
  }

  private canSkipRuntimeRefresh(instance: InstanceMessage): boolean {
    if (instance.item_hash === this.state.lastDeploymentHash) {
      return false;
    }

    const cooldownUntil = this.runtimeCooldownByHash.get(instance.item_hash);
    if (!cooldownUntil) {
      return false;
    }

    return cooldownUntil > Date.now();
  }

  private noteRuntimeRefreshResult(
    instance: InstanceMessage,
    details: CompactInstanceDetails,
  ): void {
    const hasRuntimeData =
      Boolean(details.crnUrl) ||
      Boolean(details.hostIpv4) ||
      Boolean(details.vmIpv4) ||
      details.mappedPorts.length > 0 ||
      Boolean(details.webUrl) ||
      Boolean(details.execution);

    if (
      hasRuntimeData ||
      details.error ||
      details.messageStatus !== "processed"
    ) {
      this.runtimeCooldownByHash.delete(instance.item_hash);
      return;
    }

    const timestampMs = instanceTimestampMs(instance);
    const isRecent =
      timestampMs != null &&
      Date.now() - timestampMs < RECENT_INSTANCE_RUNTIME_GRACE_MS;

    if (isRecent) {
      this.runtimeCooldownByHash.delete(instance.item_hash);
      return;
    }

    this.runtimeCooldownByHash.set(
      instance.item_hash,
      Date.now() + STALE_INSTANCE_ALLOCATION_COOLDOWN_MS,
    );
  }

  private rememberRuntimeDetails(
    itemHash: string,
    details: CompactInstanceDetails,
  ): void {
    if (!hasUsableRuntime(details)) {
      return;
    }

    this.runtimeDetailsByHash.set(itemHash, {
      ...details,
      mappedPorts: [...details.mappedPorts],
    });
  }

  private mergeRememberedRuntimeDetails(
    itemHash: string,
    details: CompactInstanceDetails,
  ): CompactInstanceDetails {
    const remembered = this.runtimeDetailsByHash.get(itemHash);
    if (!remembered) {
      return details;
    }

    if (details.messageStatus === "processed" && hasUsableRuntime(details)) {
      return details;
    }

    this.trace("runtime:retain-known-details", {
      itemHash,
      currentStatus: details.messageStatus,
      rememberedStatus: remembered.messageStatus,
      currentHasRuntime: hasUsableRuntime(details),
    });

    return {
      ...details,
      ...remembered,
      error: details.error ?? remembered.error,
    };
  }

  async init(): Promise<void> {
    this.trace("init:start", {
      launcherMode: this.props.launcherMode ?? "floating",
      manifestUrl: this.state.manifestUrl,
    });
    this.stopWalletWatch = watchWallet(() => {
      this.trace("wallet:changed");
      void this.refreshWalletDerivedState();
    });
    await this.refresh();
    this.refreshTimer = setInterval(() => {
      void this.refresh();
    }, REFRESH_INTERVAL_MS);
    this.patch({ ready: true });
    this.trace("init:ready");
  }

  destroy(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.manifestRefreshTimer) clearTimeout(this.manifestRefreshTimer);
    this.stopWalletWatch?.();
  }

  setOpen(open: boolean): void {
    this.patch({ open });
  }

  toggleOpen(): void {
    this.patch({ open: !this.state.open });
  }

  setManifestUrl(manifestUrl: string): void {
    this.patch({ manifestUrl });
    this.queueManifestRefresh();
  }

  setManifestJson(manifestJson: string): void {
    this.patch({
      manifestJson,
      showAdvanced: this.state.showAdvanced || Boolean(manifestJson.trim()),
      showPasteManifest:
        this.state.showPasteManifest || Boolean(manifestJson.trim()),
    });
    this.queueManifestRefresh();
  }

  setShowAdvanced(showAdvanced: boolean): void {
    this.patch({ showAdvanced });
  }

  setShowPasteManifest(showPasteManifest: boolean): void {
    this.patch({ showPasteManifest });
  }

  setSshPublicKey(sshPublicKey: string): void {
    this.patch({
      sshPublicKey,
      showAdvanced: this.state.showAdvanced || Boolean(sshPublicKey.trim()),
    });
  }

  setInstanceName(instanceName: string): void {
    this.patch({ instanceName });
  }

  setUcanStoreBootstrapField(
    field: keyof SponsorRelayUcanStoreBootstrapInput,
    value: string,
  ): void {
    this.patch({
      ucanStoreBootstrap: {
        ...this.state.ucanStoreBootstrap,
        [field]: value,
      },
      showAdvanced: this.state.showAdvanced || Boolean(value.trim()),
    } as SponsorRelayStatePatch);
  }

  setTierId(tierId: string): void {
    this.patch({ tierId });
    this.recomputePricingSummary();
  }

  private recomputePricingSummary() {
    const pricing = this.state.pricingSummary.pricing;
    const tier =
      pricing?.tiers.find((entry) => entry.id === this.state.tierId) ??
      pricing?.tiers[0] ??
      null;
    const balance = this.state.balance;
    const quote =
      pricing && tier && balance
        ? buildPaymentQuote(tier, pricing, balance)
        : null;
    const spec = pricing && tier ? tierSpec(pricing, tier) : null;
    const compatibleList = compatibleCrnsForTier(this.state.crns, {
      ...this.state,
      pricingSummary: {
        ...this.state.pricingSummary,
        pricing,
        tier,
      },
    } as SponsorRelayState);
    // A user-pinned CRN survives summary refreshes as long as it stays
    // compatible with the tier; otherwise fall back to the ranked pick.
    const pinned = this.state.crnPinnedByUser
      ? (compatibleList.find(
          (crn) => crn.hash === this.state.selectedCrn?.hash,
        ) ?? null)
      : null;
    const selectedCrn = pinned ?? compatibleList[0] ?? null;
    const crnOptions = compatibleList.slice(0, 15).map((crn) => ({
      hash: crn.hash,
      name: crn.name ?? null,
      score: typeof crn.score === "number" ? crn.score : null,
      country: crn.country_code ?? null,
      version: crn.version ?? null,
      operator: shortOperator(crn.owner ?? crn.payment_receiver_address),
    }));

    const requiredCredits = quote?.required ?? null;
    const availableCredits =
      quote?.available ?? balance?.credit_balance ?? null;

    this.patch({
      crnOptions,
      crnPinnedByUser: this.state.crnPinnedByUser && pinned != null,
      pricingSummary: {
        pricing,
        tier,
        requiredCredits,
        availableCredits,
        vcpus: spec?.vcpus ?? null,
        memoryMiB: spec?.memoryMiB ?? null,
        diskMiB: spec?.diskMiB ?? null,
        money: moneyOf(
          requiredCredits,
          availableCredits,
          this.state.pricingSummary.money.eurRate,
          pricingSourceUrl(this.client.apiHost),
        ),
      },
      selectedCrn,
    });
  }

  /**
   * Switch between a normal and a confidential VM. Pricing and the node list
   * differ between the two, so both are loaded again.
   */
  async setConfidential(confidential: boolean): Promise<void> {
    if (confidential === this.state.confidential) return;
    this.patch({
      confidential,
      crnPinnedByUser: false,
      selectedCrn: null,
      crnOptions: [],
    });
    await this.refresh();
  }

  /**
   * The encrypted rootfs's passphrase for a confidential start. Kept in
   * memory only until the unlock, then cleared; never persisted.
   */
  setConfidentialPassphrase(passphrase: string): void {
    this.patch({ confidentialPassphrase: passphrase });
  }

  /** Pin a specific CRN as the first deploy attempt (null = automatic). */
  selectCrn(hash: string | null): void {
    if (!hash) {
      this.patch({ crnPinnedByUser: false });
      this.recomputePricingSummary();
      return;
    }
    const match = this.state.crns.find((crn) => crn.hash === hash) ?? null;
    if (!match) return;
    this.patch({ selectedCrn: match, crnPinnedByUser: true });
  }

  private queueManifestRefresh(): void {
    if (!this.state.ready) {
      return;
    }

    if (this.manifestRefreshTimer) {
      clearTimeout(this.manifestRefreshTimer);
    }

    // Debounce manifest-source updates so paste actions feel immediate
    // without triggering a full refresh for every individual keystroke.
    this.manifestRefreshTimer = setTimeout(() => {
      this.manifestRefreshTimer = null;
      void this.refresh();
    }, MANIFEST_SOURCE_REFRESH_DEBOUNCE_MS);
  }

  async connectWallet(): Promise<void> {
    this.patch({
      busy: { connectingWallet: true },
      errorText: null,
      statusText: "Connecting MetaMask",
    });

    try {
      const wallet = await connectWallet();
      this.patch({
        wallet,
        busy: { connectingWallet: false },
        statusText: "Wallet connected",
      });
      await this.refresh();
    } catch (error) {
      this.patch({
        busy: { connectingWallet: false },
        errorText: describeThrown(error),
        statusText: "Wallet connection failed",
      });
    }
  }

  private async refreshWalletDerivedState(): Promise<void> {
    if (!this.state.wallet.connected) {
      return;
    }

    try {
      const wallet = await connectWallet();
      this.patch({ wallet });
      await this.refresh();
    } catch {
      this.patch({
        wallet: {
          connected: false,
          address: null,
          chainId: null,
          isMetaMask: false,
        },
      });
    }
  }

  async refresh(): Promise<void> {
    const currentProfile = deploymentProfileForManifest(this.state.manifest);
    this.trace("refresh:start", {
      wallet: this.state.wallet.address,
      manifestUrl: this.state.manifestUrl,
      showInstances: this.state.showInstances,
    });
    this.patch({
      busy: { refreshing: true },
      errorText: null,
      statusText:
        currentProfile === "ucan-store"
          ? "Refreshing service deployment data"
          : "Refreshing relay deployment data",
    });

    try {
      const exchangeRateUrl = exchangeRateUrlOf(this.props);
      const [pricingSummary, crnList, eurRate] = await Promise.all([
        fetchInstancePricing(
          this.client.apiHost,
          undefined,
          this.state.confidential ? "instance_confidential" : "instance",
        ),
        this.client.fetchCrnsWithSource(crnSourcePreference(this.props)),
        // The euro figure is an extra: without a rate the summary carries
        // dollars only, and the refresh goes on. The last rate read stays.
        exchangeRateUrl
          ? fetchUsdEurRate(exchangeRateUrl).catch((error: unknown) => {
              this.trace("exchange-rate:error", error);
              return this.state.pricingSummary.money.eurRate;
            })
          : Promise.resolve(null),
      ]);
      const { source: crnSource } = crnList;
      const crns = this.state.confidential
        ? await confidentialCandidates(crnList.crns)
        : crnList.crns;
      if (crnList.listError) {
        this.trace("crns:fallback", {
          source: crnSource,
          count: crns.length,
          listError: crnList.listError.message,
        });
      }
      // manifestJson, then the newest recorded deployment, then manifestUrl.
      const resolvedManifest = await resolveManifestFromSources({
        manifestUrl: this.state.manifestUrl,
        manifestJson: this.state.manifestJson,
        latestDeploymentFrom: this.props.latestDeploymentFrom,
        apiHosts: this.client.apiHosts,
      }).catch((error) => ({
        state: manifestLoadErrorState(error),
        source: null,
      }));
      const manifestState = resolvedManifest.state;
      const manifestSource = resolvedManifest.source;
      const manifest = manifestState.manifest;
      const resolvedProfile = deploymentProfileForManifest(manifest);
      const bootstrapEnabled =
        supportsBootstrapRegistrationsForManifest(manifest);

      let balance = this.state.balance;
      let instances: CompactInstanceRecord[] = [];
      let bootstrapRegistrations: CompactBootstrapRegistrationRecord[] = [];
      let orphanBootstrapRegistrations: CompactBootstrapRegistrationRecord[] =
        [];
      if (this.state.wallet.address) {
        const [nextBalance, rawInstances, rawBootstrapPosts] =
          await Promise.all([
            this.client.fetchBalance(this.state.wallet.address),
            this.state.showInstances
              ? this.client.fetchInstances(this.state.wallet.address)
              : Promise.resolve([]),
            bootstrapEnabled
              ? fetchAlephBootstrapPosts({
                  apiHost: this.client.apiHost,
                  fetch,
                })
              : Promise.resolve([]),
          ]);
        balance = nextBalance;
        instances = await Promise.all(
          rawInstances.map(async (instance: InstanceMessage) => {
            const inspected = this.canSkipRuntimeRefresh(instance)
              ? {
                  details: {
                    messageStatus: String(
                      instance.status ??
                        (instance.confirmed ? "processed" : "pending"),
                    ).toLowerCase(),
                    allocationSource: null,
                    crnUrl: null,
                    hostIpv4: null,
                    ipv6: null,
                    vmIpv4: null,
                    webUrl: null,
                    sshCommand: null,
                    proxyHostname: null,
                    mappedPorts: [],
                    execution: null,
                    error: null,
                  },
                  lookup: {
                    allocationFound: false,
                    allocationSource: null,
                    crnUrl: null,
                    webUrl: null,
                    executionPayloadFound: false,
                    executionLookupBlocked: false,
                    executionLookupRequestUrl: null,
                    executionLookupVersion: null,
                  },
                }
              : await inspectInstanceRuntime({
                  client: this.client,
                  instance,
                  crns,
                });
            const details = inspected.details;

            const mergedDetails = this.mergeRememberedRuntimeDetails(
              instance.item_hash,
              details,
            );
            if (
              this.debugEnabled &&
              instance.item_hash === this.state.lastDeploymentHash
            ) {
              this.trace("runtime:inspect-result", {
                itemHash: instance.item_hash,
                messageStatus: details.messageStatus,
                hostIpv4: details.hostIpv4,
                vmIpv4: details.vmIpv4,
                mappedPorts: details.mappedPorts,
                error: details.error,
                lookup: inspected.lookup,
              });
            }
            this.rememberRuntimeDetails(instance.item_hash, mergedDetails);
            this.noteRuntimeRefreshResult(instance, mergedDetails);

            return {
              instance,
              details: mergedDetails,
            };
          }),
        );
        const normalizedWalletAddress = this.state.wallet.address.toLowerCase();
        const activeInstanceHashes = new Set(
          instances.map((entry) => entry.instance.item_hash),
        );
        bootstrapRegistrations = selectCurrentRelayBootstrapPosts(
          rawBootstrapPosts,
        )
          .filter((entry): boolean =>
            relayBootstrapMatchesCurrentWallet(
              entry,
              normalizedWalletAddress,
              activeInstanceHashes,
            ),
          )
          .map((entry): CompactBootstrapRegistrationRecord => {
            const instanceItemHash = relayBootstrapInstanceItemHash(entry);
            const messageHash = entry.itemHash ?? entry.hash ?? null;
            return {
              messageHash,
              hash: entry.hash ?? null,
              itemHash: entry.itemHash ?? null,
              address: entry.address ?? null,
              time: entry.time ?? null,
              instanceItemHash,
              confirmed: Boolean(
                instanceItemHash && activeInstanceHashes.has(instanceItemHash),
              ),
              content: entry.content
                ? {
                    peerId: entry.content.peerId,
                    registrationId: entry.content.registrationId,
                    multiaddrs: Array.isArray(entry.content.multiaddrs)
                      ? entry.content.multiaddrs
                      : [],
                    browserMultiaddrs: Array.isArray(
                      entry.content.browserMultiaddrs,
                    )
                      ? entry.content.browserMultiaddrs
                      : [],
                    ownerAddress:
                      typeof entry.content.ownerAddress === "string"
                        ? entry.content.ownerAddress
                        : undefined,
                    publisherAddress:
                      typeof entry.content.publisherAddress === "string"
                        ? entry.content.publisherAddress
                        : undefined,
                    updatedAt: entry.content.updatedAt,
                  }
                : null,
            };
          });
        orphanBootstrapRegistrations = bootstrapRegistrations.filter(
          (entry) => !entry.confirmed,
        );
      }

      let rootfsVerified = false;
      let rootfsResolution = null;
      if (manifestState.valid && manifest) {
        rootfsVerified = await verifyRootfsExists(
          manifest.rootfsItemHash,
          this.client.apiHost,
        );
        rootfsResolution = await resolveRootfsReference(
          manifest.rootfsItemHash,
          this.client.apiHost,
        );
      }

      this.patch({
        manifestState,
        manifest,
        manifestSource,
        manifestVersionLabel: formatRootfsVersionLabel(manifest),
        rootfsVerified,
        rootfsResolution,
        rootfsHealth: rootfsHealth({
          manifestState,
          rootfsVerified,
          resolution: rootfsResolution,
        }),
        pricingSummary: {
          ...this.state.pricingSummary,
          pricing: pricingSummary.pricing,
          money: { ...this.state.pricingSummary.money, eurRate },
        },
        balance,
        crns,
        crnSource,
        instances,
        bootstrapRegistrations,
        orphanBootstrapRegistrations,
        busy: { refreshing: false },
        statusText:
          resolvedProfile === "ucan-store"
            ? "Service deployment data ready"
            : "Relay deployment data ready",
      });
      this.trace("refresh:success", {
        manifestValid: manifestState.valid,
        rootfsVerified,
        instances: instances.length,
      });
      this.recomputePricingSummary();
      this.syncLatestDeploymentProgress(instances);
    } catch (error) {
      this.trace("refresh:error", error);
      this.patch({
        busy: { refreshing: false },
        errorText: describeThrown(error),
        statusText: "Refresh failed",
      });
    }
  }

  async deploy(): Promise<void> {
    this.trace("deploy:start", {
      wallet: this.state.wallet.address,
      instanceName: this.state.instanceName,
      tierId: this.state.tierId,
      selectedCrn: this.state.selectedCrn?.name ?? null,
      manifestRootfsItemHash: this.state.manifest?.rootfsItemHash ?? null,
      requiredPortForwards: this.state.manifest?.requiredPortForwards ?? [],
    });
    if (!this.state.wallet.address) {
      this.patch({ errorText: "Connect MetaMask before deploying." });
      return;
    }
    const confidentialStart = this.state.confidential ? this.props.confidentialStart ?? null : null;
    if (this.state.confidential) {
      // Starting a VM that looks confidential but whose launch nobody checks
      // would be worse than not starting.
      if (!confidentialStart) {
        this.patch({
          errorText:
            "This site has not set up confidential starts (confidentialStart: encrypted rootfs, attest relay, attestation WASM).",
        });
        return;
      }
      if (!this.state.confidentialPassphrase) {
        this.patch({ errorText: "Enter the passphrase of the encrypted rootfs to start a confidential VM." });
        return;
      }
    }
    if (
      !this.state.manifest ||
      this.state.rootfsHealth.tone !== "ok" ||
      !this.state.pricingSummary.pricing ||
      !this.state.pricingSummary.tier
    ) {
      this.patch({
        errorText:
          this.state.rootfsHealth.tone === "error"
            ? `Cannot deploy: ${this.state.rootfsHealth.detail ?? this.state.rootfsHealth.label}`
            : "Manifest, rootfs, and pricing must be ready before deploying.",
      });
      return;
    }

    if (deploymentProfileForManifest(this.state.manifest) === "ucan-store") {
      const draftErrors = draftUcanStoreBootstrapErrors({
        input: this.state.ucanStoreBootstrap,
        operatorAddress: this.state.wallet.address,
      });
      if (draftErrors.length > 0) {
        this.patch({ errorText: draftErrors[0] });
        return;
      }
    }

    this.patch({
      busy: { deploying: true },
      errorText: null,
      statusText: "Broadcasting deployment",
    });

    try {
      this.emitProgress({
        stage: "validating",
        label: "Validating deployment",
        progress: 5,
        status: "info",
        detail: "Checking wallet, manifest, rootfs, pricing, and SSH key.",
      });
      const spec = tierSpec(
        this.state.pricingSummary.pricing,
        this.state.pricingSummary.tier,
      );
      const compatibleCrns = compatibleCrnsForTier(this.state.crns, {
        ...this.state,
        pricingSummary: {
          ...this.state.pricingSummary,
          pricing: this.state.pricingSummary.pricing,
          tier: this.state.pricingSummary.tier,
        },
      } as SponsorRelayState);
      const preferredCrnHash = this.state.selectedCrn?.hash ?? null;
      const pinnedFirst = [
        ...compatibleCrns.filter((crn) => crn.hash === preferredCrnHash),
        ...compatibleCrns.filter((crn) => crn.hash !== preferredCrnHash),
      ];
      // Nodes whose chip AMD has no certificate for go last on a confidential
      // start (unverifiable-crns.ts), so a known dead end is not the first try.
      const rankedCrns = (
        this.state.confidential
          ? demoteUnverifiableCrns(
              pinnedFirst,
              unverifiableCrnHashes(this.props.confidentialStart?.refusedNodesStorageKey),
              this.state.crnPinnedByUser ? preferredCrnHash : null,
            )
          : pinnedFirst
      ).slice(0, 5);

      // Aggregate records are registry entries, not health checks, so a
      // registered-but-dead node would otherwise cost a full attempt. Probing
      // here rather than during refresh keeps the CRN picker rendering
      // immediately — this runs once the user has committed to deploying.
      // A CRN the user pinned themselves is never dropped.
      const orderedCrns =
        this.state.crnSource === "aggregate"
          ? await filterReachableCrns(rankedCrns, {
              limit: rankedCrns.length,
              onDiagnostic: (message) =>
                this.trace("crns:probe", { message }),
            }).then((reachable) =>
              preferredCrnHash &&
              !reachable.some((crn) => crn.hash === preferredCrnHash)
                ? [
                    ...rankedCrns.filter(
                      (crn) => crn.hash === preferredCrnHash,
                    ),
                    ...reachable,
                  ]
                : reachable,
            )
          : rankedCrns;

      if (orderedCrns.length === 0) {
        throw new Error(
          "No compatible CRN is currently available for this tier.",
        );
      }

      // A confidential start pins the launch measurements in the INSTANCE
      // message. They are computed here for this wallet (the same for every
      // node attempt), so what is later attested is what this browser decided.
      let attestWasm: AttestWasm | null = null;
      let trustedExecution: SnpTrustedExecution | null = null;
      if (confidentialStart) {
        this.emitProgress({
          stage: "preparing-confidential",
          label: "Preparing the confidential launch",
          progress: 10,
          status: "info",
          detail: "Loading the attestation module.",
        });
        attestWasm = await confidentialStart.loadWasm();
        trustedExecution = await confidentialTrustedExecution({
          wasm: attestWasm,
          owner: this.state.wallet.address,
          vcpus: spec.vcpus,
          runtimeName: confidentialStart.runtimeName,
          apiHost: this.client.apiHost,
          onProgress: ({ detail }) =>
            this.emitProgress({
              stage: "preparing-confidential",
              label: "Preparing the confidential launch",
              progress: 12,
              status: "info",
              detail,
            }),
        });
        this.trace("deploy:confidential-measurements", trustedExecution);
      }
      const rootfsItemHash = confidentialStart?.rootfsItemHash ?? this.state.manifest.rootfsItemHash;
      const rootfsSizeMiB = Math.max(
        confidentialStart?.rootfsSizeMiB ?? 0,
        this.state.manifest.rootfsSizeMiB,
        spec.diskMiB,
      );

      const attemptErrors: string[] = [];
      let lastError: Error | null = null;

      for (const [candidateIndex, candidateCrn] of orderedCrns.entries()) {
        let attemptItemHash: string | null = null;
        let attemptDeploymentToken: string | null = null;
        let attemptSetupSecret: string | null = null;
        let attemptProfile: ReturnType<typeof deploymentProfileForManifest> =
          null;
        const crnAttemptLabel = `CRN ${candidateIndex + 1}/${orderedCrns.length}`;
        const crnDisplayName = candidateCrn.name ?? candidateCrn.hash;

        this.emitProgress({
          stage: "selecting-crn",
          label: `Selecting ${crnAttemptLabel}`,
          progress: 18,
          status: "info",
          detail: `Trying ${crnDisplayName}`,
        });

        try {
          const profile = deploymentProfileForManifest(this.state.manifest);
          attemptProfile = profile;
          const deploySshPublicKey = usesBootstrapConfigAggregate(this.state.manifest)
            ? appendDeploymentTokenToSshPublicKey(
                this.state.sshPublicKey.trim(),
                this.state.wallet.address,
                (attemptDeploymentToken = createDeploymentToken()),
              )
            : this.state.sshPublicKey.trim();
          // The guest takes its configuration only from whoever holds this
          // secret; the INSTANCE message carries just its digest.
          attemptSetupSecret = createSetupSecret();
          const sshPublicKey = appendSetupMarkerToSshPublicKey(
            deploySshPublicKey,
            this.state.wallet.address,
            await setupSecretDigest(attemptSetupSecret),
          );

          const content = createInstanceContent({
            address: this.state.wallet.address,
            name: this.state.instanceName.trim(),
            sshPublicKey,
            rootfsItemHash,
            rootfsSizeMiB,
            vcpus: spec.vcpus,
            memoryMiB: spec.memoryMiB,
            rootfsVersion: this.state.manifest.version,
            crnHash: candidateCrn.hash,
            trustedExecution: trustedExecution ?? undefined,
          });

          const result = await deploySharedInstance({
            sender: this.state.wallet.address,
            content,
            hasher: sha256Hex,
            signer: personalSign,
            fetch: (url, init) => fetch(url, init),
            apiHost: this.client.apiHost,
            sync: false,
            onProgress: (event) => {
              this.emitProgress(event);
            },
          });

          attemptItemHash = result.itemHash;
          this.patch({
            statusText: `Deployment submitted: ${result.itemHash}`,
            lastDeploymentHash: result.itemHash,
          });
          this.trace("deploy:broadcasted", {
            ...result,
            crnHash: candidateCrn.hash,
            crnName: candidateCrn.name,
          });
          this.lastCompletedDeploymentHash = null;

          const inspection = await waitForDeploymentResult(result.itemHash, {
            rootfsRef: rootfsItemHash,
            apiHost: this.client.apiHost,
            fetch: (url, init) => fetch(url, init),
            attempts: UI_DEPLOY_WAIT_ATTEMPTS,
            delayMs: UI_DEPLOY_WAIT_DELAY_MS,
            onAttempt: (inspectionResult, attempt, attempts) => {
              if (inspectionResult.status === "processed") {
                this.emitProgress({
                  stage: "deployment-confirmed",
                  label: "Deployment accepted by Aleph",
                  progress: 82,
                  status: "success",
                  itemHash: result.itemHash,
                  detail: `Aleph processing ${attempt}/${attempts}: instance message processed.`,
                });
                return;
              }

              if (inspectionResult.status === "rejected") {
                this.emitProgress({
                  stage: "deployment-rejected",
                  label: "Deployment rejected",
                  progress: 100,
                  status: "error",
                  itemHash: result.itemHash,
                  detail:
                    inspectionResult.rejectionReason ??
                    "Aleph rejected the deployment.",
                  error:
                    inspectionResult.rejectionReason ??
                    "Aleph rejected the deployment.",
                });
                return;
              }

              this.emitProgress({
                stage: "waiting-for-aleph",
                label: "Waiting for Aleph",
                progress: 76,
                status: "info",
                itemHash: result.itemHash,
                detail: `Aleph processing ${attempt}/${attempts}: waiting for the instance message to be processed.`,
              });
            },
          });

          if (inspection.status !== "processed") {
            throw new Error(
              inspection.rejectionReason ??
                `Deployment ${result.itemHash} stayed ${inspection.status} on Aleph.`,
            );
          }
          this.trace("deploy:aleph-processed", inspection);

          if ((this.state.manifest.requiredPortForwards?.length ?? 0) > 0) {
            this.emitProgress({
              stage: "refreshing-instances",
              label: "Publishing port forwards",
              progress: 86,
              status: "info",
              itemHash: result.itemHash,
              detail:
                "Publishing the required Aleph port-forward aggregate from the manifest.",
            });
            await ensureInstancePortForwards({
              sender: this.state.wallet.address,
              instanceItemHash: result.itemHash,
              manifest: toSharedRootfsManifest(this.state.manifest),
              signer: personalSign,
              hasher: sha256Hex,
              fetch: (url, init) => fetch(url, init),
              apiHost: this.client.apiHost,
              sync: true,
            });
            this.trace("deploy:port-forwards-published", {
              itemHash: result.itemHash,
              requiredPortForwards: this.state.manifest.requiredPortForwards,
            });
          }

          if (candidateCrn.address) {
            this.trace("deploy:notifying-crn", {
              itemHash: result.itemHash,
              crnName: candidateCrn.name,
              crnHash: candidateCrn.hash,
              crnUrl: candidateCrn.address,
            });
            const notifyResult = await notifyCrnAllocationWithRetry({
              crnUrl: candidateCrn.address,
              itemHash: result.itemHash,
              fetch: (url, init) => fetch(url, init),
              onProgress: (event) => {
                this.emitProgress(event);
              },
            });
            // A rejected allocation (e.g. 503 "This CRN cannot host the
            // requested instance at this time") previously fell through to
            // "deployment confirmed": the VM never started, only the browser
            // fallback bootstrap registration existed, and consumers dialed a
            // relay that never existed. Throwing here routes the attempt into
            // the existing per-CRN failover (cleanup + next candidate).
            if (notifyResult.status === "unconfirmed") {
              throw new Error(
                `CRN ${crnDisplayName} did not accept the allocation for ${result.itemHash}: ${notifyResult.reason ?? "allocation notify was not confirmed"}`,
              );
            }
          }

          if (confidentialStart && attestWasm && trustedExecution) {
            // Verify the guest against AMD through the attest relay, then
            // unlock it: the passphrase leaves this browser only over the
            // attested channel, and only with the wallet's signature. A failed
            // attestation throws into the per-node failover (forget, next).
            const unlocked = await unlockInstance({
              wasm: attestWasm,
              relayUrl: confidentialStart.relayUrl,
              crnHash: candidateCrn.hash,
              instanceItemHash: result.itemHash,
              trustedExecution,
              passphrase: this.state.confidentialPassphrase,
              // The rootfs ignores the INSTANCE's authorized_keys (no
              // cloud-init), so the key, with the bootstrap token, comes here.
              secrets: { authorized_keys: `${sshPublicKey}\n` },
              sign: (payload) => personalSign(this.state.wallet.address as string, payload),
              onProgress: ({ phase, detail }) =>
                this.emitProgress({
                  stage: phase === "unlock" ? "unlocking-guest" : "attesting-guest",
                  label: phase === "unlock" ? "Unlocking the confidential VM" : "Attesting the confidential VM",
                  progress: phase === "unlock" ? 89 : 87,
                  status: "info",
                  itemHash: result.itemHash,
                  detail,
                }),
            });
            this.patch({ confidentialPassphrase: "" });
            this.trace("deploy:confidential-unlocked", unlocked);
            this.emitProgress({
              stage: "unlocking-guest",
              label: "Confidential VM attested and unlocked",
              progress: 89,
              status: "success",
              itemHash: result.itemHash,
              detail: `Measurement ${unlocked.measurement.slice(0, 16)}…, policy ${unlocked.policy}, TCB bootloader ${unlocked.launchTcb.bootloader} snp ${unlocked.launchTcb.snp} microcode ${unlocked.launchTcb.microcode}.`,
            });
          }

          this.emitProgress({
            stage: "deployment-confirmed",
            label: "Waiting for runtime",
            progress: 90,
            status: "warning",
            itemHash: result.itemHash,
            detail:
              "Aleph accepted the deployment. Waiting for runtime networking and mapped ports.",
          });

          const runtime = await waitForVmRuntime({
            itemHash: result.itemHash,
            fetch: (url, init) => fetch(url, init),
            crnHash: candidateCrn.hash,
            crns: this.state.crns,
            crnListUrl: this.props.crnListUrl,
            requirePublicGuestIpv6ForProxy: true,
            attempts: UI_RUNTIME_WAIT_ATTEMPTS,
            delayMs: UI_RUNTIME_WAIT_DELAY_MS,
            onAttempt: (runtime, attempt, attempts) => {
              if (runtime.diagnostics?.state === "ready") {
                this.emitProgress({
                  stage: "deployment-confirmed",
                  label: "Runtime ready",
                  progress: 92,
                  status: "info",
                  itemHash: result.itemHash,
                  detail: `Runtime ${attempt}/${attempts}: networking and mapped ports are now available.`,
                });
                return;
              }

              if (
                runtime.diagnostics?.state === "execution-invalid-public-ipv6"
              ) {
                this.emitProgress({
                  stage: "deployment-confirmed",
                  label: "Rejecting unusable runtime",
                  progress: 91,
                  status: "warning",
                  itemHash: result.itemHash,
                  detail: runtime.diagnostics?.reason
                    ? `Runtime ${attempt}/${attempts}: ${runtime.diagnostics.reason} Cleaning up this CRN attempt before retrying another relay host.`
                    : `Runtime ${attempt}/${attempts}: the CRN exposed unusable guest networking. Cleaning up this CRN attempt before retrying another relay host.`,
                });
                return;
              }

              this.emitProgress({
                stage: "deployment-confirmed",
                label: "Waiting for runtime",
                progress: 90,
                status: "warning",
                itemHash: result.itemHash,
                detail: runtime.diagnostics?.reason
                  ? `Runtime ${attempt}/${attempts}: ${runtime.diagnostics.reason}`
                  : `Runtime ${attempt}/${attempts}: waiting for CRN runtime networking and mapped ports.`,
              });
            },
          });

          if (runtime.diagnostics?.state !== "ready") {
            throw new Error(
              runtime.diagnostics?.reason ??
                "Deployment was processed, but runtime networking never exposed mapped ports.",
            );
          }
          this.trace("deploy:runtime-ready", runtime);
          this.rememberRuntimeDetails(result.itemHash, {
            messageStatus: "processed",
            allocationSource: runtime.allocation?.source ?? null,
            crnUrl:
              runtime.allocation?.crnUrl ?? runtime.execution?.crnUrl ?? null,
            hostIpv4: runtime.hostIpv4 ?? null,
            ipv6: runtime.ipv6 ?? null,
            vmIpv4: runtime.execution?.networking?.ipv4_ip ?? null,
            webUrl:
              runtime.webAccessUrl ??
              runtime.proxyUrl ??
              runtime.execution?.networking?.proxy_url ??
              null,
            sshCommand: runtime.sshCommand ?? null,
            proxyHostname: hostnameOfUrl(
              runtime.proxyUrl ??
                runtime.webAccessUrl ??
                runtime.execution?.networking?.proxy_url ??
                null,
            ),
            mappedPorts:
              runtime.execution != null
                ? mappedPorts(runtime.execution)
                : runtimeMappedPorts(runtime.mappedPorts),
            execution: runtime.execution ?? null,
            error: null,
          });

          await this.configureRelayBootstrapRegistration({
            itemHash: result.itemHash,
            runtime,
            deploymentToken: attemptDeploymentToken,
            setupSecret: attemptSetupSecret,
            crnUrl: candidateCrn.address ?? null,
          });

          this.patch({
            busy: { deploying: false },
          });

          this.emitProgress({
            stage: "refreshing-instances",
            label: "Refreshing instances",
            progress: 99,
            status: "info",
            itemHash: result.itemHash,
            detail: "Reloading deployments and runtime state.",
          });
          await this.refresh();
          this.lastCompletedDeploymentHash = result.itemHash;
          this.emitProgress({
            stage: "completed",
            label: deploymentReadyLabel(attemptProfile),
            progress: 100,
            status: "success",
            itemHash: result.itemHash,
            detail: deploymentReadyDetail(
              attemptProfile,
              "Relay runtime, setup, metadata, and bootstrap registration are confirmed.",
            ),
          });
          return;
        } catch (error) {
          // `new Error(String(error))` is where five CRN failures became five
          // `[object Object]`. Whatever was thrown, this keeps it readable and
          // keeps the original reachable through `cause`.
          lastError =
            error instanceof Error ? error : new Error(describeThrown(error), { cause: error });
          const attemptLabel = crnDisplayName;
          const failedDueToInvalidIpv6 =
            /not globally routable|public guest IPv6/i.test(lastError.message);
          attemptErrors.push(`${attemptLabel}: ${lastError.message}`);
          if (this.state.confidential && isUnverifiableNodeError(lastError.message)) {
            rememberUnverifiableCrn(candidateCrn.hash, confidentialStart?.refusedNodesStorageKey);
          }
          this.trace("deploy:crn-attempt-error", {
            crnHash: candidateCrn.hash,
            crnName: candidateCrn.name,
            itemHash: attemptItemHash,
            error: lastError.message,
          });

          if (
            attemptItemHash &&
            attemptDeploymentToken &&
            attemptProfile &&
            !failedDueToInvalidIpv6
          ) {
            try {
              const latestRuntime = await fetchVmRuntime({
                itemHash: attemptItemHash,
                fetch: (url, init) => fetch(url, init),
                crnHash: candidateCrn.hash,
                crns: this.state.crns,
                crnListUrl: this.props.crnListUrl,
                requirePublicGuestIpv6ForProxy: true,
              });

              // This CRN-error recovery reconciles a registration from a
              // fresh metadata read. Only do that read when it can be HTTPS
              // safe: uc-go-peer serves metadata over its proxy; an
              // aggregate-handoff image (orbitdb-relay) has no HTTPS metadata
              // endpoint, so reading it here would be a plain-HTTP guest fetch
              // — blocked as mixed content on an HTTPS origin. Skip it; the
              // primary signal path is the metadata source for those images.
              const canReconcileMetadataSecurely =
                attemptProfile === "uc-go-peer" &&
                Boolean(latestRuntime.proxyUrl);
              const mayReadMetadata =
                canReconcileMetadataSecurely ||
                !usesBootstrapConfigAggregate(this.state.manifest);
              if (latestRuntime.diagnostics?.state === "ready" && mayReadMetadata) {
                const reconciledRelayMetadata =
                  await fetchRelayMetadataForRuntime({
                    runtime: latestRuntime,
                    fetch: (url, init) => fetch(url, init),
                    preferSecureMetadata: canReconcileMetadataSecurely,
                    attempts: 3,
                    delayMs: 1000,
                    timeoutMs: 15000,
                  }).catch(() => null);

                if (reconciledRelayMetadata) {
                  const registrationId = createRelayBootstrapRegistrationId(
                    attemptProfile,
                    this.state.instanceName.trim(),
                    attemptItemHash,
                  );
                  const visibleRegistration =
                    await waitForRelayBootstrapRegistration({
                      registrationId,
                      peerId: reconciledRelayMetadata.peerId,
                      fetch: asJsonFetch,
                      apiHost: this.client.apiHost,
                      attempts: 3,
                      delayMs: 1000,
                    }).catch(() => null);

                  if (visibleRegistration) {
                    this.trace("deploy:recovered-after-error", {
                      itemHash: attemptItemHash,
                      registrationId,
                      peerId: reconciledRelayMetadata.peerId,
                      error: lastError.message,
                    });
                    this.rememberRuntimeDetails(attemptItemHash, {
                      messageStatus: "processed",
                      allocationSource:
                        latestRuntime.allocation?.source ?? null,
                      crnUrl:
                        latestRuntime.allocation?.crnUrl ??
                        latestRuntime.execution?.crnUrl ??
                        null,
                      hostIpv4: latestRuntime.hostIpv4 ?? null,
                      ipv6: latestRuntime.ipv6 ?? null,
                      vmIpv4:
                        latestRuntime.execution?.networking?.ipv4_ip ?? null,
                      webUrl:
                        latestRuntime.webAccessUrl ??
                        latestRuntime.proxyUrl ??
                        latestRuntime.execution?.networking?.proxy_url ??
                        null,
                      sshCommand: latestRuntime.sshCommand ?? null,
                      proxyHostname: hostnameOfUrl(
                        latestRuntime.proxyUrl ??
                          latestRuntime.webAccessUrl ??
                          latestRuntime.execution?.networking?.proxy_url ??
                          null,
                      ),
                      mappedPorts:
                        latestRuntime.execution != null
                          ? mappedPorts(latestRuntime.execution)
                          : runtimeMappedPorts(latestRuntime.mappedPorts),
                      execution: latestRuntime.execution ?? null,
                      error: null,
                    });
                    this.patch({
                      busy: { deploying: false },
                    });
                    await this.refresh();
                    this.lastCompletedDeploymentHash = attemptItemHash;
                    this.emitProgress({
                      stage: "completed",
                      label: deploymentReadyLabel(attemptProfile),
                      progress: 100,
                      status: "success",
                      itemHash: attemptItemHash,
                      detail: deploymentReadyDetail(
                        attemptProfile,
                        "The relay completed startup after a transient UI polling error. Runtime and bootstrap registration are confirmed.",
                      ),
                    });
                    return;
                  }
                }
              }
            } catch (reconcileError) {
              this.trace("deploy:recovery-check-error", {
                itemHash: attemptItemHash,
                error:
                  reconcileError instanceof Error
                    ? reconcileError.message
                    : String(reconcileError),
              });
            }

            await this.refresh().catch(() => undefined);
            const recoveredRegistration =
              this.state.bootstrapRegistrations.some(
                (entry) =>
                  entry.instanceItemHash === attemptItemHash && entry.confirmed,
              );

            if (recoveredRegistration) {
              this.trace("deploy:recovered-from-refresh-state", {
                itemHash: attemptItemHash,
                error: lastError.message,
              });
              this.patch({
                busy: { deploying: false },
              });
              this.lastCompletedDeploymentHash = attemptItemHash;
              this.emitProgress({
                stage: "completed",
                label: deploymentReadyLabel(attemptProfile),
                progress: 100,
                status: "success",
                itemHash: attemptItemHash,
                detail: deploymentReadyDetail(
                  attemptProfile,
                  "The relay completed startup after a transient browser-side polling error. Runtime and bootstrap registration are confirmed.",
                ),
              });
              return;
            }
          }

          if (attemptItemHash) {
            this.emitProgress({
              stage: "deployment-confirmed",
              label: failedDueToInvalidIpv6
                ? "Rejecting unusable runtime"
                : "Cleaning up failed attempt",
              progress: failedDueToInvalidIpv6 ? 91 : 16,
              status: "warning",
              itemHash: attemptItemHash,
              detail: failedDueToInvalidIpv6
                ? `${attemptLabel} exposed runtime networking that cannot support proxy-backed HTTPS. Cleaning up this attempt before retrying another CRN.`
                : `${attemptLabel} failed: ${lastError.message} Cleaning up this attempt before retrying another CRN.`,
            });
            if (attemptDeploymentToken) {
              let cleanupAggregateItemHash: string | null = null;
              this.emitProgress({
                stage: "deployment-confirmed",
                label: "Cleaning up failed attempt",
                progress: 17,
                status: "warning",
                itemHash: attemptItemHash,
                detail:
                  "Removing bootstrap configuration for the failed attempt. MetaMask may request a cleanup signature.",
              });
              this.trace("deploy:bootstrap-config-cleanup-start", {
                itemHash: attemptItemHash,
                deploymentToken: attemptDeploymentToken,
              });
              await deleteVmBootstrapConfig({
                sender: this.state.wallet.address,
                deploymentToken: attemptDeploymentToken,
                signer: personalSign,
                hasher: sha256Hex,
                fetch: asJsonFetch,
                apiHost: this.client.apiHost,
                sync: true,
              })
                .then((cleanupResult) => {
                  cleanupAggregateItemHash = cleanupResult.aggregateItemHash;
                  this.trace("deploy:bootstrap-config-cleanup-complete", {
                    itemHash: attemptItemHash,
                    deploymentToken: attemptDeploymentToken,
                    aggregateItemHash: cleanupResult.aggregateItemHash,
                    aggregateStatus: cleanupResult.aggregateStatus,
                  });
                })
                .catch((cleanupError) => {
                  this.trace("deploy:bootstrap-config-cleanup-error", {
                    itemHash: attemptItemHash,
                    deploymentToken: attemptDeploymentToken,
                    error:
                      cleanupError instanceof Error
                        ? cleanupError.message
                        : String(cleanupError),
                  });
                });

              await this.cleanupStaleVmBootstrapConfigHistory({
                itemHash: attemptItemHash,
                currentAggregateItemHash: cleanupAggregateItemHash,
                stage: "deployment-confirmed",
                progress: 18,
              });
            }
            this.emitProgress({
              stage: "deployment-confirmed",
              label: "Cleaning up failed attempt",
              progress: 18,
              status: "warning",
              itemHash: attemptItemHash,
              detail:
                "Forgetting the failed deployment attempt on Aleph. MetaMask may request another cleanup signature.",
            });
            this.trace("deploy:forget-failed-attempt-start", {
              itemHash: attemptItemHash,
              crnHash: candidateCrn.hash,
              crnName: candidateCrn.name,
            });
            await forgetAlephMessages({
              sender: this.state.wallet.address,
              hashes: [attemptItemHash],
              reason: `Discard failed Relay Button deployment attempt on ${attemptLabel}`,
              signer: personalSign,
              hasher: sha256Hex,
              fetch: (url, init) =>
                fetch(url, init).then(async (response) => ({
                  ok: response.ok,
                  status: response.status,
                  json: async () => await response.json(),
                })),
              apiHost: this.client.apiHost,
            }).catch((cleanupError) => {
              this.trace("deploy:cleanup-error", {
                itemHash: attemptItemHash,
                error:
                  cleanupError instanceof Error
                    ? cleanupError.message
                    : String(cleanupError),
              });
            });
            this.trace("deploy:forget-failed-attempt-complete", {
              itemHash: attemptItemHash,
              crnHash: candidateCrn.hash,
              crnName: candidateCrn.name,
            });
          }

          if (candidateIndex < orderedCrns.length - 1) {
            this.emitProgress({
              stage: "selecting-crn",
              label: "Retrying on next CRN",
              progress: 20,
              status: "warning",
              itemHash: attemptItemHash,
              detail: `${attemptLabel} was discarded: ${lastError.message}`,
              error: lastError.message,
            });
            continue;
          }
        }
      }

      throw new Error(
        attemptErrors.length > 0
          ? `All compatible CRNs failed. ${attemptErrors.join(" | ")}`
          : (lastError?.message ?? "All compatible CRNs failed."),
      );
    } catch (error) {
      const message = deploymentFailureMessage(error, this.lastProgressLabel);
      this.trace("deploy:error", {
        message,
        stage: this.lastProgressLabel,
        error,
      });
      this.patch({
        confidentialPassphrase: "",
        busy: { deploying: false },
        errorText: message,
        statusText: "Deployment failed",
      });
      this.emitProgress({
        stage: "error",
        label: "Deployment failed",
        progress: 100,
        status: "error",
        error: message,
      });
    }
  }

  /**
   * Read one deployment's own address document over its HTTPS proxy.
   *
   * The mapped ports are plain HTTP, which a browser on an HTTPS page refuses to
   * fetch, so the proxy hostname is the only way in. Deliberately single-shot:
   * unlike the deploy-time readiness probe this backs a button someone pressed,
   * and a caller who wants newer data presses it again.
   */
  async loadInstanceAddresses(
    instanceHash: string,
    options: { force?: boolean } = {},
  ): Promise<void> {
    const existing = this.state.instanceAddresses[instanceHash];
    if (!options.force && existing && existing.status !== "idle") return;

    const record = this.state.instances.find(
      (entry) => entry.instance.item_hash === instanceHash,
    );
    const proxyHostname = record?.details.proxyHostname ?? null;
    if (!proxyHostname) {
      this.patchInstanceAddresses(instanceHash, {
        ...emptyInstanceAddresses(),
        status: "unsupported",
        error:
          "This deployment has no HTTPS proxy hostname yet, so its addresses cannot be read from the browser.",
      });
      return;
    }

    const sourceUrl = `https://${proxyHostname}/multiaddrs`;
    this.patchInstanceAddresses(instanceHash, {
      ...(existing ?? emptyInstanceAddresses()),
      status: "loading",
      sourceUrl,
      error: null,
    });

    const abort = new AbortController();
    const timeout = globalThis.setTimeout(
      () => abort.abort(),
      INSTANCE_ADDRESS_TIMEOUT_MS,
    );

    try {
      let response: Response;
      try {
        response = await fetch(sourceUrl, {
          cache: "no-cache",
          signal: abort.signal,
        });
      } finally {
        globalThis.clearTimeout(timeout);
      }

      if (response.status === 404) {
        // A profile that publishes no address document at all. Say so, rather
        // than render an empty list that reads as "this relay has no addresses".
        this.patchInstanceAddresses(instanceHash, {
          ...emptyInstanceAddresses(),
          status: "unsupported",
          sourceUrl,
          fetchedAt: Date.now(),
          error: "This profile does not publish an address document.",
        });
        return;
      }
      if (!response.ok) {
        throw new Error(`${sourceUrl} answered ${response.status}.`);
      }

      const payload = (await response.json()) as Record<string, unknown>;
      this.patchInstanceAddresses(instanceHash, {
        ...parseInstanceAddressPayload(payload),
        status: "ready",
        sourceUrl,
        fetchedAt: Date.now(),
        error: null,
      });
    } catch (error) {
      this.patchInstanceAddresses(instanceHash, {
        ...(this.state.instanceAddresses[instanceHash] ??
          emptyInstanceAddresses()),
        status: "error",
        sourceUrl,
        error: describeInstanceAddressFailure(error, sourceUrl),
      });
    }
  }

  private patchInstanceAddresses(
    instanceHash: string,
    value: SponsorRelayInstanceAddresses,
  ) {
    this.patch({
      instanceAddresses: {
        ...this.state.instanceAddresses,
        [instanceHash]: value,
      },
    });
  }

  async deleteInstance(instanceHash: string): Promise<void> {
    this.trace("delete:start", { instanceHash });
    if (!this.state.wallet.address) {
      this.patch({ errorText: "Connect MetaMask before deleting instances." });
      return;
    }

    const linkedRegistrationHashes = Array.from(
      new Set(
        this.state.bootstrapRegistrations
          .filter(
            (entry) =>
              entry.instanceItemHash === instanceHash &&
              entry.address?.toLowerCase() ===
                this.state.wallet.address?.toLowerCase(),
          )
          .map(
            (entry) =>
              entry.messageHash?.trim() ??
              entry.itemHash?.trim() ??
              entry.hash?.trim() ??
              null,
          )
          .filter((value): value is string => Boolean(value)),
      ),
    );
    const hashesToForget = Array.from(
      new Set([instanceHash, ...linkedRegistrationHashes]),
    );
    const linkedRegistrationCount = linkedRegistrationHashes.length;
    const knownInstance = this.state.instances.find(
      (entry) => entry.instance.item_hash === instanceHash,
    );

    this.patch({
      busy: { deletingInstanceHash: instanceHash },
      errorText: null,
      statusText: `Deleting ${instanceHash}`,
    });

    try {
      this.emitProgress({
        stage: "validating",
        label: "Resolving CRN for delete",
        progress: 6,
        status: "warning",
        itemHash: instanceHash,
        detail:
          linkedRegistrationCount > 0
            ? `Preparing CRN erase and Aleph FORGET for the instance and ${linkedRegistrationCount} linked bootstrap registration${linkedRegistrationCount === 1 ? "" : "s"}.`
            : "Preparing CRN erase and Aleph FORGET.",
      });
      const eraseResult = await eraseInstanceOnCrn({
        sender: this.state.wallet.address,
        signer: personalSign,
        instanceHash,
        fetch: asJsonFetch,
        apiHost: this.client.apiHost,
        crnUrl: knownInstance?.details.crnUrl,
        crnHash:
          knownInstance?.instance.content?.requirements?.node?.node_hash ??
          null,
        crnListUrl: this.props.crnListUrl,
        schedulerAllocationUrl: this.client.schedulerApiHost
          ? `${this.client.schedulerApiHost.replace(/\/+$/u, "")}/api/v0/allocation`
          : undefined,
      });
      this.emitProgress({
        stage: "broadcasting-delete",
        label:
          eraseResult.status === "erased"
            ? "Erased VM on CRN"
            : eraseResult.status === "missing"
              ? "VM already absent on CRN"
              : "CRN erase skipped",
        progress: 34,
        status: eraseResult.status === "skipped" ? "warning" : "info",
        itemHash: instanceHash,
        detail:
          eraseResult.status === "erased"
            ? `Erased runtime on ${eraseResult.crnUrl ?? "selected CRN"} before sending FORGET.`
            : eraseResult.status === "missing"
              ? `The CRN no longer reports this VM on ${eraseResult.crnUrl ?? "the selected node"}, so the delete flow can continue with FORGET.`
              : "Could not resolve a CRN endpoint for this instance, so the delete flow is falling back to FORGET-only cleanup.",
      });
      await forgetAlephMessages({
        sender: this.state.wallet.address,
        hashes: hashesToForget,
        reason:
          linkedRegistrationCount > 0
            ? `Deleted instance and ${linkedRegistrationCount} linked relay bootstrap registration${linkedRegistrationCount === 1 ? "" : "s"} from Relay Button panel`
            : "Deleted from Relay Button panel",
        signer: personalSign,
        hasher: sha256Hex,
        fetch: asJsonFetch,
        apiHost: this.client.apiHost,
        onProgress: (event) => {
          this.emitProgress(event);
        },
      });

      this.patch({
        busy: { deletingInstanceHash: null },
        statusText: `Deletion submitted for ${instanceHash}`,
      });
      this.emitProgress({
        stage: "refreshing-instances",
        label: "Refreshing instances after delete",
        progress: 92,
        status: "info",
        itemHash: instanceHash,
        detail:
          linkedRegistrationCount > 0
            ? "Reloading current deployments and relay bootstrap registrations."
            : "Reloading current deployments.",
      });
      await this.refresh();
      this.trace("delete:submitted", {
        instanceHash,
        linkedRegistrationHashes,
      });
      this.emitProgress({
        stage: "completed",
        label: "Delete completed",
        progress: 100,
        status: "success",
        itemHash: instanceHash,
        detail:
          linkedRegistrationCount > 0
            ? `Delete request submitted, including ${linkedRegistrationCount} linked bootstrap registration${linkedRegistrationCount === 1 ? "" : "s"}, and state refreshed.`
            : "Delete request submitted and deployments refreshed.",
        error: null,
      });
    } catch (error) {
      this.trace("delete:error", error);
      this.patch({
        busy: { deletingInstanceHash: null },
        errorText: describeThrown(error),
        statusText: "Delete failed",
      });
    }
  }

  async deleteBootstrapRegistration(registrationHash: string): Promise<void> {
    this.trace("registration-delete:start", { registrationHash });
    if (!this.state.wallet.address) {
      this.patch({
        errorText: "Connect MetaMask before forgetting registrations.",
      });
      return;
    }

    this.patch({
      busy: { deletingRegistrationHash: registrationHash },
      errorText: null,
      statusText: `Forgetting registration ${registrationHash}`,
    });

    try {
      this.emitProgress({
        stage: "validating",
        label: "Validating registration cleanup",
        progress: 6,
        status: "warning",
        itemHash: registrationHash,
        detail:
          "Preparing Aleph FORGET message for the orphan bootstrap registration.",
      });
      await forgetAlephMessages({
        sender: this.state.wallet.address,
        hashes: [registrationHash],
        reason:
          "Deleted orphan relay bootstrap registration from Relay Button panel",
        signer: personalSign,
        hasher: sha256Hex,
        fetch: asJsonFetch,
        apiHost: this.client.apiHost,
        onProgress: (event) => {
          this.emitProgress(event);
        },
      });

      this.patch({
        busy: { deletingRegistrationHash: null },
        statusText: `Deletion submitted for ${registrationHash}`,
      });
      this.emitProgress({
        stage: "refreshing-instances",
        label: "Refreshing registrations after delete",
        progress: 92,
        status: "info",
        itemHash: registrationHash,
        detail: "Reloading deployments and relay bootstrap registrations.",
      });
      await this.refresh();
      this.trace("registration-delete:submitted", { registrationHash });
      this.emitProgress({
        stage: "completed",
        label: "Registration cleanup completed",
        progress: 100,
        status: "success",
        itemHash: registrationHash,
        detail:
          "Orphan relay bootstrap registration forgotten and state refreshed.",
        error: null,
      });
    } catch (error) {
      this.trace("registration-delete:error", error);
      this.patch({
        busy: { deletingRegistrationHash: null },
        errorText: describeThrown(error),
        statusText: "Registration cleanup failed",
      });
    }
  }
}

export function createSponsorRelayController(
  props: SponsorRelayProps = {},
): SponsorRelayController {
  return new SponsorRelayController(props);
}
