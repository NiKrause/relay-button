import type {
  RootfsManifest,
  RootfsRequiredPortForward,
  UcanStoreBootstrapPackage,
} from "@le-space/shared-types";
import { validateUcanStoreBootstrapPackage } from "@le-space/shared-types";

import {
  validateRootfsManifest,
  type FetchLike,
} from "../../core/src/index.ts";

import {
  booleanEnv,
  integerEnv,
  jsonEnv,
  optionalEnv,
  requiredEnv,
} from "./env.ts";

export interface DeployPlan {
  profile: string;
  adminDid?: string;
  ucanStoreAdminApiToken?: string;
  ucanStoreBootstrapPackage?: UcanStoreBootstrapPackage;
  privateKey: string;
  bootstrapPublisherPrivateKey: string;
  bootstrapOwnerPrivateKey: string;
  apiHost: string;
  crnListUrl: string;
  /**
   * "auto" reads crns.json and falls back to the corechannel aggregate,
   * "aggregate" skips crns.json entirely.
   */
  crnSource: DeploymentCrnSource;
  name: string;
  sshPublicKey: string;
  rootfsManifestUrl: string;
  rootfsItemHash: string;
  rootfsVersion: string;
  rootfsSizeMiB: number;
  placementStrategy: DeploymentPlacementStrategy;
  crnHash: string;
  preferredCountryCode: string;
  geoCrnLimit: number;
  maxCrnAttempts: number;
  vcpus: number;
  memoryMiB: number;
  seconds: number;
  channel: string;
  /**
   * Channel of the relay bootstrap posts. Not `channel`: that one carries the
   * INSTANCE, port-forward and retention records, while browsers read
   * bootstrap posts from DEFAULT_ALEPH_BOOTSTRAP_CHANNEL unless told otherwise.
   * Empty means that default.
   */
  bootstrapChannel: string;
  instanceCustomDomain: string;
  waitAttempts: number;
  waitDelayMs: number;
  runtimeAttempts: number;
  runtimeDelayMs: number;
  setupAttempts: number;
  setupDelayMs: number;
  verifyAttempts: number;
  verifyDelayMs: number;
  tcpTimeoutMs: number;
  httpTimeoutMs: number;
  metadataAttempts: number;
  metadataDelayMs: number;
  metadataTimeoutMs: number;
  configureTimeoutMs: number;
  enableCaddyProxy: boolean;
  /** orbitdb-relay only: raw IPv6 on the relay's own ports, for a node known to pass it. */
  announcePublicIpv6: boolean;
  autoConfigure: boolean;
  verifyReachability: boolean;
  preserveFailedDeployment: boolean;
  requiredPorts: RootfsRequiredPortForward[];
  publishPortForwards: boolean;
  /**
   * Start an AMD SEV-SNP confidential instance from an already LUKS-encrypted
   * rootfs: only nodes that can take one, created through the aleph CLI (it
   * computes the launch measurements), attested and unlocked before setup.
   */
  confidential: boolean;
  /** LUKS passphrase of the encrypted rootfs; injected only after attestation. */
  luksPassphrase: string;
  /** The aleph CLI binary (aleph-rs) used for the confidential path. */
  alephCli: string;
}

export type DeploymentPlacementStrategy = "scheduler" | "manual";

export type DeploymentCrnSource = "auto" | "aggregate";

function parseCrnSource(
  env: NodeJS.ProcessEnv = process.env,
): DeploymentCrnSource {
  return optionalEnv("ALEPH_VM_CRN_SOURCE", "", env).trim().toLowerCase() ===
    "aggregate"
    ? "aggregate"
    : "auto";
}

