import { createHash } from 'node:crypto'
import { reportedExitCode } from './verification.js'

// Observed execution facts only. The coordinator decides whether the work is correct.
export const SUPERVISION_LIMIT = 2
export const REPEATED_ERROR_LIMIT = 3
export const VERIFY_STALL_NOTICE = 2
export const VERIFY_STALL_BLOCK = 3
export const EXECUTION_BUDGET = Object.freeze({ requests: null, requestNotice: 80, outputTokens: null, contextTokens: null, maxOutputTokens: null })
const OBSERVATION_WINDOW = 8
const REPEATED_OBSERVATION_NOTICE = 3
const VERIFY_INDEX_LIMIT = 64
const MUTATION_TOOLS = new Set(['write', 'edit', 'apply_patch', 'multi_edit', 'notebook_edit', 'str_replace_editor'])
const NON_VERIFY_TOOLS = new Set(['read', 'grep', 'glob', ...MUTATION_TOOLS])
const VOLATILE_VERIFY_KEYS = new Set([
  'jobId', 'job_id', 'timestamp', 'time', 'now', 'at', 'receiptPath', 'receipt_path', 'receipt',
  'reportPath', 'report_path', 'startedAt', 'started_at', 'finishedAt', 'finished_at',
  'updatedAt', 'updated_at', 'createdAt', 'created_at', 'durationMs', 'duration_ms',
  'elapsedMs', 'elapsed_ms', 'callId', 'call_id', 'runId', 'run_id', 'traceId', 'trace_id',
  'logPath', 'log_path', 'outputPath', 'output_path', 'logs',
])
const POLLING_STATUSES = new Set(['running', 'queued', 'pending', 'starting', 'stopping', 'in_progress', 'in-progress'])
export const SUPERVISION_POLICY = Object.freeze({ correctionLimit: SUPERVISION_LIMIT, repeatedErrorLimit: REPEATED_ERROR_LIMIT, version: 4, timeMode: 'notice', progressMode: 'evidence', ...EXECUTION_BUDGET })

export function startSupervision(task, now, timeoutMs) {
  const previous = task.supervision
  task.supervision = { used: 0, attempt: task.attempts, limit: SUPERVISION_LIMIT, pending: null,
    lastCorrection: previous?.lastCorrection ?? null, startedAt: now, deadlineAt: null, remindAt: now + timeoutMs, lastActivityAt: now,
    idleMs: 10 * 60_000,
    lastProgressAt: now, failure: null, checkpoint: null, recentObservations: [], verifyProgress: null, verifyIndex: {}, activity: { kind: 'waiting_model', at: now },
    limits: { ...EXECUTION_BUDGET }, notices: {},
    metrics: { requests: 0, inputTokens: 0, outputTokens: 0, contextTokens: 0 }, evidence: [], evidenceIndex: {} }
  return task.supervision
}

function once(state, code, reason, now) {
  if (state.notices[code]) return null
  state.notices[code] = now
  return { code, reason, evidence: [] }
}

function stableArguments(value) {
  if (Array.isArray(value)) return value.map(stableArguments)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableArguments(value[key])]))
}

function resultText(result) {
  return (result?.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n')
}

function stripVolatileVerify(value) {
  if (Array.isArray(value)) return value.map(stripVolatileVerify)
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const key of Object.keys(value).sort()) {
    if (VOLATILE_VERIFY_KEYS.has(key)) continue
    out[key] = stripVolatileVerify(value[key])
  }
  return out
}

function isVerifyToolName(name) {
  return /^(?:devflow_verify|.*[_-]verify|verify[_-].*)$/i.test(String(name ?? ''))
}

function hasVerifyShape(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  if (payload.build || payload.test || payload.hygiene || payload.acceptance) return true
  return payload.prd !== undefined && (payload.inputSha256 !== undefined || payload.input_sha256 !== undefined ||
    payload.pendingIds !== undefined || payload.failedItems !== undefined || payload.passed !== undefined || payload.ok !== undefined)
}

