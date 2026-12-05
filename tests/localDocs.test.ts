import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LOCAL_BACKEND_BASE_URLS } from '@shared/llm/localEndpoint'

const read = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8')
const port = (url: string): string => new URL(url).port

describe('local model docs stay coherent with the code', () => {
  const docs = read('docs/LOCAL_MODEL.md')

  it('the llama-server command passes the same --port Ordis dials', () => {
    const command = docs.split('\n').find((line) => line.includes('llama-server -hf')) ?? ''
    expect(command).toContain(`--port ${port(LOCAL_BACKEND_BASE_URLS.llamacpp)}`)
    expect(command).toContain('--host 127.0.0.1')
    expect(command).toContain('--jinja')
  })

  it('does not claim 9931 is the upstream default without the version caveat', () => {
    expect(docs).not.toMatch(/`--port` default 9931, llama\.cpp tools\/server\/README\.md:195/)
    expect(docs).toMatch(/PR #30159/)
    expect(docs).toMatch(/always pass `--port`/)
    expect(read('src/shared/llm/localEndpoint.ts')).toMatch(/PR #30159/)
  })

  it('tells Ollama users to start the server and flags the 8080 collision', () => {
    expect(docs).toContain('`ollama serve`')
    expect(docs).toMatch(/Ollama app running/)
    expect(docs).toMatch(/Port collision: MLX-LM uses 8080/)
  })

  it('.env.example lists every local env var localSettingsFromEnv reads', () => {
    const env = read('.env.example')
    for (const name of ['ORDIS_LOCAL', 'ORDIS_LOCAL_BACKEND', 'ORDIS_LOCAL_PROFILE', 'ORDIS_LOCAL_BASE_URL', 'ORDIS_LOCAL_MODEL']) {
      expect(env).toMatch(new RegExp(`^# ${name}=`, 'm'))
    }
  })

  it('README names the real Settings entry points, not a gear', () => {
    const readme = read('README.md')
    expect(readme).not.toMatch(/\(gear\)/)
    expect(readme).toMatch(/Settings…\*\* in the tray menu/)
    expect(readme).toContain('`Cmd+,`')
  })
})