function parsePlacementStrategy(
  env: NodeJS.ProcessEnv = process.env,
): DeploymentPlacementStrategy {
  const raw = optionalEnv("ALEPH_VM_PLACEMENT_STRATEGY", "", env)
    .trim()
    .toLowerCase();
  if (!raw) {
    return optionalEnv("ALEPH_VM_CRN_HASH", "", env).trim()
      ? "manual"
      : "scheduler";
  }

  if (raw === "scheduler" || raw === "auto") {
    return "scheduler";
  }
  if (raw === "manual" || raw === "crn" || raw === "crn-list") {
    return "manual";
  }

  throw new Error(
    "ALEPH_VM_PLACEMENT_STRATEGY must be scheduler, auto, manual, crn, or crn-list.",
  );
}

function isValidRequiredPortForward(
  value: unknown,
): value is RootfsRequiredPortForward {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;

  const candidate = value as {
    port?: unknown;
    tcp?: unknown;
    udp?: unknown;
    purpose?: unknown;
  };

  return (
    Number.isInteger(candidate.port) &&
    Number(candidate.port) > 0 &&
    typeof candidate.tcp === "boolean" &&
    typeof candidate.udp === "boolean" &&
    (candidate.purpose == null || typeof candidate.purpose === "string")
  );
}

function parseRequiredPorts(
  env: NodeJS.ProcessEnv = process.env,
): RootfsRequiredPortForward[] {
  const requiredPorts = jsonEnv<unknown>(
    "ALEPH_VM_REQUIRED_PORTS_JSON",
    "[]",
    env,
  );

  if (!Array.isArray(requiredPorts)) {
    throw new Error(
      'ALEPH_VM_REQUIRED_PORTS_JSON must be a JSON array of objects like {"port":22,"tcp":true,"udp":false,"purpose":"SSH"}.',
    );
  }

  const invalidIndex = requiredPorts.findIndex(
    (entry) => !isValidRequiredPortForward(entry),
  );
  if (invalidIndex !== -1) {
    throw new Error(
      `ALEPH_VM_REQUIRED_PORTS_JSON entry ${invalidIndex} is invalid. Expected objects like {"port":22,"tcp":true,"udp":false,"purpose":"SSH"}, not raw port numbers.`,
    );
  }

  return requiredPorts;
}