function parseVerifyPayload(exec, result, text) {
  const name = String(exec?.name ?? '')
  if (!name || NON_VERIFY_TOOLS.has(name) || name.startsWith('delegation_')) return null
  let payload = result?.value && typeof result.value === 'object' && !Array.isArray(result.value) ? result.value : null
  if (!payload) {
    const trimmed = String(text ?? '').trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed
      } catch { /* non-JSON output */ }
    }
  }
  const verifyName = isVerifyToolName(name)
  if (!verifyName && !hasVerifyShape(payload)) return null
  return { payload, text: String(text ?? ''), verifyName }
}

function stageState(stage) {
  if (stage == null) return null
  if (typeof stage !== 'object' || Array.isArray(stage)) return stage
  const out = {}
  for (const key of ['status', 'passed', 'ok', 'exitCode', 'code', 'verdict']) {
    if (stage[key] !== undefined) out[key] = stage[key]
  }
  for (const key of ['pendingIds', 'pending', 'failedIds', 'failed', 'missing']) {
    if (Array.isArray(stage[key])) out[key] = [...new Set(stage[key].map(item => String(item)))].sort()
  }
  for (const key of ['issues', 'errors']) {
    if (Array.isArray(stage[key])) {
      out[key] = stage[key].map(item => typeof item === 'string' ? item
        : String(item?.id ?? item?.code ?? item?.message ?? JSON.stringify(stripVolatileVerify(item)))).sort()
    }
  }
  return Object.keys(out).length ? out : stripVolatileVerify(stage)
}

function collectStringList(...lists) {
  const items = []
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (item == null) continue
      items.push(typeof item === 'string' ? item : String(item?.id ?? item?.code ?? item?.message ?? JSON.stringify(stripVolatileVerify(item))))
    }
  }
  return [...new Set(items.filter(Boolean))].sort()
}

function hasNonEmptyJobArg(args) {
  if (!args || typeof args !== 'object') return ''
  for (const key of ['jobId', 'job_id']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim()
  }
  return ''
}

function normalizeVerifyText(text) {
  return String(text ?? '')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<ts>')
    .replace(/\b(?:jobId|job_id|receiptPath|startedAt|finishedAt)\s*[:=]\s*\S+/gi, '')
    .trim()
}

