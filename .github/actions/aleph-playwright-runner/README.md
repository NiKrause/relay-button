# Aleph Playwright runner action

Deploys the published `playwright-runner` RootFS, injects a one-run bearer
secret and TLS certificate over SSH, starts the preinstalled systemd services,
and verifies the authenticated Playwright `1.61.1` endpoint.

The secret is an input and is never emitted as an output. Consumers must run
the separate cleanup action under `always()` using the exact deployment output:

```yaml
- id: runner
  uses: NiKrause/relay-button/.github/actions/aleph-playwright-runner@main
  with:
    aleph_private_key: ${{ secrets.ALEPH_PLAYWRIGHT_PRIVATE_KEY }}
    rootfs_item_hash: ${{ vars.ALEPH_PLAYWRIGHT_ROOTFS_ITEM_HASH }}
    name: playwright-${{ github.repository_owner }}-${{ github.event.repository.name }}-${{ github.run_id }}-${{ github.run_attempt }}
    ssh_public_key: ${{ env.ALEPH_VM_SSH_PUBLIC_KEY }}
    ssh_private_key_path: ${{ env.ALEPH_PLAYWRIGHT_SSH_KEY }}
    secret: ${{ env.ALEPH_PLAYWRIGHT_SECRET }}

- if: always() && steps.runner.outputs.instance_item_hash != ''
  uses: NiKrause/relay-button/.github/actions/aleph-playwright-runner-cleanup@main
  with:
    aleph_private_key: ${{ secrets.ALEPH_PLAYWRIGHT_PRIVATE_KEY }}
    instance_item_hash: ${{ steps.runner.outputs.instance_item_hash }}
```

The cleanup action tolerates an empty `instance_item_hash`, so the guard above
is belt-and-braces: a deploy that never created an INSTANCE has already forgotten
its own failed deployment, and the cleanup step now skips instead of failing the
run a second time.

## Placement

Deployment defaults to `manual` placement, which walks the ranked CRN list and
names each node it tries. Aleph's own scheduler is a single anonymous attempt —
one placement candidate, no failover — so a node that never exposes execution
networking loses the whole run, and the log cannot say which node it was. Pass
`placement_strategy: scheduler` to opt back into it.

| Input | Default | Purpose |
| --- | --- | --- |
| `placement_strategy` | `manual` | `manual` iterates ranked CRNs; `scheduler` lets Aleph pick one |
| `crn_hash` | empty | Run on exactly this node |
| `max_crn_attempts` | `5` | Ranked CRNs to try; ignored under `scheduler` |
| `runtime_attempts` | `40` | Polls waiting for the CRN to expose runtime networking |
| `runtime_delay_ms` | `5000` | Delay between those polls |

## A browser without IPv4

`ipv6_only_browser: true` starts a second browser server on the same VM, in a
network namespace that has an IPv6 route and no IPv4 address at all. The VM
keeps IPv4, because the run is steered over it; Caddy forwards the path
`/ipv6-only/` to the second server and asks for the same Bearer credential.

| Output | Meaning |
| --- | --- |
| `ipv6_only_ws_endpoint` | Endpoint of the browser server without IPv4 |
| `ipv6_only_evidence_path` | What the guest measured while cutting IPv4 off, as JSON |
| `ipv6` | The VM's own IPv6 address, when the node reports one |

The namespace gets its IPv6 as a second address out of the VM's own range
(`"mode": "routed"` in the evidence). Where a node does not deliver that
address, the guest rewrites a private address to the VM's own instead
(`"mode": "nat66"`). The browser has no IPv4 either way; only in the first
case does it have a public address of its own, which is what its WebRTC
candidates then show.

Before the browser server starts, `ipv6-only-namespace.sh` checks the cut from
the shell: the namespace has no IPv4 address and no IPv4 route, a request to an
IPv4 address fails there and succeeds from the guest, and a name resolves
through the namespace's own resolver over IPv6. The step fails if any of that
does not hold.

The packages this needs (`iproute2`, `nftables`, `unbound`) are installed
when the step runs; the published RootFS does not carry them.

`packages/e2e-ipv6-only` is the run that uses both browsers: it repeats the
proof from inside a page and then dials a relay from each.

Generate and mask the secret and SSH identity in the consumer workflow. Do not
store either in the RootFS or artifacts.
