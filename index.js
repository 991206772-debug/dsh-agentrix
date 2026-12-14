/** Host policy, native task orchestration, and the panel's HTTP API. */
import { mkdir, readFile, stat } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { createOrchestrator, OPTION_RANGES, orchestrationOptions, REVIEWER_MODEL_POLICY, COORDINATION_POLICY_VERSION, validateModelRoute } from './orchestrator.js'
import { atomicReplace, createRuntimeStore } from './runtime-store.js'
import { observeVerifyProgress, verifyBlockReason } from './supervision.js'
import { reportedExitCode } from './verification.js'

export const inject = ['tools']

const ROUTE_PREFIX = '/dsh-delegation-first'
/**
 * Base of the plugin routes.
 *
 * The config path is composed from this base rather than spelled out twice, so
 * a route rename touches one constant. The two handlers below still name their
 * full path in prose, which is the only place it is written out.
 */
const API_BASE = `${ROUTE_PREFIX}/api`

/** What the panel owns. Everything else in the config stays derived. */
const CONFIG_VERSION = 3
const CONFIG_MODES = ['auto', 'strict', 'off', 'fixed']
const DEFAULT_THRESHOLD = 2
const MIN_THRESHOLD = 0
const MAX_THRESHOLD = 20
/** A config body is three short fields; anything larger is not ours. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * The short discipline, injected into a **coordinator's** prompt every turn.
 *
 * Short on purpose: it is re-sent on every step, so each line must earn its
 * tokens by changing a decision. The long-form manual lives in the
 * `delegation-first` skill and is loaded only when the task calls for it.
 */
const DISCIPLINE = [
  "委派后主控规划验收、worker执行。complexity看难点；显式填reviewPolicy/reviewReason(常规coordinator)。审查用主控，delegation_models查。",
  "delegation_verify后delegation_review按criterionId/ref验收。标准限用户要求及必要验证；重要问题返工，minor记录，复查不扩围。",
  "delegation_decide的relation:new/continue/update/question。补充先答复，变更steer原代理，答复acknowledge。修改失败须修复并核对原产物。",
  "有进展不停不换代理；按nextAction等通知。交report，长调查/阻塞记checkpoint。",
  "stop须理由；验收默认continue由主控继续，传inlineFiles/deliver才结束。对用户讲结论、风险与建议，勿念术语。",
].join('\n')

function discipline(config) {
  return ['## Agentrix', ...(config.mode === 'strict' ? [
    '严格模式：工具任务一律委派，主控仅沟通、管理和验收；读文件/搜索/网页/命令由worker执行。',
    '纯文字直接答复；用delegation_plan({start:true,...})派发。管理检查用delegation_inspect，验收用delegation_verify，记录用delegation_note。',
  ] : [
    'auto小活/开荒/强耦合/共享上下文默认direct；按岗拆/不重叠≠派；隔噪/真并行/独审/样板定独立执行量，委派收益≫冷启动准备汇报验收开销才delegate',
    '先读；auto未托管可直接做，delegation_decide记真实理由；委派用delegation_plan({start:true,...})。要求分必需/建议，合批。',
  ]), DISCIPLINE].join('\n')
}

/** Automatic routing is advisory; explicit modes retain their operation gates. */
function policyFor(config) {
  if (config.mode === 'strict') return { requireFirst: true, budget: 0 }
  if (config.mode === 'fixed') return { requireFirst: false, budget: config.threshold }
  return { requireFirst: false, budget: null }
}

/** Hands-on work: things a coordinator should have handed to someone else. */
const GATED_TOOLS = [
  'write',
  'edit',
  'apply_patch',
  'multi_edit',
  'notebook_edit',
  'str_replace_editor',
  'pwsh',
  'bash',
]

/** A call of one of these means work left this context. */
const DELEGATION_TOOLS = ['spawn_teammate', 'subagent', 'subagent_fork']
const MANAGED_ENTRY_POINTS = ['delegation_decide', 'delegation_plan', 'delegation_run', 'delegation_status', 'delegation_verify', 'delegation_review']
const CHANGE_TOOLS = ['write', 'edit', 'apply_patch', 'multi_edit', 'notebook_edit']

/**
 * Tunables.
 *
 * `DSH_DELEGATION_FIRST`:
 *   unset / `auto` → judge the turn and follow the judgement (the default)
 *   `off`          → the gate is inert
 *   `strict`       → delegate all tool work; coordinate and verify only
 *   `<n>`          → a fixed per-turn budget of n, no delegation required first
 *
 * A JSON `Config` would be the harness-idiomatic home for these, but the profile
 * does not resolve `@deepseek-ai/schemastery`, and a plugin that fails to import
 * is worse than one configured by environment.
 */
function readConfig() {
  const config = {
    enabled: true,
    mode: 'auto',
    threshold: 2,
    requireDelegateFirst: false,
    gatedTools: GATED_TOOLS,
    delegationTools: DELEGATION_TOOLS,
    ...orchestrationOptions(),
  }
  const raw = String(process.env.DSH_DELEGATION_FIRST ?? '').trim().toLowerCase()
  if (!raw) return config
  if (raw === 'auto') return config
  if (raw === 'off' || raw === 'false') {
    return { ...config, enabled: false, mode: 'off' }
  }
  if (raw === 'strict') return { ...config, mode: 'strict', threshold: 0, requireDelegateFirst: true }
  const budget = normalizeThreshold(raw)
  if (budget !== undefined) {
    return { ...config, mode: 'fixed', threshold: budget, requireDelegateFirst: false }
  }
  return config
}

// ---------------------------------------------------------------------------
// Persisted configuration
//
// `DSH_DELEGATION_FIRST` is the operator's channel — a launcher, a service
// definition, CI — and the JSON file is the person's channel, i.e. the panel.
// An environment value overrides mode and budget. Model routes and execution limits use the profile file.
// ---------------------------------------------------------------------------

/** The Harness home that owns profiles and their plugin data. */
function dshHome() {
  if (process.env.DSH_HOME) return process.env.DSH_HOME
  if (process.env.DSH_PROFILE_DIR) return path.resolve(process.env.DSH_PROFILE_DIR, '..', '..')
  return path.join(os.homedir(), '.dsh')
}

/** One config file per profile, so two profiles never fight over one setting. */
function configFile() {
  const profile = String(process.env.DSH_PROFILE || 'default').replace(/[^\w.-]+/g, '_')
  return path.join(dshHome(), 'delegation-first', `${profile}.json`)
}

/**
 * Whether the environment pinned the configuration.
 *
 * Any non-empty value counts, including one `readConfig()` cannot parse: the
 * value's meaning is `readConfig()`'s problem, while "an operator set it" is
 * already enough to lock mode and budget in the panel.
 */
function envPinned() {
  return String(process.env.DSH_DELEGATION_FIRST ?? '').trim().length > 0
}

/** A budget is a whole number of direct calls per turn, 0..20. */
function normalizeThreshold(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  if (typeof value === 'string' && !value.trim()) return undefined
  const number = Number(value)
  if (!Number.isInteger(number)) return undefined
  if (number < MIN_THRESHOLD || number > MAX_THRESHOLD) return undefined
  return number
}

/** Whatever the file happens to hold, reduced to what this plugin understands. */
function sanitizeStored(input) {
  const stored = { mode: 'auto', threshold: DEFAULT_THRESHOLD, ...orchestrationOptions(input) }
  if (!input || typeof input !== 'object') return stored
  if (CONFIG_MODES.includes(input.mode)) stored.mode = input.mode
  const threshold = normalizeThreshold(input.threshold)
  if (threshold !== undefined) stored.threshold = threshold
  return stored
}

/**
 * The persisted setting, or the defaults when it cannot be read.
 *
 * Never throws: a missing, empty or corrupt file must leave the gate working,
 * so every failure path lands on the same values `readConfig()` defaults to.
 */
async function loadStored(file) {
  try {
    return sanitizeStored(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('[dsh-delegation-first] 配置文件读取失败，回退默认值：%s（%s）', file, error?.message ?? error)
    }
    return sanitizeStored(undefined)
  }
}

