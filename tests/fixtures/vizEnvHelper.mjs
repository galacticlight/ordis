// Mock helper that dumps its environment variable NAMES (never values) to argv[2], then exits on stdin EOF. No sockets.
import { writeFileSync } from 'node:fs'
writeFileSync(process.argv[2], JSON.stringify(Object.keys(process.env).sort()) + '\n')
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