function parseUcanStoreBootstrapPackage(
  env: NodeJS.ProcessEnv = process.env,
): UcanStoreBootstrapPackage | undefined {
  const raw = optionalEnv("ALEPH_VM_UCAN_STORE_BOOTSTRAP_JSON", "", env).trim();
  if (!raw) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `ALEPH_VM_UCAN_STORE_BOOTSTRAP_JSON must be valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const result = validateUcanStoreBootstrapPackage(parsed);
  if (!result.valid || !result.bootstrapPackage) {
    throw new Error(
      `ALEPH_VM_UCAN_STORE_BOOTSTRAP_JSON is invalid: ${result.errors.join(" ")}`,
    );
  }

  return result.bootstrapPackage;
}

export async function loadRootfsManifestForDeploy(args: {
  manifestUrl: string;
  fetch: FetchLike;
}): Promise<RootfsManifest> {
  const response = await args.fetch(args.manifestUrl, {
    cache: "no-cache",
  });

  if (!response.ok) {
    throw new Error(
      `Rootfs manifest request failed: ${response.status} (${args.manifestUrl})`,
    );
  }

  const payload = (await response.json()) as RootfsManifest;
  const state = validateRootfsManifest(payload);
  if (!state.valid || !state.manifest) {
    throw new Error(`Rootfs manifest is invalid: ${state.errors.join(" ")}`);
  }

  if (!state.manifest.rootfsItemHash) {
    throw new Error(
      "Rootfs manifest must include rootfsItemHash for CLI deployment.",
    );
  }

  return state.manifest;
}

export async function resolveDeployPlanRootfs(
  plan: DeployPlan,
  fetch: FetchLike,
): Promise<DeployPlan> {
  if (!plan.rootfsManifestUrl) {
    return plan;
  }

  const manifest = await loadRootfsManifestForDeploy({
    manifestUrl: plan.rootfsManifestUrl,
    fetch,
  });

  return {
    ...plan,
    profile: manifest.profile?.trim() || plan.profile,
    rootfsItemHash: manifest.rootfsItemHash ?? plan.rootfsItemHash,
    rootfsVersion: manifest.version || plan.rootfsVersion,
    rootfsSizeMiB: manifest.rootfsSizeMiB,
    requiredPorts:
      Array.isArray(manifest.requiredPortForwards) &&
      manifest.requiredPortForwards.length > 0
        ? manifest.requiredPortForwards
        : plan.requiredPorts,
  };
}

export function parseDeployPlan(
  env: NodeJS.ProcessEnv = process.env,
): DeployPlan {
  const rootfsManifestUrl = optionalEnv(
    "ALEPH_VM_ROOTFS_MANIFEST_URL",
    "",
    env,
  ).trim();
  const rootfsItemHash = optionalEnv("ALEPH_VM_ROOTFS_ITEM_HASH", "", env);

  if (!rootfsManifestUrl && !rootfsItemHash) {
    throw new Error(
      "Missing required environment variable ALEPH_VM_ROOTFS_ITEM_HASH (or set ALEPH_VM_ROOTFS_MANIFEST_URL).",
    );
  }

  const requiredPorts = parseRequiredPorts(env);
  const ucanStoreBootstrapPackage = parseUcanStoreBootstrapPackage(env);

  // Whether inbound IPv6 reaches a relay's ports is a property of the node
  // (#284), so asking for raw IPv6 only makes sense on a node somebody chose.
  const announcePublicIpv6 = booleanEnv("ALEPH_VM_ANNOUNCE_PUBLIC_IPV6", false, env);
  if (announcePublicIpv6) {
    if (optionalEnv("ALEPH_VM_PROFILE", "uc-go-peer", env) !== "orbitdb-relay") {
      throw new Error(
        "ALEPH_VM_ANNOUNCE_PUBLIC_IPV6 is for the orbitdb-relay profile only.",
      );
    }
    if (!optionalEnv("ALEPH_VM_CRN_HASH", "", env).trim()) {
      throw new Error(
        "ALEPH_VM_ANNOUNCE_PUBLIC_IPV6 needs ALEPH_VM_CRN_HASH: name the node that is known to pass inbound IPv6.",
      );
    }
  }

  return {
    profile: optionalEnv("ALEPH_VM_PROFILE", "uc-go-peer", env),
    adminDid:
      optionalEnv("ALEPH_VM_ADMIN_DID", "", env).trim() ||
      ucanStoreBootstrapPackage?.adminDid ||
      undefined,
    ucanStoreAdminApiToken:
      optionalEnv("ALEPH_VM_UCAN_STORE_ADMIN_API_TOKEN", "", env).trim() ||
      undefined,
    ucanStoreBootstrapPackage,
    privateKey: requiredEnv("ALEPH_VM_PRIVATE_KEY", env),
    bootstrapPublisherPrivateKey: optionalEnv(
      "ALEPH_VM_BOOTSTRAP_PUBLISHER_PRIVATE_KEY",
      "",
      env,
    ),
    bootstrapOwnerPrivateKey: optionalEnv(
      "ALEPH_VM_BOOTSTRAP_OWNER_PRIVATE_KEY",
      "",
      env,
    ),
    apiHost: optionalEnv("ALEPH_VM_API_HOST", "https://api.aleph.im", env),
    crnListUrl: optionalEnv(
      "ALEPH_VM_CRN_LIST_URL",
      "https://crns-list.aleph.sh/crns.json",
      env,
    ),
    crnSource: parseCrnSource(env),
    name: requiredEnv("ALEPH_VM_NAME", env),
    sshPublicKey: requiredEnv("ALEPH_VM_SSH_PUBLIC_KEY", env),
    rootfsManifestUrl,
    rootfsItemHash,
    rootfsVersion: optionalEnv("ALEPH_VM_ROOTFS_VERSION", "", env),
    rootfsSizeMiB: integerEnv("ALEPH_VM_ROOTFS_SIZE_MIB", 20480, env),
    placementStrategy: parsePlacementStrategy(env),
    crnHash: optionalEnv("ALEPH_VM_CRN_HASH", "", env),
    // No geographic preference by default. An explicit country switches
    // rankCandidateCrns to deterministic geo-first ordering, which disables the
    // top-5 shuffle and therefore sends every run at the same top-ranked node —
    // in practice the most congested one.
    preferredCountryCode: optionalEnv(
      "ALEPH_VM_PREFERRED_COUNTRY_CODE",
      "",
      env,
    ),
    geoCrnLimit: integerEnv("ALEPH_VM_GEO_CRN_LIMIT", 30, env),
    maxCrnAttempts: integerEnv("ALEPH_VM_MAX_CRN_ATTEMPTS", 5, env),
    vcpus: integerEnv("ALEPH_VM_VCPUS", 1, env),
    memoryMiB: integerEnv("ALEPH_VM_MEMORY_MIB", 1024, env),
    seconds: integerEnv("ALEPH_VM_SECONDS", 30, env),
    channel: optionalEnv("ALEPH_VM_CHANNEL", "TEST", env),
    bootstrapChannel: optionalEnv("ALEPH_VM_BOOTSTRAP_CHANNEL", "", env).trim(),
    instanceCustomDomain: optionalEnv(
      "ALEPH_VM_INSTANCE_CUSTOM_DOMAIN",
      "",
      env,
    ).trim(),
    waitAttempts: integerEnv("ALEPH_VM_WAIT_ATTEMPTS", 60, env),
    waitDelayMs: integerEnv("ALEPH_VM_WAIT_DELAY_MS", 5000, env),
    runtimeAttempts: integerEnv("ALEPH_VM_RUNTIME_ATTEMPTS", 40, env),
    runtimeDelayMs: integerEnv("ALEPH_VM_RUNTIME_DELAY_MS", 5000, env),
    setupAttempts: integerEnv("ALEPH_VM_SETUP_ATTEMPTS", 15, env),
    setupDelayMs: integerEnv("ALEPH_VM_SETUP_DELAY_MS", 4000, env),
    verifyAttempts: integerEnv("ALEPH_VM_VERIFY_ATTEMPTS", 25, env),
    verifyDelayMs: integerEnv("ALEPH_VM_VERIFY_DELAY_MS", 5000, env),
    tcpTimeoutMs: integerEnv("ALEPH_VM_TCP_TIMEOUT_MS", 5000, env),
    httpTimeoutMs: integerEnv("ALEPH_VM_HTTP_TIMEOUT_MS", 10000, env),
    metadataAttempts: integerEnv("ALEPH_VM_METADATA_ATTEMPTS", 80, env),
    metadataDelayMs: integerEnv("ALEPH_VM_METADATA_DELAY_MS", 3000, env),
    metadataTimeoutMs: integerEnv("ALEPH_VM_METADATA_TIMEOUT_MS", 240000, env),
    configureTimeoutMs: integerEnv(
      "ALEPH_VM_CONFIGURE_TIMEOUT_MS",
      180000,
      env,
    ),
    enableCaddyProxy: booleanEnv("ALEPH_VM_ENABLE_CADDY_PROXY", false, env),
    announcePublicIpv6,
    autoConfigure: booleanEnv("ALEPH_VM_AUTO_CONFIGURE", true, env),
    verifyReachability: booleanEnv("ALEPH_VM_VERIFY_REACHABILITY", true, env),
    preserveFailedDeployment: booleanEnv(
      "ALEPH_VM_PRESERVE_FAILED_DEPLOYMENT",
      false,
      env,
    ),
    requiredPorts,
    publishPortForwards: booleanEnv(
      "ALEPH_VM_PUBLISH_PORT_FORWARDS",
      true,
      env,
    ),
    confidential: booleanEnv("ALEPH_VM_CONFIDENTIAL", false, env),
    luksPassphrase: optionalEnv("ALEPH_VM_LUKS_PASSPHRASE", "", env),
    alephCli: optionalEnv("ALEPH_VM_ALEPH_CLI", "aleph", env),
  };
}
