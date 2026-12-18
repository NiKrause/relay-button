import { DEFAULT_ALEPH_API_HOST } from './aleph-api'
import { DEFAULT_ALEPH_AGGREGATE_ADDRESS } from './pricing'

/**
 * How many credits one US dollar is. Aleph fixes this ratio; its API returns
 * credits only and has no field for it, so it is a constant here, taken from
 * Aleph's own command-line tool (`CREDITS_PER_USD`, see
 * {@link CREDITS_PER_USD_SOURCE}). `test/money.test.mjs` pins the number to
 * that link: whoever changes one has to change the other.
 */
export const CREDITS_PER_USD = 1_000_000

/** Where {@link CREDITS_PER_USD} is written down by Aleph. */
export const CREDITS_PER_USD_SOURCE =
  'https://github.com/aleph-im/aleph-rs/blob/ef2127de76426a634455b36603fc5b76fd80748f/crates/aleph-cli/src/commands/account.rs#L429-L430'

/**
 * The euro reference rate of the European Central Bank for one US dollar, as
 * republished by Frankfurter. The ECB's own feed sends no CORS header, so a
 * browser cannot read it; Frankfurter passes the same daily rate on with its
 * date.
 */
export const DEFAULT_EXCHANGE_RATE_URL = 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR'

/** A euro rate with the day it is from and the address it was read at. */
export interface UsdEurRate {
  /** Euros for one US dollar. */
  eurPerUsd: number
  /** The day the rate is from, `YYYY-MM-DD`, as the source states it. */
  date: string
  /** The address the rate was read from. */
  source: string
}

/** The page that states Aleph's price of a compute unit in credits per hour. */
export function pricingSourceUrl(
  apiHost = DEFAULT_ALEPH_API_HOST,
  aggregateAddress = DEFAULT_ALEPH_AGGREGATE_ADDRESS
): string {
  return `${apiHost}/api/v0/aggregates/${aggregateAddress}.json?keys=pricing`
}

/** Credits in US dollars; null where the credits are unknown. */
export function creditsToUsd(credits: number | null | undefined): number | null {
  return typeof credits === 'number' && Number.isFinite(credits) ? credits / CREDITS_PER_USD : null
}

/** US dollars in euros at a rate; null where either is unknown. */
export function usdToEur(usd: number | null | undefined, rate: UsdEurRate | null | undefined): number | null {
  return typeof usd === 'number' && Number.isFinite(usd) && rate ? usd * rate.eurPerUsd : null
}

/**
 * Reads a rate from an answer shaped like Frankfurter's
 * (`{ base: 'USD', date: '2026-12-17', rates: { EUR: 0.85 } }`). Throws on
 * anything else: a wrong rate shown as money is worse than no euros.
 */
export function parseUsdEurRate(payload: unknown, source: string): UsdEurRate {
  const data = (payload ?? {}) as { base?: unknown; date?: unknown; rates?: { EUR?: unknown } }
  const eurPerUsd = data.rates?.EUR

  if (data.base !== 'USD') {
    throw new Error('Exchange rate answer is not based on USD.')
  }
  if (typeof eurPerUsd !== 'number' || !Number.isFinite(eurPerUsd) || eurPerUsd <= 0) {
    throw new Error('Exchange rate answer does not contain a euro rate.')
  }
  if (typeof data.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.date)) {
    throw new Error('Exchange rate answer does not say which day the rate is from.')
  }

  return { eurPerUsd, date: data.date, source }
}

/**
 * Fetches the euro rate for one US dollar. Rejects when it cannot be read.
 * A plain request, without the cache-busting parameter the Aleph calls add:
 * the rate changes once a day, and a foreign service should see the address
 * it documents.
 */
export async function fetchUsdEurRate(url = DEFAULT_EXCHANGE_RATE_URL, timeoutMs = 8000): Promise<UsdEurRate> {
  const controller = new AbortController()
  const timeout = globalThis.setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(url, { signal: controller.signal })

    if (!response.ok) {
      throw new Error(`Exchange rate request failed: ${response.status}`)
    }

    return parseUsdEurRate(await response.json(), url)
  } finally {
    globalThis.clearTimeout(timeout)
  }
}
