import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { evaluatePluginCompatibility, getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)))
const runtime = getDshRuntimeVersion()
for (const version of [runtime, '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.99', '0.3.1-rc.2', '0.3.9']) {
  assert.equal(evaluatePluginCompatibility(pkg, {}, version), undefined, 'unsupported runtime ' + version)
}
for (const version of ['0.3.0-alpha.1', '0.4.0-alpha.1', '0.4.0', '1.0.0']) {
  assert.ok(evaluatePluginCompatibility(pkg, {}, version), 'unexpected match ' + version)
}
const { apply } = await import('./index.mjs')
console.log(pkg.name, pkg.version, 'DSH', runtime)
const handlers = new Map()
apply({
  on: (name, fn) => handlers.set(name, fn),
  llm: { async *stream() {
    yield { type: 'text-delta', index: 0, text: 'true' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } },
}, { mode: 'continue' })
const turn = 1
const events = [
  { type: 'turn/start', data: { turn } },
  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Read two reports' }] } },
  { type: 'step/start', data: { turn, step: 1 } },
  { type: 'assistant/message', seq: 4, data: { turn, step: 1,
    message: { content: [{ type: 'text', text: 'I will read them now.' }] } } },
]
const steers = []
const agent = {
  session: { id: 'test', snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'fixture', model: 'fixture' } }) },
  steer: input => steers.push(input),
}
for (let i = 0; i < 2; i++) {
  await handlers.get('agent/turn-stopping')({ agent, turn, signal: new AbortController().signal })
}
assert.equal(steers.length, 1)
assert.equal(steers[0].role, 'user')
assert.equal(steers[0].source.kind, 'plugin:dsh-turn-recovery')
