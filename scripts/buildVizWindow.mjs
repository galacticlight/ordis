#!/usr/bin/env node
// Builds the Ordis neural context window page (XDE-17): one offline HTML file with three 0.170.0 vendored from
// node_modules (no CDN) and a strict no-network CSP.
//   node scripts/buildVizWindow.mjs [--out <file>]
// Default output: native/OrdisVizHelper/Resources/ordis-viz.html (gitignored; rebuildable).
import { build } from 'esbuild'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argOut = process.argv.indexOf('--out')
const out = resolve(argOut > -1 ? process.argv[argOut + 1] : resolve(root, 'native/OrdisVizHelper/Resources/ordis-viz.html'))

export const VIZ_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; " +
  "font-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'"

const threeVersion = JSON.parse(readFileSync(resolve(root, 'node_modules/three/package.json'), 'utf8')).version
if (threeVersion !== '0.170.0') throw new Error('expected three 0.170.0, found ' + threeVersion)

const result = await build({
  entryPoints: [resolve(root, 'src/vizWindow/main.ts')],
  bundle: true,
  format: 'iife',
  minify: true,
  write: false,
  target: ['safari16'],
  legalComments: 'inline',
  logLevel: 'warning'
})
const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
const html =
  '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
  '<meta http-equiv="Content-Security-Policy" content="' + VIZ_CSP + '">\n' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
  '<meta name="color-scheme" content="dark">\n' +
  '<title>Ordis · context</title>\n' +
  '<style>html,body{margin:0;height:100%;background:#0b0a09;overflow:hidden}canvas{display:block;width:100vw;height:100vh}</style>\n' +
  '</head>\n<body>\n<canvas id="viz"></canvas>\n<script>' + js + '<\/script>\n</body>\n</html>\n'
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, html)
console.log(out, Buffer.byteLength(html), 'bytes', 'three', threeVersion, 'sha256', createHash('sha256').update(html).digest('hex'))
