# Embed the Relay Button

`@le-space/ui` is the embeddable Relay Button widget: a floating launcher plus
a deployment panel that lets a visitor of your app connect MetaMask, pay with
Aleph credits, and deploy an internet-reachable relay VM — without your app
implementing any Aleph logic. The same component ships for **Svelte** and
**React**; both render the same UI on top of one shared controller
(`createSponsorRelayController`), so behaviour, progress reporting, and CRN
failover are identical across frameworks. The only thing your app must supply
is a rootfs manifest URL.

## Install

```bash
npm install @le-space/ui
# or: pnpm add @le-space/ui
```

Peer dependencies (declared in `packages/ui/package.json`): `svelte >= 4` for
the Svelte entrypoint, `react >= 18` and `react-dom >= 18` for the React one.
Install only the one you use — your framework is already there.

## Embed it in Svelte

```svelte
<script>
  import SponsorRelayFab from '@le-space/ui/svelte'
</script>

<SponsorRelayFab
  manifestUrl="https://example.com/rootfs-manifest.json"
  instanceName="my-app-relay"
  showInstances={true}
/>
```

That is the whole integration. Mount it once, near the root of your app — the
launcher positions itself (`position: fixed`, bottom right) and the panel
renders as an overlay, so it does not need a layout slot.

The Svelte entrypoint ships **uncompiled `.svelte` source**
(`scripts/prepare-publish.mjs` copies `src/svelte/` verbatim into the
published package), so your build must run it through the Svelte compiler
plugin — a plain SvelteKit or Vite + `@sveltejs/vite-plugin-svelte` setup
already does. The component imports its own theme stylesheet, so there is no
separate CSS import to wire up.

## Embed it in React

```tsx
import SponsorRelayFab from '@le-space/ui/react'

export function App() {
  return (
    <>
      <YourApp />
      <SponsorRelayFab
        manifestUrl="https://example.com/rootfs-manifest.json"
        instanceName="my-app-relay"
        showInstances
      />
    </>
  )
}
```

The React build injects its theme as an inline `<style>` element, so there is
no CSS import at all. It is a client component — render it below a
`'use client'` boundary in Next.js/RSC setups, since it touches
`window.ethereum` and `localStorage`.

To place the launcher inside your own header instead of floating it:

```tsx
<SponsorRelayFab launcherMode="inline" manifestUrl="/rootfs-manifest.json" />
```

In `inline` mode the button renders in normal flow (`position: relative`) and
the panel anchors itself under the launcher.

## Props

Every prop is optional. The full type is `SponsorRelayProps` in
`packages/ui/src/shared/types.ts`; defaults come from
`defaultState()` in `packages/ui/src/shared/controller.ts` and the constants in
`packages/ui/src/shared/constants.ts`.

