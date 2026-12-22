import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../../", import.meta.url);

test("runner action pins API order, exact version, and never outputs its bearer secret", async () => {
  const action = await readFile(
    new URL(".github/actions/aleph-playwright-runner/action.yml", root),
    "utf8",
  );
  assert.match(action, /https:\/\/api2\.aleph\.im,https:\/\/api\.aleph\.im/);
  assert.match(action, /playwright-1\.61\.1/);
  assert.match(action, /\{\"playwrightVersion\":\"1\.61\.1\"\}/);
  assert.doesNotMatch(action, /^  secret:\s*\n\s*value:/mu);
  assert.match(action, /auto_configure: ["']false["']/);
  assert.match(action, /verify_reachability: ["']false["']/);
});

test("cleanup action requires exact INSTANCE input and is documented under always", async () => {
  const [action, cli, readme] = await Promise.all([
    readFile(
      new URL(
        ".github/actions/aleph-playwright-runner-cleanup/action.yml",
        root,
      ),
      "utf8",
    ),
    readFile(new URL("../src/cleanup-cli.ts", import.meta.url), "utf8"),
    readFile(
      new URL(".github/actions/aleph-playwright-runner/README.md", root),
      "utf8",
    ),
  ]);
  assert.match(action, /instance_item_hash:/);
  assert.match(action, /playwright-runner-cleanup/);
  assert.match(action, /--package=@le-space\/playwright/);
  assert.match(cli, /\^\[a-f0-9\]\{64\}\$/);
  assert.match(cli, /waitForAlephInstanceDeletion/);
  assert.match(readme, /if: always\(\)/);
});

test("live validation performs a real remote connect and exact cleanup under always", async () => {
  const workflow = await readFile(
    new URL(".github/workflows/playwright-runner-live-validation.yml", root),
    "utf8",
  );
  assert.match(workflow, /chromium\.connect/);
  assert.match(
    workflow,
    /if: always\(\) && steps\.runner\.outputs\.instance_item_hash != ''/,
  );
  assert.match(workflow, /aleph-playwright-runner-cleanup/);
  assert.match(workflow, /playwright-\$\{\{ github\.repository_owner \}\}/);
});

test("every path behind the runner proxy asks for the credential first", async () => {
  const caddyfile = (
    await readFile(
      new URL(
        "packages/rootfs/reference/playwright-runner/rootfs/Caddyfile",
        root,
      ),
      "utf8",
    )
  ).replace(/^\s*#.*\n/gmu, "");
  // Outside `route`, Caddy answers a `handle` block before a bare `respond`,
  // so a handled path would be served without the credential.
  const route = /\n\troute \{\n([\s\S]*)\n\t\}\n\}\s*$/u.exec(caddyfile)?.[1];
  assert.ok(route, "the site block ends in one route block");
  assert.match(route, /^\s*respond @unauthorized 401/u);
  const outside = caddyfile.replace(route, "");
  assert.doesNotMatch(outside, /\b(?:handle|handle_path|reverse_proxy)\b/u);
  assert.match(route, /handle_path \/ipv6-only\/\* \{/u);
});

test("the browser without IPv4 is opt-in, proven in the guest, and reached through the proxy", async () => {
  const [action, script] = await Promise.all([
    readFile(
      new URL(".github/actions/aleph-playwright-runner/action.yml", root),
      "utf8",
    ),
    readFile(
      new URL(
        ".github/actions/aleph-playwright-runner/ipv6-only-namespace.sh",
        root,
      ),
      "utf8",
    ),
  ]);
  assert.match(action, /ipv6_only_browser:[\s\S]*?default: "false"/u);
  assert.match(action, /if: \$\{\{ inputs\.ipv6_only_browser == 'true' \}\}/u);
  assert.match(action, /ws_endpoint=\$\{WS_ENDPOINT\}\/ipv6-only\//u);
  // The server listens on the namespace's side of the link, never on a
  // public address: the proxy is the only way to it.
  assert.match(script, /LINK_NS=fd00:/u);
  assert.match(script, /run-server --host \$\{LINK_NS\}/u);
  assert.match(script, /ip netns exec "\$NS" curl -4/u);
  assert.match(script, /the namespace has IPv4 after all/u);
});
