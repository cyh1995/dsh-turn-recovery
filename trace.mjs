import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

export function createTrace(logger, directory) {
  let reportedError = false
  if (directory !== undefined) {
    if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('traceDir must be an absolute path')
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
    } catch (error) {
      reportedError = true
      directory = undefined
      logger?.warn?.(`[dsh-turn-recovery] trace directory unavailable; using host log (${error.code ?? 'mkdir error'})`)
    }
  }
  const instanceId = randomUUID()
  return (type, session, fields = {}) => {
    const at = new Date().toISOString()
    const row = { at, type, plugin_version: version, instance_id: instanceId, session_id: session?.id, ...fields }
    const line = JSON.stringify(row)
    if (directory === undefined) {
      logger?.info?.(`[dsh-turn-recovery] ${line}`)
      return
    }
    try {
      const path = join(directory, `turn-recovery-${at.slice(0, 10)}.jsonl`)
      appendFileSync(path, line + '\n', { mode: 0o600 })
    } catch (error) {
      if (!reportedError) {
        reportedError = true
        logger?.warn?.(`[dsh-turn-recovery] trace file unavailable; using host log (${error.code ?? 'write error'})`)
      }
      logger?.info?.(`[dsh-turn-recovery] ${line}`)
    }
  }
}