| Prop | Type | Default | What it does |
| --- | --- | --- | --- |
| `manifestUrl` | `string` | `'./rootfs-manifest.json'` | URL of the rootfs manifest describing the image to deploy. Resolved relative to the host page; the panel blocks deployment if the referenced Aleph rootfs `STORE` is not `processed`. Read when neither `manifestJson` nor `latestDeploymentFrom` yields a manifest. |
| `manifestJson` | `string` | `''` | Inline manifest JSON. When non-empty it wins over `latestDeploymentFrom` and `manifestUrl`, and the panel opens its "Paste Manifest" section pre-filled. |
| `latestDeploymentFrom` | `{ address: string; vmName: string }` | unset | Deploy the image of the newest successful deployment recorded under an address the host trusts; see [Deploying the newest recorded deployment](#deploying-the-newest-recorded-deployment). Used when `manifestJson` is empty; `manifestUrl` is the fallback when the record cannot be read. |
| `sshPublicKey` | `string` | `''` | SSH public key baked into the instance so the operator can log into the VM. Editable in the panel's Advanced section. |
| `instanceName` | `string` | `'sponsor-relay'` | Name attached to the Aleph `INSTANCE` metadata and shown in the instance list. |
| `showInstances` | `boolean` | `true` | Show the "Instances" section listing the connected wallet's existing deployments (status, IPs, SSH command, mapped ports, delete button). |
| `openByDefault` | `boolean` | `false` | Render the panel already expanded instead of collapsed behind the launcher. |
| `launcherMode` | `'floating' \| 'inline'` | `'floating'` | `floating` pins the launcher to the bottom-right corner; `inline` renders it in normal document flow (for toolbars/headers) and anchors the panel below it. |
| `version` | `string` | `UI_PACKAGE_VERSION` | Version label shown in the panel eyebrow. Leave unset to display the installed `@le-space/ui` version; a leading `v` is added if missing. |
| `sourceUrl` | `string \| null` | `'https://github.com/NiKrause/relay-button'` | Repository linked by the small GitHub mark next to the version in the panel eyebrow. Point it at a fork, or pass `''` or `null` to hide the link. |
| `debug` | `boolean` | `false` | Verbose `console.debug('[le-space/ui]', …)` tracing of the deployment state machine. Also enabled without a prop by setting `localStorage.LE_SPACE_UI_DEBUG = '1'`. **React only** — the Svelte component does not declare this prop, so use the `localStorage` switch there. |
| `apiHost` | `string` | `'https://api2.aleph.im'` | Single Aleph Core Channel Node API host. Ignored when `apiHosts` is given. |
| `apiHosts` | `string \| readonly string[]` | `['https://api2.aleph.im', 'https://api.aleph.im']` | Ordered Aleph API hosts with automatic failover on request errors. Accepts an array or a comma/whitespace-separated string. `api3.aleph.im` is filtered out. |
| `crnListUrl` | `string` | `'https://crns-list.aleph.sh/crns.json'` | Source of the CRN (compute node) list used for compatibility filtering and scoring. When this endpoint is unreachable the client falls back to the `corechannel` aggregate read from `apiHosts`, so a crns-list outage no longer blocks deployment — see [CRN discovery](./crn-discovery.md). |
| `crnSource` | `'auto' \| 'aggregate' \| 'list'` | `'auto'` | Which CRN source to read. `auto` falls back to the `corechannel` aggregate when `crnListUrl` is down, `aggregate` skips it, `list` disables the fallback so an outage surfaces as an error. Overridable at runtime without a reload via `localStorage.LE_SPACE_CRN_SOURCE` — see [CRN discovery](./crn-discovery.md#browser-the-live-switch). |
| `exchangeRateUrl` | `string \| null` | `'https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR'` | Where the euro rate for one US dollar is read when the prices are loaded. The default is Frankfurter, which passes on the European Central Bank's daily reference rate. `null` or an empty string asks nobody, and the money figures are in dollars only — see [Credits in money](#credits-in-money). |
| `confidential` | `boolean` | `false` | Ask for a confidential VM (AMD SEV-SNP). The panel offers only nodes that report SEV-SNP and run aleph-vm ≥ 2.1.2, labelled with country, version and operator, and quotes credits from Aleph's `instance_confidential` pricing (twice the compute price). The person can switch it in the panel. Starting one needs `confidentialStart`; without it the panel refuses — see [Confidential starts](#confidential-starts) and [CRN discovery](./crn-discovery.md#confidential-nodes). |
| `confidentialStart` | `SponsorRelayConfidentialStart` | — | What a confidential start needs: `rootfsItemHash` (the encrypted rootfs), `relayUrl` (an [attest relay](./attest-relay.md), no default), `loadWasm` (the attestation WASM), optionally `rootfsSizeMiB`, `runtimeName` and `refusedNodesStorageKey`. See [Confidential starts](#confidential-starts). |
| `schedulerApiHost` | `string` | `'https://scheduler.api.aleph.cloud'` | Aleph scheduler used to resolve the allocation for a submitted instance. |
| `twoN6ApiHost` | `string` | `'https://api.2n6.me'` | 2n6 API used to resolve the VM's HTTPS hostname, which the controller probes before declaring a relay reachable. |
| `ucanStoreBootstrap` | `Partial<SponsorRelayUcanStoreBootstrapInput>` | see below | Pre-fills the UCAN Store bootstrap form. Only used when the manifest declares `profile: "ucan-store"`. |
| `position` | `'bottom-right' \| 'bottom-left' \| 'top-right' \| 'top-left'` | `'bottom-right'` | Which corner the floating launcher starts in. Ignored when `launcherMode` is `'inline'`, where your own layout places it. |
| `draggable` | `boolean` | `false` | Let the user drag the launcher. The panel follows it and flips its open direction near an edge. |
| `positionStorageKey` | `string` | — | `localStorage` key for the dragged position. Omit it and nothing is stored. |

### Credits in money

Aleph prices in credits. `state.pricingSummary.money` carries the same figures
in money, with the place each number comes from, so that a host can show a
price a person can judge and say where it is from:

| Field | What it is |
| --- | --- |
| `requiredUsd`, `availableUsd` | `requiredCredits` and `availableCredits` in US dollars. There whenever the credits are. |
| `requiredEur`, `availableEur` | The same in euros; `null` without a rate. |
| `eurRate` | `{ eurPerUsd, date, source }`: the rate used, the day it is from and the address it was read at; `null` when it could not be read or `exchangeRateUrl` is `null`. |
| `creditsPerUsd`, `creditsPerUsdSource` | 1,000,000 credits are one US dollar. Aleph's API returns credits only and has no field for the ratio, so it is a constant, and the link shows where Aleph's own command-line tool writes it down. |
| `pricingSource` | The address of Aleph's pricing aggregate, which states the price of a compute unit in credits per hour. |

The rate is read in the same refresh as the prices, never before, and only
from `exchangeRateUrl`. A failed read is not an error: the euro fields stay
`null`, or keep the last rate read, and a host shows dollars only. The address
has to answer like Frankfurter does,
`{ "base": "USD", "date": "2026-12-17", "rates": { "EUR": 0.85 } }`.

A page with a Content-Security-Policy has to allow the host of
`exchangeRateUrl` in `connect-src` (`https://api.frankfurter.dev` by default),
or the request is blocked and the summary carries dollars only.

### Deploying the newest recorded deployment

A deploy workflow that ends well records what it deployed in an Aleph
aggregate under the address that deploys. `latestDeploymentFrom` reads that
record, so a host does not have to keep a `rootfs-manifest.json` up to date:

```svelte
<SponsorRelayFab
  latestDeploymentFrom={{ address: '0xTheAddressThatDeploys', vmName: 'orbitdb-relay' }}
  manifestUrl="/rootfs-manifest.json"
/>
```

```tsx
<SponsorRelayFab
  latestDeploymentFrom={{ address: '0xTheAddressThatDeploys', vmName: 'orbitdb-relay' }}
  manifestUrl="/rootfs-manifest.json"
/>
```

What the panel does with it:

- it reads the aggregate key `uc-go-peer-successful-deployments` of that
  address (`aggregateKey` in the object names another key), keeps the entries
  whose `vm_name` is `vmName`, and takes the newest by `deployed_at`
  (`<run id>-<attempt>`, compared as numbers)
- it takes the image (`rootfs_item_hash`) and its version (`rootfs_version`)
  from that entry. Ports, image size and how the guest is configured are those
  of the profile: for `orbitdb-relay` they are built in and equal its reference
  contract. For another `vmName`, pass them as `manifest` in the object, for
  example `manifest: { rootfsSizeMiB: 20480, requiredPortForwards: [...] }`
- an entry whose rootfs `STORE` Aleph does not report as `processed` is passed
  over for the newest one that is
- the address is the host's choice. No address is built into the packages, and
  the panel deploys whatever that address recorded last, so name one you trust

The order of the three sources is fixed: `manifestJson`, then
`latestDeploymentFrom`, then `manifestUrl`. When the record cannot be read, or
holds no deployable entry of that name, the panel reads `manifestUrl` and
says so. The panel shows the image and its version, for example
`orbitdb-relay v0.11.2`, and one sentence on which source it came from; the
same is in the controller state as `manifestVersionLabel` and
`manifestSource` (`kind` is `manifest-json`, `latest-deployment` or
`manifest-url`).

The check that the rootfs `STORE` is `processed` before a deploy is the same
for every source.

### Confidential starts

With `confidential` on and `confidentialStart` set, the deploy runs entirely
in the browser, with Aleph's own security model and no service in between
that could read anything:

1. The attestation WASM loads (`loadWasm`), the network's SNP runtime and its
   bundle are fetched and checked against their manifest, and the launch
   measurements are **computed here, for the connected wallet**. That is
   what the guest must later prove it booted.
2. The INSTANCE message carries them in `environment.trusted_execution` and
   points at the encrypted rootfs; the wallet signs it as for any deploy.
3. After the node takes it, the browser opens an RA-TLS connection to the
   guest through the attest relay (which forwards TLS records it cannot
   read), verifies the guest's report against AMD's certificate chain, the
   pinned measurements and policy, and a fresh nonce.
4. Only then does it send the passphrase the person typed, over that
   attested channel, with the wallet's signature over it. The passphrase is
   held in memory until the unlock and then cleared; it is never stored.
   The SSH key with the deployment's bootstrap token goes along in the same
   signed injection (`authorized_keys`): the encrypted rootfs runs no
   cloud-init, so it cannot read the key from the INSTANCE message.

A failed attestation counts as a failed attempt on that node: the instance
is forgotten and the next node is tried.

A node whose chip AMD has no certificate for (KDS answers 404 for its VCEK)
can never be attested, so after one such attempt it is tried last for a week:
in memory for the page, and across visits only if you name a localStorage key
in `confidentialStart.refusedNodesStorageKey`. A node the person picked
themselves is still tried first.

There is no default attest relay. Name your own, usually the `/attest` route
of an orbitdb-relay you run; see [Attest relay](./attest-relay.md).

The WASM comes from `@le-space/attest-wasm` (`npm install @le-space/attest-wasm`).

```jsx
<SponsorRelayFab
  confidential
  confidentialStart={{
    rootfsItemHash: '…', // the reusable workflow's confidential_rootfs_item_hash
    relayUrl: 'wss://<your relay host>/attest', // every orbitdb-relay serves /attest
    loadWasm: async () => {
      const wasm = await import('@le-space/attest-wasm/pkg/relay_button_attest.js')
      await wasm.default()
      return wasm
    },
  }}
/>
```

The encrypted rootfs is built per version by the reusable workflow
(`confidential: true`) with the operator's passphrase, which suits relays you
run yourself; images per visitor are still open
([#169](https://github.com/NiKrause/relay-button/issues/169)).

### Placing the launcher

The floating launcher is `position: fixed`, so a wrapper around it cannot move
it — the wrapper collapses to 0×0 because the child is out of flow. Use these
props rather than `:global()` overrides against internal class names, which
couple your app to markup that can change.

```svelte
<SponsorRelayFab position="bottom-left" draggable positionStorageKey="my-app.relay-fab" />
```

Two behaviours worth knowing about. A press only becomes a drag after about
6px of travel, so a tap still opens the panel — a stricter threshold turns
every press into a one-pixel drag and swallows the click. And the position is
clamped to the viewport on resize and rotation, so a button dragged to the
bottom of a tall phone cannot end up unreachable after turning it sideways.

### `ucanStoreBootstrap` fields

These only appear when the loaded manifest sets `profile: "ucan-store"`; in
that case the panel switches to service wording and exposes a "UCAN Store
Bootstrap" section. Every field is a string (the panel is a form).

| Field | Default | What it does |
| --- | --- | --- |
| `adminDid` | `''` | DID that receives admin capabilities on the deployed store. |
| `serviceDid` | `'did:web:ucan-api.nicokrause.com'` | Override for the service DID. |
| `spaceDid` | `''` | Target space DID. |
| `rootDelegationProof` | `''` | Root delegation proof the service uses to issue user delegations. |
| `allowedCapabilities` | `space/blob/add`, `space/blob/list`, `space/index/add`, `space/index/list`, `filecoin/offer`, `upload/add`, `upload/list`, `store/add` (newline-separated) | Capabilities the service may delegate onward. One per line or comma-separated. |
| `defaultUserDelegationExpiration` | `'31536000'` (1 year, seconds) | Default lifetime of issued user delegations. |
| `maxUserDelegationExpiration` | `'315360000'` (10 years, seconds) | Upper bound the service accepts. |
| `pwaOrigin` | `'https://ucan.nicokrause.com'` | Origin allowed to talk to the service. |
| `serviceOrigin` | `'https://ucan-api.nicokrause.com'` | Public origin of the service. Left empty, guest configuration falls back to the runtime proxy URL. |

The operator address is never a prop — it always comes from the connected
MetaMask account.

## Theming

Dark ("Deep Space") is the default. Light mode activates automatically below
any ancestor carrying `data-theme="light"` (the Docusaurus convention, so a
docs site theme toggle just works) or `data-relay-theme="light"`:

```html
<div data-relay-theme="light">
  <!-- Relay Button renders in light mode here -->
</div>
```

The two builds expose different token prefixes, because the Svelte build ships
a stylesheet and the React build injects its tokens:

| Build | Token prefix | Where |
| --- | --- | --- |
| Svelte | `--relay-*` | `packages/ui/src/svelte/styles/theme.css`, also published as `@le-space/ui/styles.css` |
| React | `--rb-*` | injected inline by the component |
| Both (host overrides) | `--le-space-sponsor-relay-*` | read by the React build for panel/launcher chrome |

Override tokens from your own CSS — declare them after the widget's own rules
(e.g. on `:root` in your app stylesheet):

```css
/* Svelte build */
:root {
  --relay-accent: #7c5cff;           /* primary action colour */
  --relay-accent-contrast: #ffffff;  /* text on the primary button */
  --relay-panel-bg: rgba(16, 18, 32, 0.98);
  --relay-panel-border: #2b3350;
  --relay-font-body: "IBM Plex Sans", system-ui, sans-serif;
}

[data-theme="light"] {
  --relay-accent: #5a3ce0;
  --relay-panel-bg: #ffffff;
  --relay-panel-border: #d9e0ec;
}

/* React build — same idea, --rb-* prefix */
:root {
  --rb-accent: #7c5cff;
  --rb-accent-contrast: #ffffff;
  --rb-panel-bg: rgba(16, 18, 32, 0.98);
  --rb-border: #2b3350;
}

/* Host-page overrides honoured by the React build regardless of theme */
:root {
  --le-space-sponsor-relay-panel-bg: rgba(16, 18, 32, 0.98);
  --le-space-sponsor-relay-launcher-start: #1a1f2e;
  --le-space-sponsor-relay-launcher-end: #10131c;
}
```

The widget deliberately does **not** bundle font files. It declares
`Inter` / `JetBrains Mono` with system fallbacks, so host pages that already
load the brand fonts get the full look and everyone else gets a clean
fallback. The full palette, type scale, and rationale live in
[Branding](./branding.md).

## Entrypoints

The published package (`exports` map built by `scripts/prepare-publish.mjs`)
exposes:

| Entrypoint | Contents |
| --- | --- |
| `@le-space/ui` | Alias of `/shared`. |
| `@le-space/ui/shared` | Framework-agnostic layer: `createSponsorRelayController`, `SponsorRelayController`, the `SponsorRelayProps` / `SponsorRelayState` types, `rootfsHealth`, wallet helpers re-exported from `@le-space/browser` (`connectWallet`, `personalSign`, `watchWallet`, `getEthereumProvider`) — `connectWallet` here adds viem checksumming via `toChecksumAddress`, formatters (`shortHash`, `formatNumber`, `formatDateTime`, `formatTierSpecLabel`, `joinMappedPorts`, `joinRequiredPortForwards`, `buildSshCommand`), `resolveManifestSource`, `createDeploymentProgressEmitter`, `UI_PACKAGE_VERSION`, and the `DEFAULT_*` constants. |
| `@le-space/ui/svelte` | `SponsorRelayFab` (default and named export), uncompiled `.svelte` source. |
| `@le-space/ui/react` | `SponsorRelayFab` (default and named export) plus the `useSponsorRelayController` hook. |
| `@le-space/ui/styles.css` | The Svelte theme tokens as a standalone stylesheet, for host pages that want the `--relay-*` palette without the component. |

### Driving the controller yourself

If you want the deployment engine but your own chrome, skip the components and
use the shared entrypoint directly. This is exactly what both components do
internally:

```ts
import { createSponsorRelayController } from '@le-space/ui/shared'

const controller = createSponsorRelayController({
  manifestUrl: 'https://example.com/rootfs-manifest.json',
})

const unsubscribe = controller.subscribe((state) => {
  render(state)  // state.wallet, state.instances, state.rootfsHealth, …
})

controller.subscribeToDeploymentProgress((event) => {
  // { stage, label, progress, status, itemHash, detail, error, timestamp }
  console.log(event.stage, event.progress)
})

await controller.init()
await controller.connectWallet()
await controller.deploy()

// on teardown
unsubscribe()
controller.destroy()
```

React consumers can get the same objects with the exported hook:

```tsx
import { useSponsorRelayController } from '@le-space/ui/react'

const { controller, state } = useSponsorRelayController({ manifestUrl })
```

## What the panel does for you

- Connects MetaMask, and keeps wallet/chain changes in sync.
- Loads and validates the rootfs manifest, and **blocks deployment** when the
  referenced Aleph rootfs `STORE` is missing or not yet `processed` — with a
  dedicated blocker card instead of a failed deploy.
- Fetches Aleph pricing, shows required vs. available credits, and lets the
  user pick a tier.
- Ranks compatible CRNs and lets the user pin one, or picks the best score
  automatically.
- Runs the deploy with **CRN failover**: up to five candidates, cleaning up
  (bootstrap config + `INSTANCE` FORGET) after each failed attempt — see
  [Deployment Lifecycle](../architecture/deployment-lifecycle.md).
- Reports live progress (stage, percentage, item hash) through the panel and
  the progress emitter.
- Lists existing deployments with status, IPs, SSH command, mapped ports,
  bootstrap-registration state, and a delete action — plus a way to forget
  orphaned bootstrap registrations.
- Shows each deployment's own addresses on a **Multiaddresses** tab, read live
  from `https://<proxy-hostname>/multiaddrs` and grouped by transport, with
  every row copyable. A **Health** tab renders the raw document. Both load when
  opened and have their own refresh, because AutoTLS addresses appear a minute
  or two after a deploy reports success.

  Nothing is ranked here: the panel shows what the relay reported and leaves
  the choice to you. A profile that publishes no address document is named as
  such rather than shown as an empty list. What a profile has to serve is in
  [Rootfs Contract](./rootfs-contract.md#runtime-http-surface).

## Where it sits in the stack

```
@le-space/shared-types → @le-space/core → @le-space/browser → @le-space/ui
```

Browser-safe Aleph API and wallet transport belongs in `@le-space/browser`;
`@le-space/ui` owns the rendered deployment UX on top of it and should not
re-own low-level transport. Keep app-specific onboarding narrative, branding,
and product-coupled flows in your own app — that split is described in
[Package Boundaries](../architecture/package-boundaries.md).
