import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { installRecovery } from './recovery.mjs'
import { createTrace } from './trace.mjs'

const text = value => ({ type: 'text', text: value })
const turn = 1
const promise = '接下来我会核实这条根因，并检查其余交付项。'
const nativeStop = [{ type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } }]

function harness(options = {}) {
  const handlers = new Map()
  const rows = []
  const judgments = []
  let lastMessage = 0
  const { taskService, ...config } = options
  installRecovery({
    on: (name, callback) => handlers.set(name, callback),
    get: name => name === 'workspaceTaskRecovery' ? taskService : undefined,
  }, {
    mode: 'continue',
    judgeTimeoutMs: 1000,
    trace: (type, session, fields) => rows.push({ type, session_id: session?.id, ...fields }),
    judge: async input => { judgments.push(input); return true },
    createUserMessage: message => ({ ...message, role: 'user', id: `message-${++lastMessage}` }),
    ...config,
  })
  function open(id, { reply = promise, user = '请查三个文件', source = { kind: 'user' }, priorTool = true } = {}) {
    const events = []
    const steers = []
    const session = {
      id,
      snapshotEvents: () => events,
      requestHeader: () => ({ config: { provider: 'fixture', model: 'fixture-model' } }),
    }
    function append(type, data) {
      const event = { type, seq: events.length + 1, time: 1, data }
      events.push(event)
      handlers.get('session/event')(session, event)
    }
    const agent = {
      session,
      inbox: { nextStep: [], nextTurn: [] },
      steer(message) {
        steers.push(message)
        append('agent/inbox/spliced', { target: 'next-step', inserted: [message] })
      },
    }
    append('turn/start', { turn })
    append('step/start', { turn, step: 1 })
    append('user/message', { id: `${id}-input`, source, content: [text(user)] })
    if (priorTool) {
      append('assistant/message', { turn, step: 1, message: {
        content: [{ type: 'tool-call', id: `${id}-call`, name: 'read', arguments: 'PRIVATE_ARGS' }],
      }, stream: nativeStop })
      append('tool/call', { turn, step: 1, callId: `${id}-call`, name: 'read', arguments: 'PRIVATE_ARGS' })
      append('tool/result', { turn, step: 1, message: {
        toolCallId: `${id}-call`, source: { kind: 'tool', callId: `${id}-call` }, content: [text('PRIVATE_RESULT')],
      } })
      append('step/end', { turn, step: 1 })
      append('step/start', { turn, step: 2 })
    }
    const step = priorTool ? 2 : 1
    append('assistant/message', { turn, step, message: {
      source: { provider: 'fixture', model: 'fixture-model' }, content: [text(reply)],
    }, stream: nativeStop })
    append('step/end', { turn, step })
    return {
      agent, append, steers,
      close: (signal = new AbortController().signal) => handlers.get('agent/turn-stopping')({ agent, turn, signal }),
      closeTurn: (which, signal = new AbortController().signal) => handlers.get('agent/turn-stopping')({ agent, turn: which, signal }),
      frame: frame => handlers.get('agent/assistant-stream')({ agent, frame }),
      claim: message => handlers.get('agent/inbox/claimed')({ agent, turn, message }),
      end: kind => append('turn/end', { turn, reason: { kind } }),
    }
  }
  return { rows, open, judgments, decisions: () => rows.filter(row => row.type === 'recovery/decision').map(row => row.decision) }
}

test('same turn number is isolated across overlapping sessions and deduplicated within each session', async () => {
  const pending = []
  const host = harness({ judge: () => new Promise(resolve => pending.push(resolve)) })
  const supervisor = host.open('supervisor')
  const video = host.open('video')
  const both = [supervisor.close(), video.close()]
  assert.equal(pending.length, 2)
  pending.forEach(resolve => resolve(true))
  await Promise.all(both)
  assert.equal(supervisor.steers.length, 1)
  assert.equal(video.steers.length, 1)
  assert.notEqual(supervisor.steers[0].id, video.steers[0].id)
  assert.deepEqual(supervisor.steers[0].source, { kind: 'plugin:dsh-turn-recovery' })
  supervisor.end('completed')
  await video.close()
  assert.equal(video.steers.length, 1)
  assert.equal(host.decisions().at(-1), 'limit_reached')
})