export function extractVerifyProgress(exec, result) {
  const text = resultText(result)
  const parsed = parseVerifyPayload(exec, result, text)
  if (!parsed) return null
  const { payload } = parsed
  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
  const argJobId = hasNonEmptyJobArg(args)
  const resultJobId = typeof (payload?.jobId ?? payload?.job_id) === 'string' ? String(payload.jobId ?? payload.job_id).trim() : ''
  const jobId = argJobId || resultJobId || null
  const statusText = String(payload?.status ?? payload?.state ?? payload?.jobStatus ?? '').trim().toLowerCase()
  const kindText = String(payload?.kind ?? '').trim().toLowerCase()
  const hasTerminalResult = Boolean(
    payload && (payload.build || payload.test || payload.hygiene || payload.acceptance || payload.requirementEvidence)
    && !POLLING_STATUSES.has(statusText),
  )
  if (POLLING_STATUSES.has(statusText) || kindText === 'background' || kindText === 'promoted' || (argJobId && !hasTerminalResult)) {
    return { kind: 'polling', jobId }
  }

  const checkOnly = Boolean(args.checkOnly ?? args.check_only ?? payload?.checkOnly ?? payload?.check_only)
  const prdRaw = payload?.prd ?? payload?.prdPath ?? payload?.prdId ?? payload?.scope?.prd ?? args.prd ?? args.prdPath ?? null
  const prd = prdRaw && typeof prdRaw === 'object' ? stripVolatileVerify(prdRaw) : prdRaw
  const version = payload?.inputSha256 ?? payload?.input_sha256 ?? payload?.requirementEvidence?.inputSha256 ??
    payload?.inputHash ?? payload?.sha256 ?? payload?.digest ?? payload?.version ?? payload?.prdSha256 ?? payload?.inputs?.sha256 ?? null
  const build = stageState(payload?.build)
  const test = stageState(payload?.test)
  const hygiene = stageState(payload?.hygiene)
  const acceptance = stageState(payload?.acceptance)
  const pendingIds = collectStringList(
    payload?.acceptance?.pendingIds, payload?.acceptance?.pending, payload?.pendingIds, payload?.pending,
  )
  const failedItems = collectStringList(
    payload?.failedItems, payload?.failed_items, payload?.failures, payload?.failed, payload?.blockers,
    payload?.acceptance?.failedIds, payload?.acceptance?.failed,
  )
  const overallStatus = payload?.status ?? payload?.verdict ?? (
    typeof payload?.ok === 'boolean' ? (payload.ok ? 'passed' : 'failed')
      : typeof payload?.passed === 'boolean' ? (payload.passed ? 'passed' : 'failed') : null
  )
  const exitCode = reportedExitCode(result ?? {}, text)
  const isError = Boolean(result?.isError || exitCode !== 0)
  const hasCoreSignals = Boolean(
    prd !== null || version !== null || build !== null || test !== null || hygiene !== null ||
    acceptance !== null || pendingIds.length || failedItems.length || overallStatus !== null,
  )
  const extra = hasCoreSignals ? null : (
    payload ? stripVolatileVerify(payload) : { text: normalizeVerifyText(text), args: stripVolatileVerify(args) }
  )
  const stable = {
    tool: String(exec.name),
    checkOnly,
    prd,
    version,
    overallStatus,
    isError,
    build,
    test,
    hygiene,
    acceptance,
    pendingIds,
    failedItems,
    ...(extra ? { extra } : {}),
  }

  const blockers = []
  for (const [label, stage] of [['build', build], ['test', test], ['hygiene', hygiene]]) {
    if (!stage || typeof stage !== 'object') continue
    const st = String(stage.status ?? (stage.passed === false || stage.ok === false ? 'failed' : '')).toLowerCase()
    if (st && !['passed', 'pass', 'ok', 'skipped', 'none'].includes(st)) {
      const detail = collectStringList(stage.failedIds, stage.failed, stage.issues, stage.errors).join(', ')
      blockers.push(`${label}=${st}${detail ? ` (${detail})` : ''}`)
    }
  }
  if (pendingIds.length) blockers.push(`acceptance 待验项: ${pendingIds.join(', ')}`)
  if (failedItems.length) blockers.push(`未过项: ${failedItems.join(', ')}`)
  if (!blockers.length && isError) {
    const line = String(payload?.error ?? payload?.reason ?? text.trim().split('\n')[0] ?? '核验返回失败').slice(0, 200)
    blockers.push(line)
  }
  if (!blockers.length) blockers.push('核验结果持续未变化（无新增代码修改或实测进展）')

  const fingerprint = createHash('sha256').update(JSON.stringify(stable)).digest('hex')
  return { kind: 'verify', fingerprint, checkOnly, tool: String(exec.name), prd, version, jobId, blockers }
}

function recordVerifyIndex(state, callId, entry) {
  if (typeof callId !== 'string' || !callId) return
  state.verifyIndex ??= {}
  Object.defineProperty(state.verifyIndex, callId, { value: entry, enumerable: true, configurable: true, writable: true })
  const keys = Object.keys(state.verifyIndex)
  if (keys.length > VERIFY_INDEX_LIMIT) {
    for (const oldKey of keys.slice(0, keys.length - VERIFY_INDEX_LIMIT)) delete state.verifyIndex[oldKey]
  }
}

