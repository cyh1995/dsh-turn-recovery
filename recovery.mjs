const SOURCE = { kind: 'plugin:dsh-turn-recovery' }
const STEER = [
  'You ended the reply while promising an immediate action.',
  'If that action is still unperformed, in scope and already authorized, do it now using the appropriate tool.',
  'Respect approval, stop and waiting conditions. If you cannot proceed, state the concrete remaining work or blocker.',
].join(' ')
const PROMISE = /接着|接下来|下一步|我(?:会|将|现在|这就|先|来|再)|\b(?:i(?:['’]ll| will| am going to)|let me|next i)\b/iu

function readEvents(session) {
  return session.snapshotEvents?.() ?? session.events ?? []
}

function contentText(blocks = []) {
  return blocks.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
}

function resultCallId(data) {
  return data.message?.toolCallId ?? data.message?.source?.callId ?? data.callId
}

function streamFacts(stream = []) {
  const finish = stream.findLast(record => record.chunk?.type === 'finish')?.chunk.reason
  return {
    finish: finish?.kind,
    provider_request_id: finish?.failure?.requestId,
    stream_has_tool: stream.some(record => record.type === 'tool-call-chunks' ||
      record.chunk?.type === 'tool-call-delta' ||
      (record.chunk?.type === 'block-end' && record.chunk.block?.type === 'tool-call')),
  }
}

function summarize(events, turn) {
  const start = events.findLastIndex(event => event.type === 'turn/start' && event.data.turn === turn)
  if (start < 0) return undefined
  const window = events.slice(start + 1)
  const assistant = window.findLast(event => event.type === 'assistant/message' && event.data.turn === turn)
  const step = window.findLast(event => event.type === 'step/start' && event.data.turn === turn)?.data.step
  if (!assistant || assistant.data.step !== step || assistant.data.interrupted) return undefined
  const content = assistant.data.message.content ?? []
  if (content.some(block => block.type !== 'reasoning' && block.type !== 'text')) return undefined
  const reply = contentText(content)
  const calls = window.filter(event => event.type === 'tool/call' && event.data.turn === turn)
  if (!reply || (!calls.length && !PROMISE.test(reply))) return undefined
  const toolNames = new Map(calls.map(event => [event.data.callId, event.data.name]))
  const approvals = new Map()
  for (const event of window) {
    if (event.type === 'approval/asked') approvals.set(event.data.id, 'pending')
    if (event.type === 'approval/decided') approvals.set(event.data.id, event.data.outcome)
  }
  // Prefer the active request. An older request can supply context after a short "continue".
  const forwarded = window.filter(event => event.type === 'user/message' && event.data.source?.kind === 'agent-message')
  const requests = (forwarded.length ? forwarded : events.filter(event => event.type === 'user/message' && event.data.source?.kind === 'user'))
    .slice(-2).map(event => contentText(event.data.content).slice(0, 1600))
  if (!requests.some(Boolean)) return undefined
  return {
    turn, step, assistant_seq: assistant.seq, requests,
    ...streamFacts(assistant.data.stream),
    approval_blocked: [...approvals.values()].some(outcome => outcome !== 'allowed-once'),
    hit_output_limit: window.some(event => event.type === 'assistant/message' && event.data.turn === turn &&
      event.data.stream?.some(record => record.chunk?.type === 'finish' && record.chunk.reason?.kind === 'max-tokens')),
    reply: reply.length > 1600 ? reply.slice(0, 800) + '\n…\n' + reply.slice(-800) : reply,
    tools: calls.slice(-12).map(event => event.data.name),
    tools_with_errors: window.filter(event => event.type === 'tool/result' && event.data.turn === turn && event.data.message?.isError)
      .slice(-12).map(event => toolNames.get(resultCallId(event.data)) ?? 'unknown'),
    tool_outcome_unknown: window.some(event => event.type === 'tool/result' && event.data.error?.code === 'TOOL_OUTCOME_UNKNOWN'),
  }
}

async function judgeWithDeadline(judge, input, turnSignal, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any([turnSignal, deadline])
  signal.throwIfAborted()
  let abort
  const aborted = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([judge({ ...input, signal }), aborted])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function traceSession(trace, session, event) {
  const data = event.data ?? {}
  const location = { turn: data.turn, step: data.step, seq: event.seq, event_time: event.time }
  switch (event.type) {
    case 'turn/start':
    case 'step/start':
    case 'step/end':
      trace(event.type, session, location)
      break
    case 'turn/end':
      trace(event.type, session, { ...location, reason: data.reason?.kind, error_code: data.reason?.error?.code })
      break
    case 'assistant/message': {
      const { content = [], source } = data.message
      trace(event.type, session, {
        ...location, provider: source?.provider, model: source?.model,
        interrupted: Boolean(data.interrupted), block_types: content.map(block => block.type),
        tools: content.filter(block => block.type === 'tool-call').map(block => ({ name: block.name, call_id: block.id })),
        ...streamFacts(data.stream),
      })
      break
    }
    case 'assistant/attempt':
      trace(event.type, session, { ...location, ...streamFacts(data.stream) })
      break
    case 'tool/call':
      trace(event.type, session, { ...location, call_id: data.callId, tool: data.name })
      break
    case 'tool/result':
      trace(event.type, session, {
        ...location, call_id: resultCallId(data),
        is_error: Boolean(data.message?.isError), error_code: data.error?.code,
      })
      break
    case 'approval/asked':
      trace(event.type, session, { ...location, approval_id: data.id, call_id: data.callId, tool: data.toolName })
      break
    case 'approval/decided':
      trace(event.type, session, { ...location, approval_id: data.id, outcome: data.outcome })
      break
    case 'agent/inbox/spliced':
      for (const message of data.inserted ?? []) {
        trace('inbox/queued', session, {
          ...location, target: data.target, message_id: message.id, source: message.source?.kind,
          sender_session_id: message.source?.senderSessionId,
        })
      }
      break
  }
}

export function installRecovery(ctx, { mode, judgeTimeoutMs, trace, judge, createUserMessage }) {
  // One Session object per driver. Turn numbers can repeat in other sessions.
  const sessionStates = new WeakMap()
  const stateFor = session => {
    let state = sessionStates.get(session)
    if (!state) {
      state = { used: new Set(), limited: new Set(), attempt: undefined, lastAttempt: undefined }
      sessionStates.set(session, state)
    }
    return state
  }
  trace('plugin/ready', undefined, { mode, max_continuations: 1 })

  ctx.on('session/event', (session, event) => {
    traceSession(trace, session, event)
    if (event.type === 'turn/end') {
      const state = sessionStates.get(session)
      state?.used.delete(event.data.turn)
      state?.limited.delete(event.data.turn)
      if (state?.lastAttempt?.turn === event.data.turn) state.lastAttempt = undefined
    }
  })

  ctx.on('agent/disposed', ({ agent }) => { sessionStates.delete(agent.session) })

  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    trace('inbox/claimed', agent.session, { turn, message_id: message.id, source: message.source?.kind })
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    trace('inbox/discarded', agent.session, { message_id: message.id, source: message.source?.kind })
  })

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const session = agent.session
    const state = stateFor(session)
    if (frame.type === 'start') {
      state.attempt = { attempt_id: frame.attemptId, turn: frame.turn, step: frame.step, tools: new Map(), completeTools: new Map() }
      trace('adapter/start', session, { attempt_id: frame.attemptId, turn: frame.turn, step: frame.step })
      return
    }
    const attempt = state.attempt
    if (!attempt || attempt.attempt_id !== frame.attemptId) return
    if (frame.type === 'chunk') {
      const chunk = frame.chunk
      if (chunk.type === 'tool-call-delta') attempt.tools.set(chunk.index, chunk.id)
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') attempt.completeTools.set(chunk.index, chunk.block.id)
      if (chunk.type === 'finish') {
        attempt.finish = chunk.reason?.kind
        attempt.provider_request_id = chunk.reason?.failure?.requestId
        if (attempt.finish === 'max-tokens') state.limited.add(attempt.turn)
      }
      return
    }
    trace('adapter/end', session, {
      attempt_id: attempt.attempt_id, turn: attempt.turn, step: attempt.step,
      finish: attempt.finish, provider_request_id: attempt.provider_request_id,
      tool_delta_ids: [...attempt.tools.values()], complete_tool_ids: [...attempt.completeTools.values()],
      chunk_count: frame.index, outcome: frame.outcome?.kind, seq: frame.outcome?.seq,
    })
    state.lastAttempt = attempt
    state.attempt = undefined
  })

  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const session = agent.session
    const state = stateFor(session)
    const position = { turn }
    const decision = (value, fields = {}) => trace('recovery/decision', session, { ...position, decision: value, ...fields })
    if (signal.aborted) return decision('cancelled')
    if (state.used.has(turn)) return decision('limit_reached')
    if (state.limited.has(turn)) return decision('model_did_not_stop_normally')
    if (agent.inbox?.nextStep?.length || agent.inbox?.nextTurn?.length) return decision('inbox_pending')
    const summary = summarize(readEvents(session), turn)
    if (!summary) return decision('not_candidate')
    const evidence = { step: summary.step, assistant_seq: summary.assistant_seq }
    if (summary.approval_blocked) return decision('approval_blocked', evidence)
    if (summary.tool_outcome_unknown) return decision('tool_outcome_unknown', evidence)
    if (summary.hit_output_limit || (summary.finish && summary.finish !== 'stop')) {
      return decision('model_did_not_stop_normally', evidence)
    }
    if (summary.stream_has_tool) return decision('stream_tool_unassembled', evidence)
    const attempt = state.lastAttempt
    if (attempt?.turn === turn && attempt.step === summary.step) {
      if (attempt.finish && attempt.finish !== 'stop') return decision('model_did_not_stop_normally', evidence)
      if (attempt.tools.size || attempt.completeTools.size) return decision('stream_tool_unassembled', evidence)
    }
    if (mode === 'observe') return decision('candidate_observed', evidence)
    const started = Date.now()
    let verdict
    try {
      const route = session.requestHeader?.()?.config
      if (!route?.provider || !route?.model) return decision('no_judge_route', evidence)
      const { requests, reply, tools, tools_with_errors } = summary
      verdict = await judgeWithDeadline(judge, { route, summary: { requests, reply, tools, tools_with_errors } }, signal, judgeTimeoutMs)
    } catch (error) {
      const value = signal.aborted ? 'cancelled' : error?.name === 'TimeoutError' ? 'judge_timeout' : 'judge_failed'
      return decision(value, { ...evidence, judge_ms: Date.now() - started })
    }
    const judged = { ...evidence, judge_ms: Date.now() - started }
    if (signal.aborted) return decision('cancelled', judged)
    if (state.used.has(turn)) return decision('limit_reached', judged)
    if (agent.inbox?.nextStep?.length || agent.inbox?.nextTurn?.length) return decision('inbox_pending', judged)
    if (verdict !== true) return decision('judge_false', judged)
    state.used.add(turn)
    let message
    try {
      message = createUserMessage({ source: SOURCE, content: [{ type: 'text', text: STEER }] })
      decision('steer_requested', { ...judged, message_id: message.id })
      agent.steer(message)
    } catch {
      decision('steer_failed', { ...judged, message_id: message?.id })
    }
  })
}
