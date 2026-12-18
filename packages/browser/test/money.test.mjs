import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CREDITS_PER_USD,
  CREDITS_PER_USD_SOURCE,
  DEFAULT_EXCHANGE_RATE_URL,
  creditsToUsd,
  fetchUsdEurRate,
  parseUsdEurRate,
  pricingSourceUrl,
  usdToEur
} from '../dist/index.js'

test('a million credits are one US dollar, as Aleph writes it down', () => {
  // The number and the link belong together: Aleph's API has no field for the
  // ratio, so whoever changes one has to show where the other says so.
  assert.equal(CREDITS_PER_USD, 1_000_000)
  assert.match(CREDITS_PER_USD_SOURCE, /^https:\/\/github\.com\/aleph-im\/aleph-rs\/blob\/[0-9a-f]{40}\/crates\/aleph-cli\/src\/commands\/account\.rs#L\d+/)
})

test('creditsToUsd turns credits into dollars and keeps unknown unknown', () => {
  assert.equal(creditsToUsd(14_250), 0.01425)
  assert.equal(creditsToUsd(342_000), 0.342)
  assert.equal(creditsToUsd(0), 0)
  assert.equal(creditsToUsd(null), null)
  assert.equal(creditsToUsd(undefined), null)
  assert.equal(creditsToUsd(Number.NaN), null)
})

test('usdToEur needs a rate and gives no euros without one', () => {
  const rate = { eurPerUsd: 0.85, date: '2026-12-17', source: DEFAULT_EXCHANGE_RATE_URL }
  assert.equal(usdToEur(2, rate), 1.7)
  assert.equal(usdToEur(2, null), null)
  assert.equal(usdToEur(null, rate), null)
})

test('pricingSourceUrl names the aggregate the price per hour is read from', () => {
  assert.equal(
    pricingSourceUrl('https://api.aleph.im'),
    'https://api.aleph.im/api/v0/aggregates/0xFba561a84A537fCaa567bb7A2257e7142701ae2A.json?keys=pricing'
  )
})

test('parseUsdEurRate reads an answer shaped like Frankfurter\'s', () => {
  assert.deepEqual(
    parseUsdEurRate({ amount: 1, base: 'USD', date: '2026-12-17', rates: { EUR: 0.8532 } }, 'https://rates.example/latest'),
    { eurPerUsd: 0.8532, date: '2026-12-17', source: 'https://rates.example/latest' }
  )
})

test('parseUsdEurRate refuses what it cannot date or trust', () => {
  const source = 'https://rates.example/latest'
  assert.throws(() => parseUsdEurRate({ base: 'EUR', date: '2026-12-17', rates: { EUR: 1 } }, source), /not based on USD/)
  assert.throws(() => parseUsdEurRate({ base: 'USD', date: '2026-12-17', rates: {} }, source), /euro rate/)
  assert.throws(() => parseUsdEurRate({ base: 'USD', date: '2026-12-17', rates: { EUR: '0.85' } }, source), /euro rate/)
  assert.throws(() => parseUsdEurRate({ base: 'USD', date: '2026-12-17', rates: { EUR: 0 } }, source), /euro rate/)
  assert.throws(() => parseUsdEurRate({ base: 'USD', rates: { EUR: 0.85 } }, source), /which day/)
  assert.throws(() => parseUsdEurRate(null, source), /not based on USD/)
})

test('fetchUsdEurRate asks the address as it is and returns the rate with its source', async () => {
  const originalFetch = globalThis.fetch
  const asked = []
  globalThis.fetch = async (url) => {
    asked.push(String(url))
    return { ok: true, status: 200, json: async () => ({ base: 'USD', date: '2026-12-17', rates: { EUR: 0.85 } }) }
  }

  try {
    const rate = await fetchUsdEurRate()
    assert.deepEqual(asked, [DEFAULT_EXCHANGE_RATE_URL])
    assert.deepEqual(rate, { eurPerUsd: 0.85, date: '2026-12-17', source: DEFAULT_EXCHANGE_RATE_URL })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchUsdEurRate rejects on an error status', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) })

  try {
    await assert.rejects(fetchUsdEurRate('https://rates.example/latest'), /503/)
  } finally {
    globalThis.fetch = originalFetch
  }
})
