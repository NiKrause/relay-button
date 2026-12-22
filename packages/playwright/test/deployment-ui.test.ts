import assert from 'node:assert/strict'
import test from 'node:test'

import type { Page } from '@playwright/test'

import { waitForDeploymentUi } from '../src/index.ts'

// Chromium for Playwright: `pnpm exec playwright install chromium` once. CI
// installs it (ci.yml), so there a missing browser fails instead of skipping.

/**
 * The deployment panel as the Svelte build renders it
 * (packages/ui/src/svelte/SponsorRelayFab.svelte): the panel's own error,
 * `state.errorText`, is a direct child of `aside.panel`; each instance is an
 * AccordionSection (`details.accordion > div.accordion-body`) that carries its
 * own `p.alert.error` for `entry.details.error`, and its Addresses tab another
 * for a failed address read.
 */
function panelHtml(options: { panelError?: string; instanceError?: string; addressError?: string; registered?: boolean }): string {
  return `<aside class="panel">
  <div class="panel-head"><h2>Relay deployment</h2></div>
  ${options.panelError ? `<p class="alert error">${options.panelError}</p>` : ''}
  <p class="status-text">Waiting for the CRN to start the VM</p>
  <button type="button" disabled>Deploying…</button>
  <section class="instances">
    <details class="accordion" open>
      <summary>e2e-relay · 3f9a…c21b</summary>
      <div class="accordion-body">
        <div class="instance-topline">
          <div class="chip-row">
            <span class="chip">processed</span>
            ${options.registered ? '<span class="chip chip-confirmed">Aleph bootstrap registered</span>' : ''}
          </div>
          <button class="delete" type="button">Delete</button>
        </div>
        ${options.addressError ? `<div class="tab-panel"><p class="alert error">${options.addressError}</p></div>` : ''}
        ${options.instanceError ? `<p class="alert error">${options.instanceError}</p>` : ''}
      </div>
    </details>
  </section>
</aside>`
}

/** Re-render in place: the wait is polling this document, so it must stay the same one. */
async function render(page: Page, options: Parameters<typeof panelHtml>[0]): Promise<void> {
  await page.evaluate((html) => {
    document.body.innerHTML = html
  }, panelHtml(options))
}

test('waitForDeploymentUi treats only the panel’s own error as fatal', async (t) => {
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch().catch((error: Error) => {
    if (process.env.CI) throw error
    return null
  })
  if (!browser) return t.skip('no Chromium for Playwright (pnpm exec playwright install chromium)')

  try {
    await t.test('an instance’s own alert does not end the wait, and is reported once', async () => {
      const page = await browser.newPage()
      try {
        await render(page, { instanceError: 'Failed to fetch' })
        const alerts: string[] = []
        let settled = false
        const waiting = waitForDeploymentUi(page, 'e2e-relay', 15_000, {
          onInstanceAlert: (message) => alerts.push(message),
        }).finally(() => {
          settled = true
        })

        // Several polls with the alert showing: the old selector threw here.
        await page.waitForTimeout(1_500)
        assert.equal(settled, false, 'the wait ended while only an instance alert was showing')
        assert.deepEqual(alerts, ['Failed to fetch'])

        // The next CRN fails its lookup too, in the Addresses tab this time.
        await render(page, { instanceError: 'Failed to fetch', addressError: 'GET https://crn.example/about/executions/list: Failed to fetch' })
        await page.waitForTimeout(1_200)
        assert.equal(settled, false)

        await render(page, { instanceError: 'Failed to fetch', registered: true })
        await waiting
        assert.deepEqual(alerts, ['Failed to fetch', 'GET https://crn.example/about/executions/list: Failed to fetch'])
      } finally {
        await page.close()
      }
    })

    await t.test('the panel’s own error ends the wait at once', async () => {
      const page = await browser.newPage()
      try {
        await render(page, {
            panelError: 'All compatible CRNs failed. crn-a: Failed to fetch | crn-b: HTTP 503',
            instanceError: 'Failed to fetch',
          })
        const started = Date.now()
        await assert.rejects(waitForDeploymentUi(page, 'e2e-relay', 15_000), /Relay Button deployment failed: All compatible CRNs failed\. crn-a/u)
        assert.ok(Date.now() - started < 5_000, 'the panel error was not treated as fatal straight away')
      } finally {
        await page.close()
      }
    })

    await t.test('instance alerts do not stretch the timeout', async () => {
      const page = await browser.newPage()
      try {
        await render(page, { instanceError: 'Failed to fetch' })
        const alerts: string[] = []
        const started = Date.now()
        await assert.rejects(
          waitForDeploymentUi(page, 'e2e-relay', 2_000, { onInstanceAlert: (message) => alerts.push(message) }),
          (error: Error) => error.name === 'TimeoutError',
        )
        assert.ok(Date.now() - started < 4_000, 'the wait ran past its timeout')
        assert.deepEqual(alerts, ['Failed to fetch'])
      } finally {
        await page.close()
      }
    })
  } finally {
    await browser.close()
  }
})
