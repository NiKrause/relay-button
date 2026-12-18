# CRN discovery: crns.json and the corechannel aggregate

Every deploy starts with the same question: *which compute node (CRN) should
host this VM?* Relay Button can answer it from two sources. This page explains
what each one knows, which is used when, and why the more decentralized of the
two is deliberately **not** the default.

## The two sources

| | `crns.json` (`crns-list.aleph.sh`) | `corechannel` aggregate |
| --- | --- | --- |
| What it is | A service that continuously polls every registered CRN and publishes a snapshot | The on-chain registry every CRN registers itself in — an Aleph aggregate under `0xa1B3bb7d2332383D96b7796B908fB7f7F3c2Be10` |
| Served by | One host, one origin | Every Aleph API host (`api2.aleph.im`, `api.aleph.im`, …) |
| Node identity, address, score | yes | yes (`score`, falling back to `scoreV1`) |
| Registration state | implied (inactive nodes filtered) | `status`, `parent`, `inactive_since`, `locked` |
| **`qemu_support`** | yes | **no** |
| **`system_usage`** (free CPU / RAM / disk) | yes | **no** |
| **Liveness** | for the nodes its poller reached — see [Entries the list never reached](#entries-the-list-never-reached) | **no** — registration is not aliveness |
| Geo fields | sometimes pre-filled | never |

The aggregate is the ground truth `crns.json` is *derived* from. That makes it
the right fallback, but it is a registry, not a health check: a node can be
`linked` and correctly registered while being switched off, full, or unable to
run QEMU instances at all.

## Which one is used

**`crns.json` is the default. The aggregate is the fallback.**

The candidate list is read by `fetchCrnsWithSource()` in
`@le-space/core` (`packages/core/src/crns.ts`), which:

1. requests `crns.json`;
2. falls back to the aggregate if that request **fails** *or* **returns an
   empty list** — an empty candidate set is just as useless to a deploy as a
   502;
3. walks the configured Aleph API hosts in order until one serves the
   aggregate;
4. reports which source it used, so the deploy log names it.

The fallback exists because `crns-list.aleph.sh` was the one centralized hop in
an otherwise decentralized deploy path. When it served `502` for over an hour,
deploys died with it even though the Aleph API hosts stayed healthy. In the
browser that outage does not even look like an outage: the gateway's error page
carries no `Access-Control-Allow-Origin` header, so the UI reports a CORS
failure rather than a `502`.

## Why the aggregate is not the default

This is the honest trade-off, and it is not about trust or decentralization —
it is about the two fields the aggregate cannot carry.

**`qemu_support`.** Instance deploys need QEMU. A node that does not support it
can never host the VM, but it looks perfectly healthy in the registry. Without
this flag we hand such a node a full allocation attempt before finding out.

**`system_usage`.** `filterDeployableCrns()` uses free CPU, memory and disk to
drop nodes that cannot fit the requested `vcpus` / `memoryMiB` / `diskMiB`
*before* any request is sent. Without it, a full node is indistinguishable from
an idle one until it answers `503 Insufficient capacity` — and each such
mistake costs a failover cycle measured in minutes, not seconds. It is a first
filter and not the node's decision: see
[When a node refuses](#when-a-node-refuses-allocation).

Both fields are simply absent on aggregate-sourced records rather than `false`,
which `filterDeployableCrns()` already treats as "unknown, keep" — so nothing
is wrongly rejected. But "keep" is not "verified": the filter goes from
*informed* to *permissive*.

So defaulting to the aggregate would trade a **rare** outage for a
**permanent** rise in failed first attempts. The fallback buys the resilience
without paying that cost on every healthy day.

## Entries the list never reached

`crns.json` lists every registered node, whether its poller reached the node
or not. `filter_inactive=true` drops only the nodes the registry marked
inactive. An entry the poller did not reach has `config_from_crn: false` and
`null` for `version`, `qemu_support` and `system_usage`. It still has a score,
because the score is the network's view of the node over time and not this
poll. On 2026-12-18 the filtered list held 639 entries, and 490 of them were
of this kind.

Such an entry passes `filterDeployableCrns()`: its fields are unknown, and
unknown is kept. By score alone it can also rank first. On 2026-12-18 three
of the five candidates of one deploy were entries like this, ranked first,
second and fourth, and all three failed at once.

So the order is: nodes that reported live first, then by score.
`crnReportedLive()` is true for a record with a `version` and a
`system_usage` the node marked `active`. `filterDeployableCrns()` and
`rankCandidateCrns()` both sort by it, the shuffle of the top five stays
inside the nodes that reported, and a country preference orders the nodes
that reported before it orders the rest. Entries that never reported are not
dropped. They are tried after every node that did.

Records from the aggregate report neither field, so for them the order is the
plain score order as before, and [the reachability probe](#the-reachability-probe)
does the checking.

## When a node refuses: `allocation`

`system_usage` does not decide whether a node takes a VM. The node does, on
its own admission. On 2026-12-18 two nodes on aleph-vm 2.2.0 that published
40 to 48 GiB of available memory and about 700 GiB of available disk refused
a VM of 2 vCPU, 4096 MiB and 40960 MiB. Asked for 1 vCPU, 2048 MiB and
20480 MiB, one of them had the VM running after about 90 seconds. No field of
`crns.json` shows that limit.

The node says so itself. Since aleph-vm 2.2.0 an entry of
`GET /v2/about/executions/list` carries an `allocation` block for a VM the
node has not started:

```json
"allocation": {
  "state": "failed",
  "attempts": 3,
  "error": { "code": "insufficient_capacity", "message": "This node has no room for this VM" },
  "next_retry_at": "…"
}
```

`state` is `planned`, `resolving`, `downloading` or `failed`. A node retries a
failed start on its own, by default 30 seconds after the first failure and
doubling up to 15 minutes, so `failed` alone does not mean the VM will never
run there.
`error.code` comes from a closed set, and aleph-vm's
`doc/scheduler-allocations.md` says what each code means.

`waitForVmRuntime()` reads the block. A failed allocation is the state
`allocation-failed`, with the node's code, sentence, attempt count and next
retry in `diagnostics.allocationFailure`. What happens next depends on the
code:

| `error.code` | The wait |
| --- | --- |
| `insufficient_capacity`, `unsupported` | ends on that poll. aleph-vm documents these as "place it elsewhere" and "no later attempt does better" (`FINAL_ALLOCATION_FAILURE_CODES`) |
| any other, including one this package does not know | goes on until the VM runs or the attempts are used up. `message_unavailable` is what a node answers before it has seen a message that was only just broadcast |

Before this, such a record read as `execution-missing-host-ipv4`, and the
deploy polled a node that had already said no for all of its attempts: 40
polls, 5 seconds apart, on each such node.

The GitHub Actions path prints the block on its `[deploy] runtime …` line and
forgets the instance before it moves on. That matters because of the node's
own retries: an instance left behind could still start later and be billed.
When every candidate answered `insufficient_capacity`, the deploy fails with
a `DeployCapacityError` whose message names the vCPUs, memory and disk that
were asked for.

A node on an aleph-vm before 2.2.0 publishes no `allocation` block. For it
nothing changes.

## Confidential nodes

A confidential instance (AMD SEV-SNP, or legacy SEV / SEV-ES) can only land
on a node whose CPU supports it, and only on an aleph-vm that protects it.
Neither source says that well: crns.json has one `confidential_support` flag
that does not tell SEV-SNP from SEV, and the aggregate has nothing. The node
itself does: `GET /about/usage/system` reports `properties.cpu.features`
(e.g. `["sev", "sev_es", "sev_snp"]`) and, on SEV-SNP nodes, a
`properties.tee.sev_snp` block with the supported vCPU models; `GET
/status/config` reports `version`.

- `enrichCrnsWithTee()` reads both from the nodes whose TEE support or version
  is not known yet, a few at a time, keeping the order. `probeCrnTee()` does
  one node.
- `filterDeployableCrns(crns, { confidential: {} })` then keeps only nodes for
  which `isConfidentialCrn()` holds: SEV-SNP evidence (the TEE block or the
  `sev_snp` feature) and aleph-vm at least `MIN_CONFIDENTIAL_ALEPH_VM_VERSION`
  (2.1.2 — before it, a host-supplied LUKS2 header with a null cipher was
  accepted, aleph-im/aleph-vm#1280). `{ mode: 'sev' }` also takes SEV / SEV-ES
  nodes and the crns.json flag.
- Unknown is refused, not kept. This is the opposite of `qemu_support` and
  `system_usage` above on purpose: a confidential workload on a node that
  cannot protect it is worse than no deploy.
- `createInstanceContent({ …, trustedExecution })` puts the block into
  `environment.trusted_execution` after `assertValidTrustedExecution()` has
  checked it: legacy SEV needs a firmware hash; `sev_snp` and `tdx` need the
  runtime bundle's item hash and expected measurements for their platform.

Surveyed on 2026-10-15 through the aggregate (crns.json answered 500 that
day): of 193 nodes that answered, 12 reported SEV-SNP, 10 of them on aleph-vm
2.1.4; 3 more reported only SEV / SEV-ES. Measuring the launch, attesting the
guest and injecting secrets are not part of this package yet
([#154](https://github.com/NiKrause/relay-button/issues/154)).

Until they are, the workflow **Aleph Confidential Smoke**
(`.github/workflows/aleph-confidential-smoke.yml`, started by hand) runs the
whole path with Aleph's own CLI: it LUKS-encrypts a minimal busybox rootfs,
starts it on a chosen SEV-SNP node, attests it (AMD certificate chain, launch
measurement, policy), injects the passphrase over the attested channel, checks
that the instance keeps running and forgets it again. Each run spends a few
cents of credits from the account behind `ALEPH_PRIVATE_KEY`, and it also
forgets the uploaded image. Starting a confidential instance from a plain image
(`--confidential --image ubuntu26`) failed on two SEV-SNP nodes of different
operators in October 2026.

An encrypted rootfs is not booted like a normal instance. The measured init
unlocks it, chroots into it and runs its `/sbin/init`, which must be a regular
file that stays in the foreground. **systemd cannot run there** (it is not
PID 1), and there is no cloud-init, so SSH keys and all configuration must be
inside the image. The relay profiles' Debian images rely on both, which means a
confidential relay needs its own image flavour. With `image: debian-docker` the
smoke workflow builds a Debian rootfs under a small foreground init with sshd
and Docker, logs in after the unlock and reports what the guest offers a
workload. What it found (aleph CLI v0.22.0, runtime `snp-1.2`, kernel 6.18):

| | |
| --- | --- |
| Network | IPv4 behind NAT and a public IPv6, DNS, outbound HTTPS; mapped ports (22) reachable; no guest firewall |
| Image size | the CCN takes at most **1 GiB per upload**, so the encrypted image must stay below it |
| Disk | the CRN grows the LUKS volume to the instance disk, **not** the ext4 inside; `resize2fs` refuses in the chroot (it does not see `/` as mounted), the `EXT4_IOC_RESIZE_FS` ioctl grows it online |
| Kernel | cgroup v2 (cpuset, cpu, io, memory, pids); **no** nftables, bridge, veth, overlayfs or FUSE |
| Docker | runs with `--iptables=false --bridge=none --storage-driver=vfs`; containers use the host network and reach the internet |

So a confidential workload ships a small image and pulls its containers
after the unlock, onto the encrypted disk. vfs stores every layer in full:
in a test with about 3 GB of images, they took 23 GB of disk, so size the
disk for it. Every service binds to 127.0.0.1, because the guest has a
public IPv6 address and no firewall. Compose services need
`network_mode: host`, which is also what Aleph's own `aleph.compose/1`
programs require.

## The reachability probe

The aggregate has no liveness signal, so when candidates come from it, the
GitHub Actions deploy path verifies them itself. `filterReachableCrns()` asks
each candidate for `GET /about/executions/list` — trying `/v2/…` first, then
the v1 route — and drops the ones that do not answer. This is step 4 of the
original proposal and overlaps with the faster-failover work in
`NiKrause/relay-button#83`.

Three details worth knowing:

- Only the **head** of the ranking is probed (`max_crn_attempts × 2`).
  Failover walks the ordered tail anyway, and probing every registered node
  would cost more than it saves.
- A non-404 answer counts as alive. The node is clearly serving requests; only
  a missing route justifies falling back to the v1 path.
- If **nothing** answers, the unverified ranking is kept rather than failing
  the run. A runner that cannot reach CRNs directly should still get to try.

The probe replaces some of what `crns.json` polling gave us, but not all of it:
it proves a node is *answering*, not that it has capacity or QEMU support.
That is why it is a safety net for the fallback, not a reason to prefer it.

### In the browser

The browser probes too, with two differences that matter.

**It runs at deploy time, not at refresh time.** The CRN picker renders from
the list as it arrives; the probe fires once the user has committed to
deploying, against the (at most five) candidates that would actually be tried.
Probing during refresh would put N round-trips in front of the picker for
every page load.

**It distinguishes "dead" from "blocked".** A cross-origin request that never
reaches the node — CORS, a blocked port, an offline client — is our origin's
problem, not evidence about the node. `probeCrnAvailability()` therefore
returns three verdicts:

| Verdict | Meaning | Effect |
| --- | --- | --- |
| `reachable` | the node served its executions list | kept |
| `unreachable` | the node answered, but with an error status | dropped |
| `unknown` | the request never got an answer (`blocked`) | **kept** |

Dropping candidates for our own origin restriction would be worse than not
probing at all, so `unknown` keeps the node in the running. A CRN the user
pinned by hand is never dropped either — an explicit choice outranks the probe.

## Choosing the source explicitly

All three surfaces take the same three values:

| Value | Behavior |
| --- | --- |
| `auto` (default) | read `crns.json`, fall back to the aggregate |
| `aggregate` | skip `crns.json` entirely |
| `list` | **disable** the fallback, so an outage surfaces as an error |

`list` exists for testing: it is the only way to see the failure the fallback
normally hides.

### GitHub Actions

```yaml
- uses: NiKrause/relay-button/.github/actions/aleph-vm-deploy@main
  with:
    crn_source: aggregate
```

Or `ALEPH_VM_CRN_SOURCE=aggregate` when driving `@le-space/node` directly.

### Browser: the `crnSource` prop

```jsx
<SponsorRelayFab crnSource="aggregate" />
```

### Browser: the live switch

For testing against the real network, the prop is inconvenient — it needs a
rebuild, and a `crns.json` outage is not something you can reproduce on demand.
`localStorage.LE_SPACE_CRN_SOURCE` overrides the prop and is **read on every
refresh**, so it takes effect on the next refresh cycle without a page reload:

```js
// Force the decentralized path and watch it pick a node
localStorage.LE_SPACE_CRN_SOURCE = 'aggregate'

// Prove the fallback is what is saving you — this one throws on an outage
localStorage.LE_SPACE_CRN_SOURCE = 'list'

// Back to normal
localStorage.removeItem('LE_SPACE_CRN_SOURCE')
```

Pair it with `localStorage.LE_SPACE_UI_DEBUG = '1'` to see which source was
used, why the fallback triggered, and what the probe dropped:

```
[le-space/ui] crns:fallback { source: 'aggregate', count: 42, listError: 'CRN list request failed: 502' }
[le-space/ui] crns:probe   { message: 'Skipping 1 unreachable CRN of 5 probed' }
```

The current source is also on the controller state as `crnSource`
(`'list' | 'aggregate' | null`), so a host app can surface it in its own UI.

## What would make the aggregate a safe default

Nothing here is permanent. The default flips the moment the capacity gap
closes, for example if:

- CRNs expose QEMU support and free capacity on an endpoint the probe already
  hits, so one round-trip recovers both fields; or
- the corechannel aggregate itself grows those fields; or
- the deploy path gets cheap enough failover (503 fast-fail, a per-deployer
  failure ledger with cooldown) that a wrong first pick stops being expensive.

Until then, `crns.json` stays the preferred source and the aggregate keeps the
deploy path alive when it is not there.
