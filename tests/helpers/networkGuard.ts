import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { vi } from 'vitest'

export interface NetworkGuard {
  calls: string[]
  restore(): void
}

/**
 * Replace every Node/global network entry point with a spy that records the attempt and throws.
 * Tests assert `calls` is empty afterwards. Covers fetch, http(s).request/get, net.connect /
 * createConnection, tls.connect and dns.lookup/resolve.
 */
export function installNetworkGuard(): NetworkGuard {
  const calls: string[] = []
  const block = (name: string) => (...args: unknown[]) => {
    calls.push(`${name} ${String(args[0])}`.slice(0, 200))
    throw new Error(`network blocked in test: ${name}`)
  }
  const spies = [
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      calls.push(`fetch ${String(input)}`.slice(0, 200))
      throw new Error('network blocked in test: fetch')
    }),
    vi.spyOn(http, 'request').mockImplementation(block('http.request') as never),
    vi.spyOn(http, 'get').mockImplementation(block('http.get') as never),
    vi.spyOn(https, 'request').mockImplementation(block('https.request') as never),
    vi.spyOn(https, 'get').mockImplementation(block('https.get') as never),
    vi.spyOn(net, 'connect').mockImplementation(block('net.connect') as never),
    vi.spyOn(net, 'createConnection').mockImplementation(block('net.createConnection') as never),
    vi.spyOn(tls, 'connect').mockImplementation(block('tls.connect') as never),
    vi.spyOn(dns, 'lookup').mockImplementation(block('dns.lookup') as never),
    vi.spyOn(dns, 'resolve').mockImplementation(block('dns.resolve') as never)
  ]
  return { calls, restore: () => spies.forEach((s) => s.mockRestore()) }
}
