// Mock helper that ignores stdin EOF and SIGTERM (XDE-17 QA F1): only SIGKILL (or SIGINT) ends it.
// argv[2] = output file. Writes "READY <pid>", "EOF" when stdin ends, "SIGTERM" when SIGTERM arrives. No sockets.
import { appendFileSync, writeFileSync } from 'node:fs'
const out = process.argv[2]
writeFileSync(out, 'READY ' + process.pid + '\n')
process.on('SIGTERM', () => appendFileSync(out, 'SIGTERM\n'))
process.stdin.resume()
process.stdin.on('end', () => {
  appendFileSync(out, 'EOF\n')
  setInterval(() => undefined, 1000)
})