export function observeVerifyProgress(state, exec, result, now = Date.now()) {
  if (!state || !exec?.name) return null
  const callId = typeof exec.callId === 'string' && exec.callId ? exec.callId : null
  if (callId && state.verifyIndex && Object.hasOwn(state.verifyIndex, callId)) {
    return state.verifyIndex[callId]
  }
  const text = resultText(result)
  const failed = Boolean(result?.isError || reportedExitCode(result ?? {}, text) !== 0)
  if (MUTATION_TOOLS.has(exec.name)) {
    if (!failed) {
      state.verifyProgress = null
      const outcome = { kind: 'mutation_reset', alert: null }
      recordVerifyIndex(state, callId, outcome)
      return outcome
    }
    return null
  }
  const progress = extractVerifyProgress(exec, result)
  if (!progress) return null
  if (progress.kind === 'polling') {
    const outcome = { kind: 'polling', jobId: progress.jobId, alert: null }
    recordVerifyIndex(state, callId, outcome)
    return outcome
  }
  const previous = state.verifyProgress
  if (progress.jobId && previous?.fingerprint === progress.fingerprint && previous.seenJobIds?.includes(progress.jobId)) {
    const outcome = { kind: 'polling', jobId: progress.jobId, alert: null }
    recordVerifyIndex(state, callId, outcome)
    return outcome
  }
  const sameFingerprint = previous?.fingerprint === progress.fingerprint
  const count = sameFingerprint ? previous.count + 1 : 1
  const seenJobIds = [
    ...(sameFingerprint && Array.isArray(previous?.seenJobIds) ? previous.seenJobIds : []),
    ...(progress.jobId ? [progress.jobId] : []),
  ].slice(-16)
  const blocked = count >= VERIFY_STALL_BLOCK
  state.verifyProgress = {
    fingerprint: progress.fingerprint,
    count,
    tool: progress.tool,
    checkOnly: progress.checkOnly,
    blockers: progress.blockers,
    seenJobIds,
    blocked,
    updatedAt: now,
  }
  const blockerText = progress.blockers.join('；')
  let alert = null
  if (count === VERIFY_STALL_NOTICE) {
    alert = {
      code: 'VERIFY_STALLED_NOTICE',
      advisory: true,
      level: 'notice',
      count,
      fingerprint: progress.fingerprint,
      blockers: progress.blockers,
      evidence: callId ? [callId] : [],
      reason: `[DSH Agentrix] ${progress.tool} 连续第 ${count} 次得到相同的核验进展（未检测到源码修改或进展变化；阻塞/待验项：${blockerText}）。建议先补代码实现、执行真实实测，或仅补验证记录时改用免构建复核（如 checkOnly: true），不要重复触发构建核验。`,
    }
  } else if (count >= VERIFY_STALL_BLOCK) {
    alert = {
      code: 'VERIFY_STALLED',
      advisory: false,
      level: 'block',
      count,
      fingerprint: progress.fingerprint,
      blockers: progress.blockers,
      evidence: callId ? [callId] : [],
      reason: `[DSH Agentrix] ${progress.tool} 连续第 ${count} 次得到相同的核验进展，已触发停滞熔断：请停止继续自动重复同类核验。当前停滞阻塞项：${blockerText}。请换思路解决当前阻塞（先补代码实现或实测，或改用 checkOnly: true 复核），若无法自行解决请向用户报告阻塞。`,
    }
  }
  const outcome = { kind: 'verify', count, progress, alert }
  recordVerifyIndex(state, callId, outcome)
  return outcome
}

export function verifyBlockReason(state, exec) {
  const progress = state?.verifyProgress
  if (!progress?.blocked || !exec?.name) return undefined
  if (exec.name !== progress.tool) return undefined
  const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
  if (hasNonEmptyJobArg(args)) return undefined
  const checkOnly = Boolean(args.checkOnly ?? args.check_only)
  if (checkOnly !== Boolean(progress.checkOnly)) return undefined
  const blockerText = (progress.blockers ?? []).join('；') || '核验进展未变化'
  return `[DSH Agentrix] ${exec.name} 已因连续 ${progress.count} 次无进展核验触发停滞熔断，已阻止继续自动重复同类核验。当前停滞阻塞项：${blockerText}。请先修改代码实现或执行真实实测，或改用免构建复核（checkOnly: true）；若受阻无法推进，请向用户报告阻塞。`
}

export function observeUsage(task, event, now) {
  const state = task.supervision, usage = event.data?.usage
  if (!state || !usage || event.seq !== undefined && event.seq === state.lastUsageSeq) return null
  if (event.seq !== undefined) state.lastUsageSeq = event.seq
  const tokens = value => Number.isFinite(value) && value > 0 ? value : 0
  const input = tokens(usage.inputTokens) + tokens(usage.cacheReadTokens) + tokens(usage.cacheWriteTokens)
  state.metrics.inputTokens += input
  state.metrics.outputTokens += tokens(usage.outputTokens)
  state.metrics.contextTokens = input
  state.lastActivityAt = now
  state.activity = { kind: 'waiting_tool', at: now }
  return null
}