test('observe identifies an explicit promise with no previous tool and makes no judge request', async () => {
  const host = harness({ mode: 'observe' })
  const agent = host.open('supervisor', { priorTool: false })
  await agent.close()
  assert.deepEqual(host.decisions(), ['candidate_observed'])
  assert.equal(host.judgments.length, 0)
  assert.equal(agent.steers.length, 0)
})

test('continue catches an explicit no-tool promise, and uses this turn’s forwarded request', async () => {
  const host = harness()
  const agent = host.open('video', { priorTool: false, user: '只读检查入口', source: { kind: 'agent-message', senderSessionId: 'supervisor' } })
  await agent.close()
  assert.equal(agent.steers.length, 1)
  assert.deepEqual(host.judgments[0].summary.requests, ['只读检查入口'])
  assert.deepEqual(host.judgments[0].route, { provider: 'fixture', model: 'fixture-model' })
})

test('judge false or malformed verdict leaves the turn without a steer', async () => {
  for (const verdict of [false, 'true']) {
    const host = harness({ judge: async () => verdict })
    const agent = host.open('qa')
    await agent.close()
    assert.equal(agent.steers.length, 0)
    assert.deepEqual(host.decisions(), ['judge_false'])
  }
})

test('a denial, unknown tool outcome, or existing inbox input takes precedence', async () => {
  const host = harness()
  const denied = host.open('denied')
  denied.append('approval/asked', { id: 'authorization', toolName: 'read', reason: 'PRIVATE_APPROVAL' })
  denied.append('approval/decided', { id: 'authorization', outcome: 'rejected' })
  const unknown = host.open('unknown')
  unknown.append('tool/result', { turn, step: 2, message: { toolCallId: 'unknown-call', isError: true },
    error: { code: 'TOOL_OUTCOME_UNKNOWN', reason: 'PRIVATE_ERROR' } })
  const queued = host.open('queued')
  queued.agent.inbox.nextTurn.push({ id: 'real-input' })
  for (const agent of [denied, unknown, queued]) {
    await agent.close()
    assert.equal(agent.steers.length, 0)
  }
  assert.deepEqual(host.decisions(), ['approval_blocked', 'tool_outcome_unknown', 'inbox_pending'])
  assert.equal(host.judgments.length, 0)
  assert.doesNotMatch(JSON.stringify(host.rows), /PRIVATE_APPROVAL|PRIVATE_ERROR/)
})

test('a user stop during the judge cannot wake another turn', async () => {
  const controller = new AbortController()
  const host = harness({ judge: async () => { controller.abort(); return true } })
  const agent = host.open('video')
  await agent.close(controller.signal)
  assert.equal(agent.steers.length, 0)
  assert.deepEqual(host.decisions(), ['cancelled'])
})

test('timed-out or failed judge lets the conversation end without a steer', async () => {
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    const timeout = harness({ judge: () => new Promise(() => {}), judgeTimeoutMs: 5 })
    const timed = timeout.open('timed')
    await timed.close()
    assert.deepEqual(timeout.decisions(), ['judge_timeout'])
    assert.equal(timed.steers.length, 0)
    const failing = harness({ judge: async () => { throw new Error('PRIVATE_PROVIDER_ERROR') } })
    const agent = failing.open('failing')
    await agent.close()
    assert.deepEqual(failing.decisions(), ['judge_failed'])
    assert.equal(agent.steers.length, 0)
    assert.doesNotMatch(JSON.stringify(failing.rows), /PRIVATE_PROVIDER_ERROR/)
  } finally {
    clearTimeout(keepAlive)
  }
})

