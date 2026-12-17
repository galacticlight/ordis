// Mock of the macOS OrdisVizHelper for tests (XDE-17): reads NDJSON from stdin, appends each line to argv[2],
// writes "EOF" and exits 0 when stdin ends. Flags: --ignore-eof (stay alive until a signal), --exit-after-first (quit
// after one line, like the Operator closing the window). Opens no sockets.
import { appendFileSync, writeFileSync } from 'node:fs'
const out = process.argv[2]
const ignoreEof = process.argv.includes('--ignore-eof')
const exitAfterFirst = process.argv.includes('--exit-after-first')
writeFileSync(out, 'ARGV ' + JSON.stringify(process.argv.slice(3)) + '\n')
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    appendFileSync(out, buf.slice(0, i) + '\n')
    buf = buf.slice(i + 1)
    if (exitAfterFirst) process.exit(0)
  }
})
process.stdin.on('end', () => {
  appendFileSync(out, 'EOF\n')
  if (ignoreEof) setInterval(() => undefined, 1000)
  else process.exit(0)
})
