import type { RootfsRequiredPortForward } from "../../../shared-types/src/manifest.ts";
import type { CompactInstanceRecord } from "./types";

export function shortHash(
  value: string | null | undefined,
  head = 8,
  tail = 6,
): string {
  if (!value) return "-";
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}

export function formatNumber(
  value: number | null | undefined,
  digits = 0,
): string {
  if (value == null || !Number.isFinite(value)) return "-";
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits === 0 ? 0 : Math.min(2, digits),
  }).format(value);
}

/**
 * A sum of money as "$0.34" or "€0.29". Sums under a cent keep four decimals,
 * because an hour of a small node costs about a cent and "$0.01" would hide
 * the difference between tiers.
 */
export function formatMoney(
  value: number | null | undefined,
  currency: "USD" | "EUR",
): string {
  if (value == null || !Number.isFinite(value)) return "-";
  const digits = Math.abs(value) > 0 && Math.abs(value) < 0.1 ? 4 : 2;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: digits,
    minimumFractionDigits: 2,
  }).format(value);
}

/**
 * The money beside a credit figure: " (≈ $0.34 · €0.29)", dollars only
 * without a euro figure, and nothing where the dollars are unknown.
 */
export function formatCreditsInMoney(
  usd: number | null | undefined,
  eur: number | null | undefined,
): string {
  if (usd == null || !Number.isFinite(usd)) return "";
  const euros = eur == null || !Number.isFinite(eur) ? "" : ` · ${formatMoney(eur, "EUR")}`;
  return ` (≈ ${formatMoney(usd, "USD")}${euros})`;
}

export function formatDateTime(
  value: string | number | null | undefined,
): string {
  if (!value) return "-";
  const normalizedValue =
    typeof value === "number" && value > 0 && value < 10_000_000_000
      ? value * 1000
      : value;
  const date =
    typeof normalizedValue === "number"
      ? new Date(normalizedValue)
      : new Date(normalizedValue);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

// A wait shown to a person reads better as a clock than as a loop counter.
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatTierSpecLabel(
  vcpus: number | null | undefined,
  memoryMiB: number | null | undefined,
  diskMiB: number | null | undefined,
): string {
  if (
    vcpus == null ||
    !Number.isFinite(vcpus) ||
    memoryMiB == null ||
    !Number.isFinite(memoryMiB) ||
    diskMiB == null ||
    !Number.isFinite(diskMiB)
  ) {
    return "-";
  }

  return `(${formatNumber(vcpus, 0)} vCPU · ${formatNumber(memoryMiB / 1024, 1)} GiB RAM · ${formatNumber(diskMiB / 1024, 0)} GiB disk)`;
}

export function buildSshCommand(
  hostIpv4: string | null,
  mappedPorts: CompactInstanceRecord["details"]["mappedPorts"],
): string | null {
  if (!hostIpv4) return null;
  const sshPort =
    mappedPorts.find((entry) => entry.label.startsWith("22/"))?.hostPort ?? 22;
  return `ssh root@${hostIpv4}${sshPort && sshPort !== 22 ? ` -p ${sshPort}` : ""}`;
}

export function joinMappedPorts(
  mappedPorts: CompactInstanceRecord["details"]["mappedPorts"],
): string {
  if (mappedPorts.length === 0) return "-";
  return mappedPorts
    .map((entry) => `${entry.label}->${entry.hostPort ?? "?"}`)
    .join(" · ");
}

export function joinRequiredPortForwards(
  portForwards: ReadonlyArray<RootfsRequiredPortForward> | null | undefined,
): string {
  if (!portForwards || portForwards.length === 0) return "-";
  return portForwards
    .map((entry) => {
      const protocols = [
        entry.tcp === true ? "tcp" : null,
        entry.udp === true ? "udp" : null,
      ]
        .filter((value): value is string => Boolean(value))
        .join("/");
      return `${entry.port}/${protocols}`;
    })
    .join(" · ");
}

/**
 * One line per node in the CRN picker: name and score, and for a confidential
 * VM also country, aleph-vm version and operator — few nodes qualify, often
 * several from one operator, and the person should see that.
 */
export function formatCrnOptionLabel(
  option: {
    hash: string
    name: string | null
    score: number | null
    country?: string | null
    version?: string | null
    operator?: string | null
  },
  confidential = false
): string {
  const parts = [option.name ?? option.hash.slice(0, 8)]
  if (option.score != null) parts.push(option.score.toFixed(2))
  if (confidential) {
    if (option.country) parts.push(option.country)
    if (option.version) parts.push(`aleph-vm ${option.version}`)
    if (option.operator) parts.push(`operator ${option.operator}`)
  }
  return parts.join(' · ')
}