test('unassembled tool stream and max-tokens are diagnosable without a repeated tool action', async () => {
  const host = harness()
  const agent = host.open('video')
  agent.frame({ type: 'start', attemptId: 'http-attempt', turn, step: 2 })
  agent.frame({ type: 'chunk', attemptId: 'http-attempt', chunk: {
    type: 'tool-call-delta', index: 0, id: 'call-fragment', argumentsDelta: 'PRIVATE_STREAM',
  } })
  agent.frame({ type: 'chunk', attemptId: 'http-attempt', chunk: { type: 'finish', reason: { kind: 'stop' } } })
  agent.frame({ type: 'end', attemptId: 'http-attempt', index: 2, outcome: { kind: 'committed', seq: 9 } })
  await agent.close()
  assert.deepEqual(host.rows.find(row => row.type === 'adapter/end').tool_delta_ids, ['call-fragment'])
  const limited = host.open('limited')
  limited.append('step/start', { turn, step: 3 })
  limited.append('assistant/message', { turn, step: 3, message: { content: [text(promise)] },
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }] })
  await limited.close()
  assert.deepEqual(host.decisions(), ['stream_tool_unassembled', 'model_did_not_stop_normally'])
  assert.equal(host.judgments.length, 0)
  assert.doesNotMatch(JSON.stringify(host.rows), /PRIVATE_STREAM/)
})

