// Build the standalone offline persona previews (XDE-18):
//   node scripts/buildPersonaPreviews.mjs [outDir]
// Default outDir: out/persona-previews (repo-relative, git-ignored build output)
// Bundles src/previews/avatarPreview.ts and src/previews/mossVerdinPreview.ts (the REAL ported
// AvatarPersonaForm / MossVerdinForm) with three 0.170.0 from node_modules into one classic inline script
// per page, so they run from file:// under a strict no-network CSP. Output is deterministic (no timestamps).
import { build } from 'esbuild'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(process.argv[2] || resolve(root, 'out/persona-previews'))
mkdirSync(outDir, { recursive: true })

const threeVersion = JSON.parse(readFileSync(resolve(root, 'node_modules/three/package.json'), 'utf8')).version
if (threeVersion !== '0.170.0') throw new Error('expected three 0.170.0, found ' + threeVersion)

const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'none'; font-src 'none'; media-src 'none'; worker-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"

function page(title, label, js) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<!-- Zero network by policy: nothing may be fetched, connected to, or embedded. -->
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${title}</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #0b0a09; }
  body.alpha { background: transparent; }
  canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; display: block; }
</style>
</head>
<body>
<canvas id="c" aria-label="${label}"></canvas>
<script>
/* three.js r170 (0.170.0) is bundled inline below under the MIT licence:
 * Copyright (c) 2010-2024 three.js authors. Permission is hereby granted, free of charge, to any person
 * obtaining a copy of this software and associated documentation files (the "Software"), to deal in the
 * Software without restriction, including without limitation the rights to use, copy, modify, merge,
 * publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
 * Software is furnished to do so, subject to the following conditions: The above copyright notice and
 * this permission notice shall be included in all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND. */
${js}</script>
</body>
</html>
`
}

const pages = [
  ['src/previews/avatarPreview.ts', 'avatar-preview.html', 'Ordis · Avatar persona', 'Ordis, Avatar persona'],
  ['src/previews/mossVerdinPreview.ts', 'moss-verdin-preview.html', 'Ordis · Moss Verdin persona', 'Ordis, Moss Verdin persona']
]

for (const [entry, out, title, label] of pages) {
  const r = await build({
    entryPoints: [resolve(root, entry)],
    bundle: true,
    format: 'iife',
    minify: true,
    write: false,
    target: ['safari15'],
    legalComments: 'inline',
    charset: 'utf8',
    nodePaths: [resolve(root, 'node_modules')],
    logLevel: 'warning'
  })
  const js = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
  const html = page(title, label, js)
  writeFileSync(resolve(outDir, out), html)
  console.log(out, Buffer.byteLength(html), 'bytes')
}
