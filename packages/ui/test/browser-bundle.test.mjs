import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import test from 'node:test'

// The widget runs in a browser, and its published bundles inline core,
// browser, aleph-bootstrap and their dependencies. tsup builds for Node unless
// it is told otherwise. It then picks the `node` export condition of
// everything it inlines. From 0.13.0 that put `import { isIPv4 } from "net"`
// (@chainsafe/is-ip) into the bundle, along with Node's `buffer` and `crypto`
// (uint8arrays, multiformats, @libp2p/crypto). A Vite app stopped at
// `"isIPv4" is not exported by "__vite-browser-external"`, and the tests here
// stayed green because Node has `net`.
//
// So: whatever a bundle still imports has to be a package the consumer
// installs (a dependency or peer of @le-space/ui), and never a Node builtin.

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const declared = new Set([
  ...Object.keys(packageJson.dependencies ?? {}),
  ...Object.keys(packageJson.peerDependencies ?? {}),
])
const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]))

/** The package a bare specifier names: `react/jsx-runtime` → `react`, `@a/b/c` → `@a/b`. */
function packageOf(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

/** Every module a bundle loads: static imports and re-exports, side-effect imports, import(), require(). */
function specifiersOf(source) {
  const patterns = [
    /^\s*(?:import|export)\b[^'"]*?\bfrom\s*["']([^"']+)["']/gm,
    /^\s*import\s*["']([^"']+)["']/gm,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    /\b(?:__)?require\(\s*["']([^"']+)["']\s*\)/g,
  ]
  return [...new Set(patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1])))]
}

for (const bundle of ['shared', 'react']) {
  test(`dist/${bundle} loads nothing a browser bundler cannot resolve`, async () => {
    const source = await readFile(new URL(`../dist/${bundle}/index.js`, import.meta.url), 'utf8')
    const specifiers = specifiersOf(source)

    assert.ok(specifiers.length > 0, 'expected the bundle to import its declared packages')
    assert.deepEqual(
      specifiers.filter((specifier) => builtins.has(specifier) || builtins.has(packageOf(specifier))),
      [],
      'Node builtins in a browser bundle',
    )
    assert.deepEqual(
      specifiers.filter((specifier) => !specifier.startsWith('.') && !declared.has(packageOf(specifier))),
      [],
      'imports of packages @le-space/ui does not declare',
    )
  })
}