test('local JSONL correlates request, result, actual inbox admission, claim and turn outcome without bodies', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-turn-recovery-'))
  try {
    const host = harness({ trace: createTrace({}, directory) })
    const agent = host.open('lead', { user: 'PRIVATE_REQUEST' })
    await agent.close()
    agent.claim(agent.steers[0])
    agent.end('completed')
    const path = join(directory, readdirSync(directory)[0])
    const contents = readFileSync(path, 'utf8')
    assert.doesNotMatch(contents, /PRIVATE_|接下来我会核实/)
    const rows = contents.trim().split('\n').map(line => JSON.parse(line))
    const row = type => rows.find(event => event.type === type)
    assert.equal(row('tool/result').call_id, row('tool/call').call_id)
    assert.equal(row('recovery/decision').message_id, row('inbox/queued').message_id)
    assert.equal(row('inbox/queued').message_id, row('inbox/claimed').message_id)
    assert.equal(row('inbox/queued').target, 'next-step')
    assert.equal(row('turn/end').reason, 'completed')
    assert.equal(row('turn/end').turn, 1)
    assert.equal(row('turn/end').session_id, 'lead')
    assert.equal(row('plugin/ready').plugin_version, '0.2.1')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

const pendingReads = {
  task_id: 'active-task', revision: 3, status: 'ready',
  completed: 1, remaining: ['/work/B.txt', '/work/C.txt'],
}

test('a managed task with missing evidence continues without a narrated promise or judge request', async () => {
  const host = harness({ taskService: {
    async inspect({ agent, turn, events }) {
      assert.equal(agent.session.id, 'task-session')
      assert.equal(turn, 1)
      assert.ok(events.some(event => event.type === 'tool/result'))
      return pendingReads
    },
  } })
  const session = host.open('task-session', { reply: '整理完毕，本轮结果如上。' })
  await session.close()
  await session.close()
  assert.equal(host.judgments.length, 0)
  assert.equal(session.steers.length, 1)
  const text = session.steers[0].content[0].text
  assert.match(text, /active-task.*revision 3/)
  assert.match(text, /\/work\/B\.txt.*\/work\/C\.txt/)
  const decision = host.rows.find(row => row.decision === 'steer_requested')
  assert.equal(decision.completed_read_count, 1)
  assert.equal(decision.pending_read_count, 2)
  assert.doesNotMatch(JSON.stringify(host.rows), /\/work\//u)
})

test('managed observation mode, blocked tasks and stale plans do not fall through to the judge', async () => {
  for (const [mode, status, expected] of [
    ['observe', 'ready', 'task_candidate_observed'],
    ['continue', 'waiting', 'task_not_ready'],
    ['continue', 'stale', 'task_not_ready'],
    ['continue', 'covered', 'task_not_ready'],
  ]) {
    const host = harness({ mode, taskService: { inspect: async () => ({ ...pendingReads, status }) } })
    const session = host.open('task-session')
    await session.close()
    assert.deepEqual(host.decisions(), [expected])
    assert.equal(host.judgments.length, 0)
    assert.equal(session.steers.length, 0)
  }
})

// Locks the contract with dsh-workspace-governance v0.4.0, whose
// taskRecoveryService.inspect returns { task_id, revision, status, completed,
// remaining } and whose status enum includes every value below. Only 'ready'
// with a non-empty `remaining` may continue; every other status must park.
test('every governance v0.4.0 inspect status parks except ready with pending reads', async () => {
  const cases = [
    ['stale', 'task_not_ready'],
    ['waiting', 'task_not_ready'],
    ['covered', 'task_not_ready'],
    ['read_unavailable', 'task_not_ready'],
    ['background_running', 'task_not_ready'],
    ['ready', 'steer_requested'],
  ]
  for (const [status, expected] of cases) {
    const host = harness({ taskService: { inspect: async () => ({ ...pendingReads, status }) } })
    const session = host.open('task-session')
    await session.close()
    assert.deepEqual(host.decisions(), [expected], `status ${status}`)
    assert.equal(host.judgments.length, 0, `status ${status} must not reach the judge`)
    assert.equal(session.steers.length, status === 'ready' ? 1 : 0, `status ${status}`)
  }
})

test('a ready task with no pending reads is not continued', async () => {
  const host = harness({
    taskService: { inspect: async () => ({ ...pendingReads, remaining: [] }) },
  })
  const session = host.open('task-session')
  await session.close()
  assert.deepEqual(host.decisions(), ['task_not_ready'])
  assert.equal(session.steers.length, 0)
})

test('a managed task turn is still continued at most once', async () => {
  let inspected = 0
  const host = harness({
    taskService: { inspect: async () => { inspected += 1; return { ...pendingReads } } },
  })
  const session = host.open('task-session')
  await session.close()
  assert.equal(session.steers.length, 1)
  await session.close()
  assert.equal(session.steers.length, 1, 'the second stopping event must not continue again')
  assert.equal(inspected, 1, 'the durable limit must short-circuit before a second inspection')
  assert.deepEqual(host.decisions(), ['steer_requested', 'limit_reached'])
})


test('an optional task provider leaves unmanaged turns on the existing path', async () => {
  const host = harness({ taskService: { inspect: async () => undefined } })
  const session = host.open('ordinary-session')
  await session.close()
  assert.equal(host.judgments.length, 1)
  assert.equal(session.steers.length, 1)
})

test('managed inspections respect cancellation and remain isolated across sessions', async () => {
  const cancel = new AbortController()
  const host = harness({ taskService: {
    async inspect({ agent }) {
      if (agent.session.id === 'first') cancel.abort()
      return { ...pendingReads, task_id: agent.session.id }
    },
  } })
  const first = host.open('first')
  const second = host.open('second')
  await Promise.all([first.close(cancel.signal), second.close()])
  assert.equal(first.steers.length, 0)
  assert.equal(second.steers.length, 1)
  assert.match(second.steers[0].content[0].text, /Workspace task second/)
  assert.equal(host.judgments.length, 0)
})

// --- durable one-continuation-per-turn (survives a plugin reload) ----------
//
// `state.used` is a module-instance Set, so HMR or a profile recompose clears
// it. The limit must therefore also be derivable from the durable session event
// log. Evidence used: agent/inbox/spliced with target 'next-step' whose inserted
// message carries the exact plugin source. No text matching is involved.

test('a prior steer in the same turn blocks before any judge request', async () => {
  let judged = 0
  const host = harness({ judge: async () => { judged += 1; return true } })
  const agent = host.open('blocked')
  await agent.close()
  assert.equal(agent.steers.length, 1)
  assert.equal(judged, 1)
  // second stopping event in the same turn: durable check fires first
  await agent.close()
  assert.equal(agent.steers.length, 1)
  assert.equal(judged, 1, 'the durable limit must not spend a second judge request')
  assert.deepEqual(host.decisions(), ['steer_requested', 'limit_reached'])
})

test('the durable limit survives a reload (fresh plugin state, replayed history)', async () => {
  let judgedFirst = 0
  const first = harness({ judge: async () => { judgedFirst += 1; return true } })
  const original = first.open('reload')
  await original.close()
  assert.equal(original.steers.length, 1)
  assert.equal(judgedFirst, 1)
  const history = original.agent.session.snapshotEvents()

  // A second installRecovery call is what a reload produces: new closures, new
  // WeakMap, empty `state.used`.
  let judgedSecond = 0
  const second = harness({ judge: async () => { judgedSecond += 1; return true } })
  const replayed = second.open('reload')
  replayed.agent.session.snapshotEvents = () => history
  await replayed.close()

  assert.equal(replayed.steers.length, 0, 'a reload must not allow a second continuation')
  assert.equal(judgedSecond, 0, 'the reloaded process must not pay for a judge request')
  const row = second.rows.find(entry => entry.type === 'recovery/decision')
  assert.equal(row.decision, 'limit_reached')
  assert.equal(row.limit_source, 'event-log')
  assert.equal(row.prior_message_id, original.steers[0].id)
})

test('a quoted steer sentence in a user message is not a plugin steer', async () => {
  let judged = 0
  const host = harness({ judge: async () => { judged += 1; return true } })
  // the user echoes the exact steer sentence
  const agent = host.open('quote', {
    user: 'You ended the reply while promising an immediate action. 我只是引用这句话',
  })
  await agent.close()
  assert.equal(judged, 1, 'a quoted sentence must still reach the judge')
  assert.equal(agent.steers.length, 1)
  assert.deepEqual(host.decisions(), ['steer_requested'])
})

test('a steer from a previous turn does not limit the current turn', async () => {
  let judged = 0
  const host = harness({ judge: async () => { judged += 1; return true } })
  const agent = host.open('turns')
  await agent.close()
  assert.equal(agent.steers.length, 1)
  assert.equal(judged, 1)
  // next turn, clean
  agent.append('turn/end', { turn, reason: { kind: 'completed' } })
  const nextTurn = turn + 1
  agent.append('turn/start', { turn: nextTurn })
  agent.append('user/message', { id: 'turns-next', source: { kind: 'user' }, content: [text('继续')] })
  agent.append('step/start', { turn: nextTurn, step: 1 })
  agent.append('assistant/message', { turn: nextTurn, step: 1, message: { content: [text(promise)] }, stream: nativeStop })
  agent.append('step/end', { turn: nextTurn, step: 1 })
  await agent.closeTurn(nextTurn)
  assert.equal(agent.steers.length, 2, 'a new turn may be continued once')})

test('a next-turn targeted splice does not count as a next-step steer', async () => {
  let judged = 0
  const host = harness({ judge: async () => { judged += 1; return true } })
  const agent = host.open('target')
  agent.append('agent/inbox/spliced', {
    target: 'next-turn',
    inserted: [{ id: 'wrong-target', role: 'user', source: { kind: 'plugin:dsh-turn-recovery' }, content: [text(promise)] }],
  })
  await agent.close()
  assert.equal(agent.steers.length, 1, 'next-turn is not a next-step continuation')
  assert.equal(judged, 1)
})

