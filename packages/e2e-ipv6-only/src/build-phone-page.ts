// Writes the phone page as one HTML file. It has to be served over https:
// a browser hands out neither WebRTC nor the clipboard to a local file.
//
//   node ./src/build-phone-page.ts

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

import { RELAY_OWNERS, registeredRelays } from './find-relays.ts'

/** The relays that ran when the page was built, for a phone Aleph does not answer. */
export interface KnownRelays {
  relays: readonly string[]
  foundOn: string
}

const STYLE = `
:root{color-scheme:light dark}
body{font:17px/1.45 system-ui,sans-serif;margin:0 auto;max-width:34rem;padding:1rem}
button{font:inherit;display:block;width:100%;padding:.8rem;margin:.6rem 0;border-radius:.6rem;border:1px solid}
ul{list-style:none;padding:0}li{padding:.4rem 0;border-bottom:1px solid #8884;overflow-wrap:anywhere}
li::before{content:"\\2013";display:inline-block;width:1.6rem}li.ok::before{content:"\\2713";color:#178a3c}li.bad::before{content:"\\2717";color:#d0342c}
#code{background:#fff;max-width:20rem}#code svg{display:block;width:100%;height:auto}pre{white-space:pre-wrap;overflow-wrap:anywhere}
[hidden]{display:none}`

export async function buildPhonePage(known: KnownRelays, owners: readonly string[] = RELAY_OWNERS): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./phone-page.ts', import.meta.url))],
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022', 'safari16'],
    define: { __KNOWN_RELAYS__: JSON.stringify(known), __RELAY_OWNERS__: JSON.stringify(owners) },
    write: false,
    logLevel: 'silent',
  })
  const script = (result.outputFiles[0]?.text ?? '').replaceAll('</script', '<\\/script')
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Relay connection test</title>
<style>${STYLE}</style>
<h1>Relay connection test</h1>
<p>Shows how far this device gets with a relay, and with a second device. The result names kinds of addresses, not the addresses. <a href="../docs/guides/phone-connection-test">What the lines mean</a></p>
<button id="alone">Test this device</button>
<button id="pair">Test with a second device</button>
<p id="status" role="status"></p>
<div id="invite" hidden><div id="code"></div><p><a id="link">Link for the other device</a></p></div>
<ul id="results"></ul>
<button id="copy" hidden>Copy the result</button>
<pre id="text" hidden></pre>
<script type="module">${script}</script>
</html>
`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let relays: string[] = []
  let problem = 'none registered'
  try {
    relays = await registeredRelays(RELAY_OWNERS)
  } catch (error) {
    problem = String(error)
  }
  // The page works without them wherever Aleph answers, so they do not hold up the docs.
  if (relays.length === 0) process.stderr.write(`::warning::The phone page names no relay to fall back to: ${problem}\n`)
  const output = process.env.OUTPUT_PATH?.trim() || fileURLToPath(new URL('../dist/phone.html', import.meta.url))
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, await buildPhonePage({ relays, foundOn: new Date().toISOString().slice(0, 10) }))
  process.stdout.write(`${output}\n`)
}