/**
 * Write the setting atomically: a temporary file plus a rename.
 *
 * A reader — a second Harness starting at the same moment, or this one right
 * after the save — sees either the old complete file or the new complete file,
 * never a half-written one. A failed write leaves the old setting in place.
 */
async function persistStored(file, stored) {
  await mkdir(path.dirname(file), { recursive: true })
  const body = { version: CONFIG_VERSION, ...stored, writeId: randomUUID() }
  await atomicReplace(file, `${JSON.stringify(body, null, 2)}\n`)
}

/**
 * The persisted setting laid over the base configuration.
 *
 * The base is what the environment produced (`readConfig()`); the file only
 * replaces the two fields the panel owns. `enabled` and `requireDelegateFirst`
 * are derived here so the gate keeps reading one config shape.
 */
function applyStored(base, stored) {
  const mode = CONFIG_MODES.includes(stored.mode) ? stored.mode : 'auto'
  const threshold = normalizeThreshold(stored.threshold)
  return {
    ...base,
    mode,
    threshold: threshold === undefined ? base.threshold : threshold,
    enabled: mode !== 'off',
    requireDelegateFirst: mode === 'strict',
    ...orchestrationOptions(stored),
  }
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function sendJson(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(body))
}

function acceptsConfigOrigin(request) {
  const { origin, host, 'sec-fetch-site': site } = request.headers ?? {}
  if (site && site !== 'same-origin' && site !== 'none') return false
  if (origin === undefined) return true
  try {
    const scheme = request.socket?.encrypted ? 'https:' : 'http:'
    if (!host) return false
    const expected = new URL(scheme + '//' + host)
    if (origin === expected.origin) return true
    // A TLS-terminating proxy can forward the browser's authority over HTTP.
    const incoming = new URL(origin)
    return site === 'same-origin' && scheme === 'http:' && incoming.protocol === 'https:' &&
      origin === incoming.origin && incoming.host === new URL('https://' + host).host
  } catch { return false }
}

async function readJsonBody(request, signal) {
  const iterator = request.iterator?.({ destroyOnReturn: false }) ?? request[Symbol.asyncIterator]()
  const timeout = Promise.withResolvers()
  const abort = () => timeout.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    const chunks = []
    let size = 0
    while (true) {
      const { done, value } = await Promise.race([iterator.next(), timeout.promise])
      if (done) break
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
      size += chunk.length
      if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
      chunks.push(chunk)
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
  } finally {
    signal.removeEventListener('abort', abort)
    iterator.return?.()?.catch(() => {})
  }
}

/**
 * The refusal the model reads instead of the tool result.
 *
 * The budget quoted is the one this turn's judgement produced, not the raw
 * config value: after a `medium` turn the model must not read "2 more calls"
 * when it actually has one.
 */
function denialMessage(tool, state, config, kind, policy) {
  const budget = Number.isFinite(policy?.budget) ? policy.budget : config.threshold
  const head =
    kind === 'delegate-first'
      ? `已阻止业务操作 \`${tool}\`：当前工作需要先建立任务卡并委派。`
      : `已阻止业务操作 \`${tool}\`：本轮业务操作已执行 ${state.direct} 次，上限 ${budget} 次。`
  return [
    `[DSH Agentrix] ${head}`,
    '',
    '请调用 delegation_plan，提供验收标准、decisionReason 和 start:true，一次建立并派发任务。',
    '查看进度用 delegation_status，纠偏/停止用 delegation_control。',
    '',
    '派单前把任务卡写全（缺一项对方就会跑偏）：',
    '  目标（一句话可验证）/ 输出格式（具体路径+结构）/ 边界（不许改什么）/',
    '  验收标准（3~5 条，每条都能用命令或读取核对）/ 停止条件',
    '',
    '准备工作仍可继续：read/grep/glob 读取，delegation_inspect 检查目录或 Git 状态，delegation_note 保存计划记录；验收使用 delegation_verify。未知 shell 不会被猜测为只读。',
    budget > 0
      ? `派出一单之后，本轮还可以自己动手 ${budget} 次。`
      : '本轮不留直接修改额度；主控验收命令通过 delegation_verify 执行，不占预算。',
  ].join('\n')
}

/**
 * Decide one gated call.
 *
 * Pure on purpose: the policy is the part worth testing, and it must not depend
 * on when the guard happens to run. The per-turn policy is derived from the
 * explicit user-selected mode and stored on `state`, so this
 * function stays a pure reading of `{ state, config }` — a missing policy falls
 * back to the pre-difficulty behaviour.
 *
 * @returns `{ allow: true }` to let the call through, or
 *          `{ allow: false, kind, message }` to deny it.
 */