export function observeRequest(task, now) {
  const state = task.supervision
  if (!state) return null
  state.metrics.requests++
  state.lastActivityAt = now
  state.activity = { kind: 'waiting_model_response', at: now }
  return state.metrics.requests >= state.limits.requestNotice
    ? once(state, 'REQUEST_VOLUME', '模型调用已达到 80 次；仅提醒，原代理继续执行。', now) : null
}


export function observeTool(task, exec, result, now) {
  const state = task.supervision
  if (!state || exec.name.startsWith('delegation_')) return null
  const index = state.evidenceIndex ??= Object.fromEntries((state.evidence ?? []).map(item => [item.callId, { failed: item.failed }]))
  if (typeof exec.callId === 'string' && Object.hasOwn(index, exec.callId)) return null
  const text = (result.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
  const exitCode = reportedExitCode(result, text)
  const failed = Boolean(result.isError || exitCode !== 0)
  state.lastActivityAt = now
  state.activity = { kind: 'waiting_model', at: now, tool: exec.name }
  const evidence = { callId: exec.callId, tool: exec.name, at: now, failed }
  if (typeof exec.callId === 'string') {
    Object.defineProperty(index, exec.callId, { value: { failed }, enumerable: true, configurable: true, writable: true })
    state.evidence = [...state.evidence, evidence].slice(-16)
  }
  const verifyOutcome = observeVerifyProgress(state, exec, result, now)
  if (verifyOutcome?.kind === 'polling') return null
  if (verifyOutcome?.kind === 'verify') {
    if (verifyOutcome.count === 1) {
      state.failure = null
      state.lastProgressAt = now
      state.lastProgress = { ...evidence, kind: 'verify_progress', summary: '核验进展已更新' }
      return null
    }
    if (verifyOutcome.alert) return verifyOutcome.alert
  }
  if (!failed) {
    state.failure = null
    const mutation = MUTATION_TOOLS.has(exec.name)
    const signature = exec.arguments == null ? null : createHash('sha256').update(JSON.stringify([exec.name, stableArguments(exec.arguments),
      text || result.value || null])).digest('hex')
    if (mutation) state.recentObservations = []
    const previous = state.recentObservations ?? []
    const matches = signature ? previous.filter(item => item.signature === signature) : []
    if (signature) state.recentObservations = [...previous, { signature, callId: exec.callId }].slice(-OBSERVATION_WINDOW)
    if (mutation || signature && !matches.length) {
      state.lastProgressAt = now
      state.lastProgress = { ...evidence, kind: mutation ? 'file_change' : 'new_observation',
        summary: mutation ? '文件修改工具已返回，尚待验证' : '工具返回新信息，是否推进需求由主控核对' }
    }
    if (matches.length + 1 >= REPEATED_OBSERVATION_NOTICE) {
      const alert = once(state, 'REPEATED_OBSERVATION', `${exec.name} 在最近 ${OBSERVATION_WINDOW} 次活动中至少 ${REPEATED_OBSERVATION_NOTICE} 次执行相同参数并返回相同结果；请核对是否仍有必要，已有进展可继续。`, now)
      if (alert) return { ...alert, advisory: true, evidence: [...matches.map(item => item.callId), exec.callId].filter(Boolean) }
    }
    return null
  }
  const reason = (text.trim().split('\n')[0] || `工具返回错误${exitCode ? '，退出码 ' + exitCode : ''}`).slice(0, 600)
  const key = exec.name + '\n' + reason
  const count = state.failure?.key === key ? state.failure.count + 1 : 1
  state.failure = { key, count, tool: exec.name, reason, at: now, callId: exec.callId }
  return count >= REPEATED_ERROR_LIMIT
    ? { code: 'REPEATED_TOOL_ERROR', reason: `${exec.name} 同类错误已出现 ${count} 次：${reason}`, evidence: exec.callId ? [exec.callId] : [] } : null
}