function evaluate(name, state, config) {
  if (!config.enabled) return { allow: true }
  if (!state.isCoordinator) return { allow: true }
  if (config.delegationTools.includes(name)) return { allow: true, countsAsDelegation: true }
  if (!config.gatedTools.includes(name)) return { allow: true }
  const policy = state.policy ?? policyFor(config)
  if (policy.requireFirst && state.delegated === 0) {
    return {
      allow: false,
      kind: 'delegate-first',
      message: denialMessage(name, state, config, 'delegate-first', policy),
    }
  }
  if (Number.isFinite(policy.budget) && state.direct >= policy.budget) {
    return {
      allow: false,
      kind: 'threshold',
      message: denialMessage(name, state, config, 'threshold', policy),
    }
  }
  return { allow: true, countsAsDirect: true }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export function apply(ctx) {
  const runtimeLoadedAt = Date.now()
  const file = configFile()
  /** An environment value locks the gate controls in the panel. */
  const pinned = envPinned()
  const environmentValue = String(process.env.DSH_DELEGATION_FIRST ?? '').trim()
  const environmentConfig = readConfig()
  let fileMetadata = { revision: null, updatedAt: null, exists: false }
  let configWrites = Promise.resolve()
  let closed = false

  /**
   * The live configuration.
   *
   * Deliberately not a constant: saving in the panel replaces this binding, and
   * every decision below — the guard, the per-turn policy, the routes — reads
   * it, so a save applies to the next tool call and the next turn without a
   * reload. The initial value comes from the environment (or the defaults); the
   * persisted file is laid over it as soon as that fast read resolves.
   */
  let current = readConfig()
  const configReady = loadStored(file).then((stored) => {
    // The environment pins gate mode/budget; model routes and resource limits remain persisted.
    current = pinned ? { ...current, ...orchestrationOptions(stored) } : applyStored(readConfig(), stored)
    orchestration?.refreshCoordinationTools()
    return current
  })

  const sessions = () => {
    try {
      return ctx.get('sessions')
    } catch {
      return undefined
    }
  }

  const sessionTitleOf = sessionId => {
    try {
      const session = sessions()?.get?.(sessionId)
      const title = ctx.get('sessionTitle')?.get?.(session)?.title
      return typeof title === 'string' && title.trim() ? title.trim() : null
    } catch {
      return null
    }
  }

  /** sessionId → the counters and the judgement a turn is governed by. */
  const states = new Map()
  const stateSubscribers = new Map(), stateEventTimers = new Map()
  const eventStreams = new Map()
  const writeStateEvent = (response, message) => {
    const close = eventStreams.get(response)
    if (!close) return
    try {
      if (!response.writableEnded && !response.destroyed && response.write(message) !== false) return
    } catch { /* The client will reconnect or fall back to polling. */ }
    close(true)
  }
  // Events invalidate a snapshot; only the state route carries authoritative data.
  const notifyState = id => {
    if (!stateSubscribers.has(id) || stateEventTimers.has(id)) return
    stateEventTimers.set(id, setTimeout(() => {
      stateEventTimers.delete(id)
      for (const response of stateSubscribers.get(id) ?? []) writeStateEvent(response, 'data: {}\n\n')
    }, 25))
  }
  let orchestration
  const stateOf = (sessionId, persist = true) => {
    let state = states.get(sessionId)
    if (!state) {
      const restored = orchestration?.requestContext(sessionId)
      state = {
        turn: 0,
        direct: 0,
        delegated: 0,
        denied: 0,
        turnDenied: 0,
        observedSince: Date.now(),
        isCoordinator: true,
        last: null,
        // This turn's judgement. `null` until a turn starts: the prompt section
        // and the status route both treat null as "no judgement yet".
        difficulty: null,
        route: null,
        policy: null,
        source: restored?.source ?? null,
        revision: restored?.revision ?? restored?.source ?? null,
        sessionId,
        delegationPending: new Map(),
        execution: null,
        verifySupervision: {},
        activeCalls: new Map(),
        delegationAvailability: null,
      }
      if (persist) states.set(sessionId, state)
    }
    return state
  }

  orchestration = createOrchestrator({ ctx, file: file.replace(/\.json$/, '.runs.json'),
    getConfig: () => current, getSource: id => states.get(id)?.source ?? null, getRevision: id => states.get(id)?.revision ?? null,
    onChange: notifyState,
    onRequestResolved: (id, context) => {
      const state = stateOf(id), previousId = state.source?.messageId
      state.source = context.source; state.revision = context.revision
      if (state.execution) {
        state.execution.requestId = context.source?.messageId ?? null
        if (previousId !== context.source?.messageId) { state.execution.unresolvedChanges = []; state.execution.repairUsed = 0 }
      }
      if (previousId !== context.source?.messageId) state.verifySupervision = {}
      notifyState(id)
    },
    onDelegated: id => { stateOf(id).delegated++ } })
  const ready = Promise.all([configReady, orchestration.ready])

  /**
   * Whether this call comes from a coordinator or from a worker.
   *
   * A worker is any session created for someone else: `origin: 'subagent'`,
   * a `parentSession`, or a non-zero delegation depth. Teammates carry the same
   * markers, which is what keeps the gate from disarming the very agents it is
   * supposed to be feeding.
   */
  const roleOf = (exec) => {
    const agentId = exec?.agent?.id ? String(exec.agent.id) : ''
    if (!agentId) return undefined
    let session
    try {
      session = sessions()?.get?.(agentId)
    } catch {
      session = undefined
    }
    if (!session) return undefined
    const header = session.header ?? {}
    const depth = Number(header.delegationDepth) || 0
    const worker = header.origin === 'subagent' || Boolean(header.parentSession) || depth > 0
    return { agentId, worker }
  }

  /**
   * Whether this agent can actually delegate.
   *
   * The lookup must be scoped to the calling agent: `spawn_teammate` and the
   * other delegation tools are registered *in the agent's own scope*, so the
   * global view does not see them and a global check would conclude "there is
   * nothing to delegate to" in exactly the deployment that has teammates. That
   * mistake would silently disarm the whole gate, so the scope is the agent
   * object the execution carries — the same key the registry uses.
   */
  const listToolSchemas = (scope) => {
    if (typeof ctx.tools.schemas === 'function') return ctx.tools.schemas(scope)
    if (typeof ctx.tools.getAll === 'function') return ctx.tools.getAll(scope)
    return []
  }

  const canDelegate = (exec) => {
    const native = ctx.get('subagents')
    if (native?.startActivation && (typeof native.getProvider !== 'function' || native.getProvider('spawn'))) return true
    const scope = exec?.agent
    for (const name of current.delegationTools) {
      try {
        if (ctx.tools.get(name, scope)) return true
      } catch {
        /* treat as absent */
      }
    }
    // A scope lookup that finds nothing is not proof of absence: a preset may
    // expose the tool through a name this list does not know. Fall back to the
    // global view, and never disarm the gate on a lookup failure.
    try {
      return listToolSchemas(scope).some((schema) => current.delegationTools.includes(schema.name))
    } catch {
      return true
    }
  }

  const delegationAvailability = (agent, tools) => {
    if (!current.enabled) return { status: 'disabled', missingTools: [] }
    try {
      const names = new Set((tools ?? listToolSchemas(agent)).map(tool => tool.name))
      const missingTools = MANAGED_ENTRY_POINTS.filter(name => !names.has(name) &&
        !(orchestration?.isToolHiddenByPolicy?.(agent?.id, name) && ctx.tools.get(name)))
      if (!ctx.tools.get('delegation_report')) missingTools.push('delegation_report')
      const nativeAvailable = canDelegate({ agent })
      return { status: missingTools.length || !nativeAvailable ? 'unavailable' : 'available', missingTools, nativeAvailable }
    } catch { return { status: 'unknown', missingTools: [] } }
  }
  const ensureExecution = state => state.execution ??= {
    running: true, startedAt: Date.now(), lastActivityAt: Date.now(), toolCalls: 0,
    activity: { kind: 'waiting_model_response' }, lastResult: null, unresolvedChanges: [], repairUsed: 0,
  }
  const patchTargets = args => {
    const patch = typeof args === 'string' ? args : args?.patch ?? args?.input
    if (typeof patch !== 'string') return []
    const targets = []
    for (const line of patch.split(/\r?\n/)) {
      const match = line.match(/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/)
      if (match?.[1]?.trim()) targets.push(match[1].trim().slice(0, 1000))
    }
    return [...new Set(targets)]
  }
  const toolTargets = exec => {
    const args = exec.arguments ?? {}
    if (exec.name === 'apply_patch') return patchTargets(args)
    const direct = args.file_path ?? args.path ?? args.notebook_path
    return typeof direct === 'string' && direct.trim() ? [direct.trim().slice(0, 1000)] : []
  }
  const toolTarget = exec => toolTargets(exec)[0] ?? ''
  const changeKey = (exec, target) => {
    if (!target) return exec.name === 'apply_patch' ? 'apply_patch' : exec.name + ':' + exec.callId
    const cwd = sessions()?.get?.(exec.agent.id)?.header?.cwd ?? process.cwd()
    return path.resolve(cwd, target).replaceAll('\\', '/').toLowerCase()
  }
  const observeCoordinatorCall = (exec, state) => {
    if (!current.enabled || exec.name.startsWith('delegation_')) return
    const execution = ensureExecution(state), now = Date.now(), targets = toolTargets(exec), target = targets[0] ?? ''
    const keys = targets.length ? targets.map(item => changeKey(exec, item)) : [changeKey(exec, '')]
    state.activeCalls.set(exec.callId, { tool: exec.name, target, targets, key: keys[0], keys, turn: state.turn })
    if (state.activeCalls.size > 100) state.activeCalls.delete(state.activeCalls.keys().next().value)
    execution.toolCalls++
    execution.running = true; execution.lastActivityAt = now
    execution.activity = { kind: 'tool', tool: exec.name, target, at: now }
    notifyState(exec.agent.id)
  }

  const missingDecisionCalls = new WeakSet()
  const disposeGuard = ctx.tools.guard((exec) => {
    const coordinationBlock = orchestration.guardCoordination(exec)
    if (coordinationBlock) {
      const state = stateOf(exec.agent.id)
      state.denied++; state.turnDenied++
      state.last = { tool: exec.name, kind: 'coordination', message: coordinationBlock, at: Date.now() }
      return coordinationBlock
    }
    const childBlock = orchestration.guardChild(exec)
    if (childBlock) return childBlock
    const role = roleOf(exec)
    if (!role) return undefined
    const state = stateOf(role.agentId)
    state.isCoordinator = !role.worker
    if (!state.isCoordinator) return undefined
    const name = String(exec?.name ?? '')
    if (orchestration.allowsVerification(exec)) {
      observeCoordinatorCall(exec, state)
      return undefined
    }
    const verifyBlock = current.enabled ? verifyBlockReason(state.verifySupervision, exec) : undefined
    if (verifyBlock) {
      state.denied++; state.turnDenied++
      state.last = { tool: name, kind: 'verify-stalled', message: verifyBlock, at: Date.now() }
      return verifyBlock
    }
    if (current.enabled && current.delegationTools.includes(name)) {
      state.denied++; state.turnDenied++
      const message = '[DSH Agentrix] 请用 delegation_plan({decisionReason,start:true,...}) 一次建卡并派发，应用角色模型、并发限制和验收流程。已有未启动计划才用 delegation_run。读取与准备工具仍可继续使用。'
      state.last = { tool: name, kind: 'managed-dispatch', message, at: Date.now() }
      return message
    }
    const managedBlock = current.enabled && current.gatedTools.includes(name) && orchestration.coordinatorWriteBlock(exec)
    if (managedBlock) {
      state.denied++; state.turnDenied++
      state.last = { tool: name, kind: 'managed-plan', message: managedBlock, at: Date.now() }
      orchestration.recordCoordinationFailure(exec, managedBlock)
      return managedBlock
    }
    const verdict = canDelegate(exec) ? evaluate(name, state, current) : { allow: true }
    if (verdict.countsAsDelegation) {
      state.delegationPending.set(exec.callId, state.turn)
      if (state.delegationPending.size > 100) state.delegationPending.delete(state.delegationPending.keys().next().value)
      return undefined
    }
    if (verdict.allow) {
      if (current.enabled && current.mode !== 'auto' && current.gatedTools.includes(name)) {
        const decision = orchestration.decisionFor(role.agentId)
        if (!orchestration.decisionCurrent(role.agentId) || decision.mode !== 'direct') {
          state.denied++; state.turnDenied++
          const missing = !orchestration.decisionCurrent(role.agentId)
          if (missing) missingDecisionCalls.add(exec)
          const message = missing
            ? `[DSH Agentrix] ${name} 未执行：请先用 delegation_decide 确认当前消息和执行方式；新委派也可用 delegation_plan({relation,decisionReason,start:true,...})。这是执行判断未补齐，不是目录或文件错误。` +
              (orchestration.sourceOf(role.agentId) ? '已有需求时由主控判断消息关系。' : '尚无已确认需求，首次用 relation:"new"。')
            : '[DSH Agentrix] 主控已决定委派。新计划用 delegation_plan({decisionReason,start:true,...})；已有计划按 nextAction 继续。范围改变才更新方式和理由。'
          state.last = { tool: name, kind: 'decision', message, at: Date.now() }
          return message
        }
      }
      observeCoordinatorCall(exec, state)
      if (verdict.countsAsDirect) state.direct += 1
      return undefined
    }
    state.denied += 1
    state.turnDenied += 1
    state.last = { tool: name, kind: verdict.kind, at: Date.now() }
    return verdict.message
  })

  const offDecisionRecovery = ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const denied = missingDecisionCalls.delete(exec) && result.isError
    const role = roleOf(exec)
    const reminder = current.mode === 'auto' && result.isError === false && current.gatedTools.includes(exec.name) && role?.worker === false
    if (decision.kind !== 'accept' || !current.enabled || exec.signal?.aborted) return decision

    if (role?.worker === true) {
      const workerVerify = orchestration.observeWorkerVerify?.(exec, result)
      if (!workerVerify?.alert) return decision
      return {
        ...decision,
        additionalContexts: [...(decision.additionalContexts ?? []), {
          id: randomUUID(),
          role: 'user',
          source: { kind: workerVerify.alert.code === 'VERIFY_STALLED' ? 'delegation-verify-stalled' : 'delegation-verify-notice' },
          content: [{ type: 'text', text: workerVerify.alert.reason }],
        }],
      }
    }

    const extraContexts = []
    if (role?.worker === false) {
      try {
        await ready
      } catch { /* ignore ready failure for optional phase/verify hints unless decision recovery fails below */ }
      if (!current.enabled || exec.signal?.aborted) return decision
      orchestration.observePhaseSignal?.(exec, result)
      if (current.mode !== 'strict' && result.isError === false && current.gatedTools.includes(exec.name)) {
        const phaseNotice = orchestration.consumePhaseReassess?.(exec.agent.id)
        if (phaseNotice) {
          extraContexts.push({
            id: randomUUID(), role: 'user', source: { kind: 'delegation-phase-reassess' },
            content: [{ type: 'text', text: phaseNotice }],
          })
        }
      }
      const state = stateOf(role.agentId)
      const verifyOutcome = observeVerifyProgress(state.verifySupervision ??= {}, exec, result, Date.now())
      if (verifyOutcome?.alert) {
        state.last = {
          tool: exec.name,
          kind: verifyOutcome.alert.code === 'VERIFY_STALLED' ? 'verify-stalled' : 'verify-notice',
          message: verifyOutcome.alert.reason,
          at: Date.now(),
        }
        notifyState(role.agentId)
        extraContexts.push({
          id: randomUUID(),
          role: 'user',
          source: { kind: verifyOutcome.alert.code === 'VERIFY_STALLED' ? 'delegation-verify-stalled' : 'delegation-verify-notice' },
          content: [{ type: 'text', text: verifyOutcome.alert.reason }],
        })
      }
    }

    if (denied || reminder) {
      let shouldRecover = true
      try {
        await ready
        if (reminder && !orchestration.pendingMessages(exec.agent.id).length) shouldRecover = false
        else if (!current.enabled || exec.signal?.aborted || !await orchestration.recoverDecision(exec.agent.id) || exec.signal?.aborted) shouldRecover = false
      } catch (error) {
        if (denied) {
          return { ...decision, content: [...(decision.content ?? result.content), { type: 'text',
            text: '自动纠正记录未能保存，本次操作仍未执行：' + (error instanceof Error ? error.message : String(error)) }] }
        }
        shouldRecover = false
      }
      if (shouldRecover) {
        extraContexts.push({
          id: randomUUID(), role: 'user', source: { kind: 'delegation-decision-recovery' }, content: [{ type: 'text', text:
            (denied ? `[DSH Agentrix] 刚才的 ${exec.name} 未执行。下一步先补需求关联和执行判断，不能把策略拦截当作路径错误继续扩大搜索范围。\n`
              : `[DSH Agentrix] 刚才的 ${exec.name} 已成功执行，原工具结果有效。当前仍有未登记消息，请在下一步原有流程中先登记消息关系和真实执行判断；不要重复已成功的操作，不另开分类代理。\n`) +
            orchestration.decisionGuidance(exec.agent.id) }],
        })
      }
    }

    return extraContexts.length
      ? { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), ...extraContexts] }
      : decision
  }, { global: true })

  const offResult = ctx.on('tools/result', (exec, result) => {
    orchestration.observe(exec, result)
    const role = roleOf(exec)
    if (current.enabled && role?.worker === false) {
      const coordState = stateOf(role.agentId)
      const verifyOutcome = observeVerifyProgress(coordState.verifySupervision ??= {}, exec, result, Date.now())
      if (verifyOutcome?.alert) {
        coordState.last = {
          tool: exec.name,
          kind: verifyOutcome.alert.code === 'VERIFY_STALLED' ? 'verify-stalled' : 'verify-notice',
          message: verifyOutcome.alert.reason,
          at: Date.now(),
        }
      }
    }
    notifyState(exec.agent?.id)
    const state = states.get(String(exec.agent?.id ?? ''))
    const call = state?.activeCalls.get(exec.callId)
    state?.activeCalls.delete(exec.callId)
    if (call && call.turn === state.turn && current.enabled) {
      const execution = ensureExecution(state), now = Date.now()
      const text = (result.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
      const failed = Boolean(result.isError || reportedExitCode(result, text) !== 0)
      execution.lastActivityAt = now
      const active = [...state.activeCalls.values()].findLast(item => item.turn === state.turn)
      execution.activity = active ? { kind: 'tool', tool: active.tool, target: active.target, at: now } : { kind: 'waiting_model', at: now }
      execution.lastResult = { tool: call.tool, target: call.target, at: now, failed }
      if (CHANGE_TOOLS.includes(exec.name)) {
        const keys = call.keys?.length ? call.keys : [call.key]
        const targets = call.targets?.length ? call.targets : [call.target]
        if (failed) {
          const reason = (text.trim().split('\n')[0] || '文件修改工具返回错误').slice(0, 600)
          const added = keys.map((key, index) => ({ key, tool: call.tool, target: targets[index] ?? call.target, callId: exec.callId, reason, at: now }))
          const keySet = new Set(keys)
          execution.unresolvedChanges = [...execution.unresolvedChanges.filter(item => !keySet.has(item.key)), ...added].slice(-16)
        } else if (call.target || exec.name === 'apply_patch') {
          const keySet = new Set(keys)
          execution.unresolvedChanges = execution.unresolvedChanges.filter(item => !keySet.has(item.key) && !(exec.name === 'apply_patch' && item.key === 'apply_patch'))
        }
      }
    }
    if (!state || !state.delegationPending.has(exec.callId)) return
    const turn = state.delegationPending.get(exec.callId)
    state.delegationPending.delete(exec.callId)
    if (turn === state.turn && result.isError === false) state.delegated++
  }, { global: true })

  const offCoordinatorStream = ctx.on('llm/stream', (request, next) => {
    const agent = ctx.get('agents')?.get?.(request.sessionId), role = roleOf({ agent })
    if (!current.enabled || !role || role.worker) return next()
    const state = stateOf(role.agentId), execution = ensureExecution(state)
    execution.running = true
    execution.model = { provider: request.provider, model: request.model }
    execution.activity = { kind: 'waiting_model_response', at: Date.now() }
    notifyState(role.agentId)
    const stream = next()
    if (!stream?.[Symbol.asyncIterator]) return stream
    return (async function* () {
      let received = false
      for await (const chunk of stream) {
        execution.lastActivityAt = Date.now()
        if (!received && ['block-start', 'block-delta'].includes(chunk.type)) {
          received = true; execution.activity = { kind: 'model', at: execution.lastActivityAt }
          notifyState(role.agentId)
        }
        yield chunk
      }
    })()
  }, { global: true })

  const offDirectStopping = ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    await ready
    if (!current.enabled || signal?.aborted || roleOf({ agent })?.worker !== false || orchestration.hasPending(agent.id)) return
    const state = states.get(agent.id), execution = state?.execution
    if (current.mode !== 'auto' && (execution?.toolCalls > 0 || state?.last?.kind === 'decision') && typeof agent.inject === 'function' && await orchestration.recoverDecision(agent.id)) {
      agent.inject({ id: randomUUID(), role: 'user', source: { kind: 'delegation-decision-recovery' }, content: [{ type: 'text', text:
        orchestration.decisionGuidance(agent.id) }] })
      return
    }
    if (!execution?.unresolvedChanges.length || execution.repairUsed >= 1 || typeof agent.inject !== 'function') return
    execution.repairUsed++
    agent.inject({ id: randomUUID(), role: 'user', source: { kind: 'delegation-direct-recovery' }, content: [{ type: 'text', text:
      '本次文件修改仍有失败记录，不能作为已完成交付。请在原任务中核对并修复以下文件，不新开代理、不扩大范围；成功读取或生成另一份文件不能代替原修改成功。若确实无法完成，明确说明未完成项和原因。本次只自动提醒一次。\n' +
      execution.unresolvedChanges.map(item => `${item.target || item.tool}：${item.reason}`).join('\n') }] })
  }, { global: true })

  // A turn is the unit of judgement: a new turn starts with a clean slate, so a
  // delegation in turn 1 does not license hands-on work in turn 5. The same
  // handler collects the human input the judgement needs and consumes it when
  // the turn it belongs to starts.
  const offEvent = ctx.on('session/event', (session, event) => {
    const id = String(session?.id ?? '')
    if (!id) return
    const type = event?.type
    if (['agent/inbox/spliced', 'user/message', 'request/header', 'assistant/message', 'turn/start', 'turn/end'].includes(type)) notifyState(id)

    // Orchestrator records factual human messages; no lexical classification occurs here.
    if (type === 'agent/inbox/spliced') {
      const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : []
      if (inserted.length === 0) return
      const state = stateOf(id)
      state.source = orchestration.sourceOf(id); state.revision = orchestration.revisionOf(id)
      return
    }

    // Human input, source 2 of 2: the committed surface message. Arrives after
    // `turn/start` in this harness, so it mostly serves the dedupe of source 1 —
    // and it is what a deployment that injects `user/message` directly relies
    // on. Harness-injected kinds are not human input.
    if (type === 'user/message') {
      if (event.data?.source?.kind !== 'user') return
      stateOf(id)
      return
    }

    if (['request/header', 'assistant/message', 'turn/end'].includes(type)) {
      const state = states.get(id)
      if (!state) return
      if (type === 'request/header') state.delegationAvailability = delegationAvailability(ctx.get('agents')?.get?.(id), event.data?.header?.tools)
      if (type === 'turn/end' && state.execution) {
        state.execution.running = false; state.execution.endedAt = Date.now()
      }
      return
    }
    if (type !== 'turn/start') return
    const state = stateOf(id)
    state.sessionId = id
    state.turn = Number(event.data?.turn) || state.turn + 1
    state.direct = 0
    state.delegated = 0
    state.turnDenied = 0
    state.last = null
    state.delegationPending.clear()
    const previous = state.execution
    state.execution = null
    const execution = ensureExecution(state)
    execution.requestId = state.source?.messageId ?? null
    if (previous?.requestId && previous.requestId === execution.requestId) {
      execution.unresolvedChanges = previous.unresolvedChanges; execution.repairUsed = previous.repairUsed
    }
    state.activeCalls.clear()
    state.delegationAvailability = delegationAvailability(ctx.get('agents')?.get?.(id))
    state.policy = policyFor(current)
  })

  const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.id) states.delete(String(agent.id))
  })

  // -------------------------------------------------------------------------
  // Routes
  // -------------------------------------------------------------------------

  /**
   * The panel's view of the configuration, in one shape used by all three
   * responses (GET, POST and the `config` field of the state route), so the
   * page never has to reconcile two spellings of the same setting.
   */
  const refreshConfiguration = async () => {
    let raw = null, updatedAt = null
    try {
      const info = await stat(file)
      if (info.size > MAX_BODY_BYTES) throw new Error('配置文件超过 64 KiB')
      raw = await readFile(file, 'utf8'); updatedAt = info.mtimeMs
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    const revision = createHash('sha256').update(raw ?? 'missing').digest('hex')
    if (revision !== fileMetadata.revision) {
      const stored = sanitizeStored(raw === null ? undefined : JSON.parse(raw))
      current = pinned ? { ...environmentConfig, ...orchestrationOptions(stored) } : applyStored(environmentConfig, stored)
      orchestration.refreshCoordinationTools()
      for (const state of states.values()) {
        state.policy = policyFor(current)
      }
    }
    fileMetadata = { revision, updatedAt, exists: raw !== null }
  }
  const configPayload = () => ({
    ok: true,
    modelRouting: 'roles',
    reviewerModelPolicy: REVIEWER_MODEL_POLICY,
    mode: current.mode,
    threshold: current.threshold,
    locked: pinned,
    lockedBy: pinned ? 'env' : null,
    gateLockScope: pinned ? 'policy' : null,
    modes: CONFIG_MODES,
    file,
    revision: fileMetadata.revision,
    updatedAt: fileMetadata.updatedAt,
    defaults: sanitizeStored(undefined),
    ranges: { threshold: { min: MIN_THRESHOLD, max: MAX_THRESHOLD }, ...OPTION_RANGES },
    source: { kind: pinned ? 'env' : fileMetadata.exists ? 'file' : 'defaults', profile: path.basename(file, '.json'), environmentValue: pinned ? environmentValue : null },
    ...orchestrationOptions(current),
  })

  /** Session-scoped invalidation stream; authoritative data stays in the state route. */
  const eventsRoute = async (request, response) => {
    if (request.method !== 'GET') { response.writeHead(405, { allow: 'GET' }); response.end(); return }
    const id = new URL(request.url, 'http://localhost').searchParams.get('sessionId')
    if (!id) { response.writeHead(400); response.end(); return }
    await ready
    if (response.destroyed || response.writableEnded) return
    const clients = stateSubscribers.get(id) ?? new Set()
    if (closed || eventStreams.size >= 128 || clients.size >= 16) { response.writeHead(503); response.end(); return }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' })
    response.flushHeaders?.()
    stateSubscribers.set(id, clients); clients.add(response)
    const heartbeat = setInterval(() => writeStateEvent(response, ': keepalive\n\n'), 15000)
    heartbeat.unref?.()
    const onClose = () => cleanup(false)
    const onError = () => cleanup(true)
    const cleanup = end => {
      eventStreams.delete(response)
      response.removeListener('close', onClose)
      response.removeListener('error', onError)
      clearInterval(heartbeat); clients.delete(response)
      if (!clients.size) {
        stateSubscribers.delete(id)
        clearTimeout(stateEventTimers.get(id)); stateEventTimers.delete(id)
      }
      if (end && !response.writableEnded && !response.destroyed) {
        try { response.end() } catch { /* The connection is already gone. */ }
      }
    }
    eventStreams.set(response, cleanup)
    response.once('close', onClose)
    response.once('error', onError)
    writeStateEvent(response, ': connected\n\n')
  }

  /** A read-only view of the counters, so the gate can be checked without logs. */
  const stateRoute = async (request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' })
      response.end()
      return
    }
    await ready
    const selectedId = new URL(request.url || `${API_BASE}/state`, 'http://localhost').searchParams.get('sessionId')
    const visibleStates = selectedId === null ? [...states.entries()] :
      states.has(selectedId) || orchestration.hasRequestContext(selectedId)
        ? [[selectedId, stateOf(selectedId, Boolean(ctx.get('agents')?.get?.(selectedId)))]] : []
    const body = {
      ok: true,
      sessionId: selectedId,
      enabled: current.enabled,
      mode: current.mode,
      threshold: current.threshold,
      requireDelegateFirst: current.requireDelegateFirst,
      gatedTools: current.gatedTools,
      delegationTools: current.delegationTools,
      // The same three fields the config route serves, so a page that polls
      // only the state route still sees the setting it is editing.
      config: { mode: current.mode, threshold: current.threshold, locked: pinned },
      plans: orchestration.snapshot(selectedId),
      storageError: orchestration.storageError,
      archiveWarning: orchestration.archiveWarningFor(selectedId),
      limits: orchestrationOptions(current),
      supervisionPolicy: orchestration.supervisionPolicy,
      runtimePolicyVersion: orchestration.supervisionPolicy.version,
      executionPolicyVersion: 1,
      storagePolicyVersion: 2,
      runtimeBuild: RUNTIME_BUILD,
      runtimeLoadedAt,
      coordinatorProgressVersion: 1,
      decisionProtocolVersion: 2,
      coordinationPolicyVersion: COORDINATION_POLICY_VERSION,
      modelRoutingPolicyVersion: 1,
      requestBindingVersion: 2,
      deliveryProtocolVersion: 1,
      reviewerModelPolicy: REVIEWER_MODEL_POLICY,
      requestUsage: orchestration.requestUsages(selectedId),
      // No execution here, so this is the global view only — a status probe, not
      // the gate's own decision.
      canDelegate: (() => {
        try {
          const native = ctx.get('subagents')
          if (native?.startActivation && (typeof native.getProvider !== 'function' || native.getProvider('spawn'))) return true
          return listToolSchemas().some((schema) => current.delegationTools.includes(schema.name))
        } catch {
          return false
        }
      })(),
      sessions: visibleStates.map(([id, state]) => ({
        sessionId: id,
        sessionTitle: sessionTitleOf(id),
        source: orchestration.sourceOf(id),
        latestMessage: (() => {
          const message = orchestration.requestContext(id)?.messages?.findLast(item => !item.withdrawn)
          return message ? { messageId: message.messageId, text: message.text, at: message.at } : null
        })(),
        requestBindingVersion: 2,
        pendingMessages: orchestration.pendingMessages(id),
        historicalMessages: orchestration.historicalMessages(id),
        messageResolution: orchestration.requestContext(id)?.messageResolution ?? null,
        argumentRecovery: orchestration.requestContext(id)?.argumentRecovery ?? null,
        role: state.isCoordinator ? 'coordinator' : 'worker',
        turn: state.turn,
        direct: state.direct,
        delegated: state.delegated,
        denied: state.denied,
        turnStats: { direct: state.direct, delegated: state.delegated, denied: state.turnDenied },
        sessionStats: { denied: state.denied, since: state.observedSince },
        execution: state.execution,
        decision: orchestration.decisionFor(id),
        decisionCurrent: orchestration.decisionCurrent(id),
        modelRouting: orchestration.modelRoutingState(id),
        delegationAvailability: state.delegationAvailability ?? delegationAvailability(ctx.get('agents')?.get?.(id)),
        last: state.last,
        // The judgement that governs this turn, and the policy it produced.
        // `null` means no turn has started since the plugin activated.
        difficulty: state.difficulty
          ? {
              score: state.difficulty.score,
              level: state.difficulty.level,
              signals: state.difficulty.signals,
            }
          : null,
        route: state.route ? {
          route: state.route.route,
          reasons: state.route.reasons,
          reasonLabels: state.route.reasonLabels,
          estimatedSteps: state.route.estimatedSteps,
          parallelTasks: state.route.parallelTasks,
          confidence: state.route.confidence,
        } : null,
        policy: state.policy
          ? { requireFirst: state.policy.requireFirst, budget: state.policy.budget }
          : null,
      })),
    }
    sendJson(response, 200, body)
  }

  /**
   * `GET /dsh-delegation-first/api/config` — read the setting.
   *
   * Awaiting `ready` matters here: the file is read asynchronously at
   * activation, and a panel that opens in that first moment must not be told
   * the defaults while the file already says something else.
   */
  const readConfigRoute = async (request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' })
      response.end()
      return
    }
    await ready
    try { await refreshConfiguration() }
    catch (error) { sendJson(response, 503, { ok: false, error: `配置读取失败（${file}）：${error.message}` }); return }
    sendJson(response, 200, configPayload())
  }

  /**
   * Validate one save request against the current setting.
   *
   * @returns `{ stored }` on success, or `{ error }` with the Chinese text the
   *          panel shows as-is — the message is the user-facing explanation of
   *          why nothing was saved, so it must name the actual problem.
   */
  const validateSave = (body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { error: '请求体必须是 JSON 对象，例如 { "mode": "auto", "threshold": 2 }' }
    }
    const next = { mode: current.mode, threshold: current.threshold, ...orchestrationOptions(current) }
    try { Object.assign(next, orchestrationOptions({ ...next, ...body }, true)) }
    catch (error) { return { error: error.message } }

    if (body.mode !== undefined) {
      if (typeof body.mode !== 'string' || !CONFIG_MODES.includes(body.mode)) {
        return { error: `mode 只能是 ${CONFIG_MODES.join(' / ')}，收到 ${JSON.stringify(body.mode)}` }
      }
      next.mode = body.mode
    }

    if (body.threshold !== undefined && body.threshold !== null) {
      const threshold = normalizeThreshold(body.threshold)
      if (threshold === undefined) {
        return {
          error: `threshold 必须是 ${MIN_THRESHOLD}~${MAX_THRESHOLD} 的整数，收到 ${JSON.stringify(body.threshold)}`,
        }
      }
      next.threshold = threshold
    }

    if (!pinned && next.mode === 'fixed' && current.mode !== 'fixed' && (body.threshold === undefined || body.threshold === null)) {
      return { error: '固定预算模式下必须带 threshold（0~20 的整数）' }
    }
    return { stored: next }
  }

  const writeConfigRoute = async (body, response) => {
    await ready
    if (pinned && (body?.mode !== undefined || body?.threshold !== undefined)) {
      sendJson(response, 409, { ...configPayload(), ok: false, error: '模式与预算由环境变量 DSH_DELEGATION_FIRST 锁定。' })
      return
    }
    const checkRevision = async () => {
      try { await refreshConfiguration() }
      catch (error) { sendJson(response, 503, { ok: false, error: `配置读取失败（${file}）：${error.message}` }); return false }
      if (body?.revision !== undefined && body.revision !== fileMetadata.revision) {
        sendJson(response, 409, { ...configPayload(), ok: false, code: 'CONFIG_CONFLICT', error: '配置已在别处更新，请先核对差异，再选择使用最新配置或保留自己的修改。' })
        return false
      }
      return true
    }
    if (!await checkRevision()) return
    const revision = fileMetadata.revision
    const verdict = validateSave(body)
    if (verdict.error) {
      sendJson(response, 400, { ok: false, error: verdict.error })
      return
    }
    if (verdict.stored.mode !== 'off') {
      try {
        for (const tier of ['worker']) {
          const route = verdict.stored.models[tier]
          if (route) await validateModelRoute(ctx.get('llm'), route, tier)
        }
      } catch (error) {
        sendJson(response, 400, { ok: false, error: error.message, ...(error.issue ? { issue: error.issue } : {}) })
        return
      }
    }
    const writing = configWrites.then(async () => {
      if (response.destroyed || response.writableEnded) return
      if (closed) { sendJson(response, 503, { ok: false, error: '插件已停止' }); return }
      if (!await checkRevision()) return
      if (fileMetadata.revision !== revision) {
        sendJson(response, 409, { ...configPayload(), ok: false, code: 'CONFIG_CONFLICT', error: '配置已更新，请读取最新配置后重试。' })
        return
      }
      try {
        const stored = pinned ? { ...await loadStored(file), ...orchestrationOptions(verdict.stored) } : verdict.stored
        await persistStored(file, stored)
      } catch (error) {
        sendJson(response, 500, { ok: false, error: `配置写入失败（${file}）：${error?.message ?? error}` })
        return
      }
      try { await refreshConfiguration() }
      catch (error) { sendJson(response, 503, { ok: false, error: `配置已写入，重新读取失败：${error.message}` }); return }
      sendJson(response, 200, configPayload())
    })
    configWrites = writing.catch(() => {})
    return writing
  }

  /**
   * The one handler registered at the config path.
   *
   * One route, two methods. `webServer.register` throws on a duplicate
   * `(kind, path)`, so two handlers at one exact path would make the second
   * registration fail and silently drop a method. Splitting by `request.method`
   * inside one handler is the only shape this service supports — and it is what
   * every other route in this profile does.
   */
  const configRoute = async (request, response) => {
    const method = String(request?.method ?? 'GET').toUpperCase()
    if (method === 'GET') return readConfigRoute(request, response)
    if (method === 'POST') {
      if (!acceptsConfigOrigin(request)) { sendJson(response, 403, { ok: false, error: '配置保存只接受同源请求' }); return }
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers?.['content-type'] ?? '')) {
        sendJson(response, 415, { ok: false, error: '配置保存需要 application/json' }); return
      }
      let body
      try { body = await readJsonBody(request, AbortSignal.timeout(5000)) }
      catch (error) {
        if (!response.destroyed && !response.writableEnded) sendJson(response, error.name === 'TimeoutError' ? 408 : 400, { ok: false, error: `请求体无法解析：${error.message}` })
        return
      }
      try { return await writeConfigRoute(body, response) }
      catch (error) {
        if (!response.headersSent && !response.destroyed && !response.writableEnded) sendJson(response, 500, { ok: false, error: `配置保存失败：${error.message}` })
        return
      }
    }
    response.writeHead(405, { allow: 'GET, POST' })
    response.end()
    return undefined
  }

  const archiveRoute = kind => async (request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' }); response.end(); return
    }
    await ready
    try {
      const query = new URL(request.url || '', 'http://localhost').searchParams
      if (kind === 'history') {
        const page = await orchestration.history(query.get('before') ?? undefined)
        sendJson(response, 200, { ok: true, ...page }); return
      }
      if (kind === 'delivery') {
        const seq = query.get('seq')
        if (seq === null || !/^\d+$/.test(seq)) { sendJson(response, 400, { ok: false, error: '交付查询需要非负消息序号 seq' }); return }
        const deliveries = await orchestration.readDeliveries(query.get('sessionId'), Number(seq))
        sendJson(response, 200, { ok: true, deliveries, delivery: deliveries.at(-1) ?? null }); return
      }
      const id = query.get('id')
      const archive = await orchestration.readArchive(id)
      if (query.get('format') === 'markdown') {
        response.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store',
          'x-content-type-options': 'nosniff', 'content-disposition': 'attachment; filename="' + id + '.md"' })
        response.end(archive.markdown); return
      }
      sendJson(response, 200, { ok: true, ...archive })
    } catch (error) {
      const status = error.statusCode === 400 ? 400 : error.code === 'ENOENT' ? 404 : 500
      sendJson(response, status, { ok: false, error: status === 404
        ? '任务档案不存在，或档案文件已被移动。请核对任务显示的保存位置。'
        : '读取任务档案失败：' + (error.message || String(error)) })
    }
  }

  const disposeRoutes = []

  /** A route failure is always reported: a silent 404 is what this bug was. */
  const warnRoute = (reason) => {
    console.warn(`[dsh-delegation-first] 面板路由不可用：${reason}`)
  }

  /**
   * Register both routes on a context that *has* the service.
   *
   * `ctx.get('webServer')` is a point-in-time probe, not a wait. This plugin
   * declares `tools`, not `webServer`, so the Loader is free to run this
   * activation before the web server's fiber reaches `ACTIVE` — and the strict
   * `get` then answers `undefined`. The old code hid that behind `?.` plus an
   * empty `catch`, so "not up yet" became a no-op: the gate loaded and worked,
   * the two routes were never registered, and the fallback handler answered
   * them with 404 for the life of the process.
   *
   * Hence the child fiber below: its body runs once the service is ACTIVE
   * (immediately when it already is, later when it appears, again when it is
   * replaced). `webServer` stays optional, so a profile without a web server
   * keeps the gate and loses only the panel — which is the intent the old
   * optional-chained read was reaching for.
   */
  const registerRoutes = (scope) => {
    let webServer
    try {
      // `get` works from any context and does not need this scope to declare
      // the dependency; the injected scope also exposes it as a property.
      webServer = typeof scope.get === 'function' ? scope.get('webServer') : scope.webServer
    } catch (error) {
      warnRoute(`读取 webServer 失败（${error instanceof Error ? error.message : String(error)}）`)
      return
    }
    if (!webServer || typeof webServer.register !== 'function') {
      warnRoute('webServer.register 不存在，面板路由未注册（页面会显示 404）')
      return
    }
    const register = (pathname, handler) => {
      try {
        const route = { kind: 'exact', path: pathname, handler }
        // Tied to this scope: the child fiber's teardown releases the route,
        // and the plugin's own effect below is the second owner.
        if (typeof scope.effect === 'function') {
          scope.effect(() => webServer.register(route), `dsh-delegation-first: ${pathname}`)
          return
        }
        const dispose = webServer.register(route)
        if (typeof dispose === 'function') disposeRoutes.push(dispose)
      } catch (error) {
        warnRoute(`${pathname} 注册失败（${error instanceof Error ? error.message : String(error)}）`)
      }
    }
    register(`${API_BASE}/state`, stateRoute)
    register(`${API_BASE}/events`, eventsRoute)
    register(`${API_BASE}/config`, configRoute)
    register(`${API_BASE}/history`, archiveRoute('history'))
    register(`${API_BASE}/archive`, archiveRoute('archive'))
    register(`${API_BASE}/delivery`, archiveRoute('delivery'))
  }

  try {
    if (typeof ctx.inject === 'function') {
      // Optional dependency: the child fiber waits for `webServer` instead of
      // racing it, and is disposed together with this plugin.
      ctx.inject(['webServer'], registerRoutes)
    } else {
      // Non-Cordis host: best effort, still loud on failure.
      registerRoutes(ctx)
    }
  } catch (error) {
    warnRoute(`webServer 注入失败（${error instanceof Error ? error.message : String(error)}）`)
  }

  // -------------------------------------------------------------------------
  // Per-agent discipline section
  // -------------------------------------------------------------------------

  /**
   * Register the short section on the **agent's own context**, and only on a
   * coordinator's.
   *
   * Why not the plugin's `ctx`: a section registered there is global, so it
   * would reach subagents too. A worker that reads "本会话是主控，把活派出去"
   * starts coordinating over its own work — the exact role flip this bundle
   * exists to prevent. Scope the section to the agent whose role it describes.
   *
   * Why the map: an `agent.ctx` registration is disposed with that agent, but
   * unloading this plugin does not dispose `agent.ctx` registrations on its own.
   * Keeping the disposer in both owners is the harness practice — either
   * teardown removes it, and a second dispose is harmless.
   */
  const sectionDisposers = new Map()
  let warnedNoSystemPrompt = false

  const warnOnce = (reason) => {
    if (warnedNoSystemPrompt) return
    warnedNoSystemPrompt = true
    console.warn(`[dsh-delegation-first] 系统提示段未注入：${reason}`)
  }

  /** The session header is the role record: a worker carries one of its marks. */
  const headerOf = (agentId) => {
    try {
      return sessions()?.get?.(agentId)?.header
    } catch {
      return undefined
    }
  }

  const disciplineSection = 'dsh-delegation-first: discipline'
  const renderCoordinatorDiscipline = agentId => {
    try {
      if (!current.enabled) return ''
      const summary = orchestration.summary(agentId)
      const state = states.get(agentId), missing = state?.delegationAvailability?.status === 'unavailable'
        ? '当前会话的委派入口不可用。请明确告知用户并检查插件启用状态，不要宣称已派发子代理。' : ''
      const failures = state?.execution?.unresolvedChanges ?? []
      const unresolved = failures.length ? '尚未成功修改：' + failures.map(item => `${item.target || item.tool}（${item.reason}）`).join('；') : ''
      const decision = orchestration.decisionFor(agentId)
      const messages = orchestration.pendingMessages(agentId)
      const pending = messages.length && !summary ? '待关联用户消息（仅事实，尚未归属需求）：' + (
        messages.length === 1
          ? messages[0].text.slice(0, 180) + '。' + (current.mode === 'strict'
            ? '新委派用 delegation_plan({relation,decisionReason,start:true,...}) 同时关联并派发；工具任务必须 delegate，纯文字直接答复。'
            : '单条消息直接执行用 delegation_decide({relation,mode,reason})（可省略 messageId）；新委派用 delegation_plan({relation,decisionReason,start:true,...}) 同时关联并派发，不能按字数猜测。')
          : messages.map(message => message.messageId + '：' + message.text.slice(0, 180)).join('；') + '。新委派用 delegation_plan({relation,decisionReason,start:true,...}) 同时关联并派发；' + (current.mode === 'strict' ? '多条消息分别关联用 delegation_decide，工具任务必须 delegate，纯文字直接答复。' : '直接执行或多条消息分别关联才用 delegation_decide，不能按字数猜测。')
      ) : ''
      const choice = orchestration.decisionCurrent(agentId) ? '主控当前阶段已记录执行方式：' + decision.mode + '。已确认的原委派计划继续监督验收，不因当前阶段 direct 而取消或接管；范围未变无需重复记录。'
        : current.mode === 'auto' ? '当前消息关系或判断尚未登记；auto 普通操作仍可直接执行，请在原有步骤中先用 delegation_decide 登记消息用途和真实理由，不要沿用不再适用的旧说明。纯文字问答不为登记额外续跑。委派用 delegation_plan({relation,decisionReason,start:true,...})，无需单独 decide/run。'
          : current.mode === 'strict' ? '严格模式下工具任务必须委派，旧 direct 记录仅供历史参考。新委派用 delegation_plan({relation,decisionReason,start:true,...})；纯文字直接答复，不为登记额外续跑。'
            : '本需求尚未记录判断或范围已补充；新委派用 delegation_plan({relation,decisionReason,start:true,...})，无需单独 decide/run；直接执行先记录 direct。'
      const checks = orchestration.checkGuidance(agentId)
      return [discipline(current), pending, choice, checks, missing, unresolved, summary].filter(Boolean).join('\n\n')
    } catch {
      return discipline(current)
    }
  }
  const offPromptAssembly = ctx.on('system-prompt/assemble', async (assembly, { agent }, next) => {
    const pending = agent && orchestration.acceptanceCommits(agent.id)
    if (!pending || !assembly.sections.some(section => section.name === disciplineSection)) return next()
    // The host assembles section text before this hook, while tools/result saves asynchronously.
    await pending
    const result = await next()
    return { ...result, sections: result.sections.map(section => section.name === disciplineSection
      ? { ...section, text: renderCoordinatorDiscipline(agent.id) } : section) }
  }, { global: true })

  /**
   * Attach the section to one live agent, if it is a coordinator.
   *
   * Idempotent: `agent/created` and the catch-up sweep below can both reach the
   * same agent, and a second section with the same name would throw.
   */
  const attachDiscipline = (agent) => {
    const agentId = String(agent?.id ?? '')
    if (!agentId || sectionDisposers.has(agentId)) return

    const header = headerOf(agentId)
    if (!header) {
      // Role unknown. Staying silent is the safe side: a coordinator missing the
      // section only loses a reminder, while a worker given it loses its role.
      warnOnce('读不到会话 header（sessions 服务不可用或会话尚未注册）')
      return
    }
    const worker =
      header.origin === 'subagent' ||
      Boolean(header.parentSession) ||
      (Number(header.delegationDepth) || 0) > 0
    if (worker) return

    let prompt
    try {
      prompt = agent.ctx?.systemPrompt
    } catch {
      prompt = undefined
    }
    if (typeof prompt?.section !== 'function') {
      warnOnce('agent.ctx.systemPrompt 不可用')
      return
    }

    try {
      const dispose = agent.ctx.systemPrompt.section({
        name: disciplineSection,
        order: 700,
        text: () => renderCoordinatorDiscipline(agentId),
      })
      const disposeContext = typeof agent.ctx.systemPrompt.context === 'function' ? agent.ctx.systemPrompt.context({
        name: 'dsh-delegation-first:coordination',
        order: (agent.ctx.systemPrompt.getContextOrder?.('TEAM_IDENTITY') ?? 700) + 1,
        required: true,
        text: () => orchestration.teamGuidance(agentId),
      }) : undefined
      sectionDisposers.set(agentId, () => { if (typeof disposeContext === 'function') disposeContext(); if (typeof dispose === 'function') dispose() })
    } catch (error) {
      warnOnce(`注册失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const offAgentCreated = ctx.on('agent/created', ({ agent }) => attachDiscipline(agent))

  /**
   * Agents that were already live when this plugin activated — including the
   * session the person is looking at right now — never fire `agent/created`
   * again, so without this sweep the discipline would only appear in sessions
   * created after the reload. That is exactly the case a plugin install or an
   * HMR reload produces, so the sweep is not an edge case.
   */
  try {
    const live = ctx.get('agents')?.list?.() ?? []
    for (const agent of live) attachDiscipline(agent)
  } catch {
    /* the registry is optional; a missing one only costs the catch-up */
  }

  const offAgentSectionDisposed = ctx.on('agent/disposed', ({ agent }) => {
    const agentId = String(agent?.id ?? '')
    if (!agentId) return
    const dispose = sectionDisposers.get(agentId)
    sectionDisposers.delete(agentId)
    try {
      dispose?.()
    } catch {
      /* already released with the agent context */
    }
  })

  ctx.effect(() => () => {
    closed = true
    for (const dispose of [
      disposeGuard,
      offEvent,
      offDisposed,
      offAgentCreated,
      offAgentSectionDisposed,
      offResult,
      offDecisionRecovery,
      offCoordinatorStream,
      offDirectStopping,
      offPromptAssembly,
    ]) {
      try {
        dispose?.()
      } catch {
        /* already gone */
      }
    }
    for (const dispose of disposeRoutes) {
      try {
        dispose?.()
      } catch {
        /* already released with the web server */
      }
    }
    disposeRoutes.length = 0
    for (const dispose of sectionDisposers.values()) {
      try {
        dispose?.()
      } catch {
        /* already released with its agent */
      }
    }
    sectionDisposers.clear()
    for (const timer of stateEventTimers.values()) clearTimeout(timer)
    stateEventTimers.clear()
    for (const cleanup of eventStreams.values()) cleanup(true)
    stateSubscribers.clear()
    states.clear()
    return orchestration.dispose()
  }, 'dsh-delegation-first: gate')
}

// Identifies the loaded host/orchestration/storage logic, independently of the release package version.
export const RUNTIME_BUILD = createHash('sha256').update([apply, createOrchestrator, createRuntimeStore, policyFor, evaluate]
  .map(fn => fn.toString().replaceAll('\r\n', '\n')).join('\n') + DISCIPLINE).digest('hex').slice(0, 12)
