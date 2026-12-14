// Run with DSH's Electron in Node mode and DSH_MODULE_ROOT pointing at its bundled modules.
// Uses the installed Cordis, ToolRuntime, NativeToolRegistry and LlmRuntime. No model call or real child Agent is started.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { apply } from '../index.js'

const moduleRoot = process.env.DSH_MODULE_ROOT
if (!moduleRoot) throw new Error('DSH_MODULE_ROOT is required')
const native = async name => import(pathToFileURL(path.join(moduleRoot, name, 'lib/index.js')).href)
const { Context } = await native('cordis')
const { createScope, scopeOf } = await native('dsh-scope')
const toolsMod = await native('dsh-tools')
const { ToolRuntime, defineTool, assertSupportedJsonSchema, ToolBatchExecutionError } = toolsMod
const { LlmRuntime, LlmAdapter } = await native('dsh-llm')
let nativeRegistryMod = null
try { nativeRegistryMod = await native('dsh-tool-registry-native') } catch {}
const nativeExecutorMod = nativeRegistryMod ? null : await native('dsh-tool-executor-native')

const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-native-contract-'))
process.env.DSH_HOME = directory
delete process.env.DSH_DELEGATION_FIRST

const ctx = new Context(), routes = new Map(), children = [], outputs = [], sections = [], childAgents = new Map()
const parent = {
  id: 'root',
  options: { provider: 'test', model: 'parent' },
  session: { id: 'root', header: { cwd: directory }, requestHeader: () => undefined, snapshotEvents: () => [] },
  ctx,
}
parent.ctx = createScope(ctx, parent).ctx
ctx.provide('systemPrompt', { tools() {}, section(section) { sections.push(section); return () => {} } })
ctx.provide('sessions', { get: id => id === 'root' ? parent.session : childAgents.get(id)?.session })
ctx.provide('agents', { get: id => id === 'root' ? parent : childAgents.get(id), list: () => [parent, ...childAgents.values()] })
ctx.provide('userQuestions', { async ask({ questions, agent }) {
  assert.equal(agent, parent)
  return { answers: [{ id: questions[0].id, selected: ['取消当前计划'] }] }
} })
ctx.provide('webServer', { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } })

const llm = new LlmRuntime(ctx)
let adapterDispatches = 0, probeMismatch = false
const disposed = new Map()
const restrictCalls = new Map()
class MetadataOnlyAdapter extends LlmAdapter {
  async *stream() { adapterDispatches++ }
}
let releaseAdapter = llm.registerAdapter(['test'], new MetadataOnlyAdapter())

ctx.provide('subagents', {
  resolveMaxDepth: () => 1,
  async startActivation(spec) {
    assert.equal(spec.parent, parent)
    assert.equal(spec.agentOptions.provider, 'test')
    assert.ok(['parent', 'changed-parent', 'routine', 'complex'].includes(spec.agentOptions.model))
    assert.equal(spec.request.parent, spec.parent, 'legacy hosts receive the same parent')
    assert.equal(spec.request.agentOptions, spec.agentOptions)
    assert.equal(spec.provider, 'spawn')
    assert.ok(spec.childId)
    children.push(spec)
    const child = {
      id: spec.childId,
      options: spec.agentOptions,
      session: { id: spec.childId, header: { origin: 'subagent', parentSession: parent.id }, requestHeader: () => undefined, snapshotEvents: () => [] },
    }
    child.ctx = createScope(ctx, child).ctx
    childAgents.set(spec.childId, child)
    await ctx.parallel('agent/created', { agent: child })
    const output = Promise.withResolvers()
    outputs.push(output)
    if (probeMismatch) {
      try {
        for await (const chunk of llm.stream({ sessionId: spec.childId, provider: 'test', model: 'parent', messages: [], signal: spec.signal })) {}
      } catch (error) { output.reject(error) }
    }
    return {
      childId: spec.childId,
      result: output.promise,
      async dispose() {
        disposed.set(spec.childId, (disposed.get(spec.childId) ?? 0) + 1)
        output.resolve({ stopReason: 'aborted', output: [] })
      },
    }
  },
})

const runtime = new ToolRuntime(ctx)
if (nativeRegistryMod) {
  if (typeof nativeRegistryMod.apply === 'function') {
    ctx.plugin(nativeRegistryMod)
    let mounted = false
    for (let i = 0; i < 50; i++) {
      try {
        if (runtime.selectRoot?.(parent)) { mounted = true; break }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.ok(mounted, 'NativeToolRegistry root must be mounted')
  } else {
    runtime.setRoot(new nativeRegistryMod.NativeToolRegistry())
    assert.ok(runtime.selectRoot?.(parent), 'NativeToolRegistry root must be mounted')
  }
} else {
  runtime.setExecutor(new nativeExecutorMod.NativeToolExecutor(ctx))
}

const toolParameterSpecs = {
  pwsh: { command: { type: 'string' }, description: { type: 'string' }, workdir: { type: 'string' } },
  read: { file_path: { type: 'string' } },
  grep: { pattern: { type: 'string' }, path: { type: 'string' } },
  glob: { pattern: { type: 'string' }, path: { type: 'string' } },
  edit: { file_path: { type: 'string' } },
  apply_patch: { patch: { type: 'string' } },
  send_message: { recipient: { type: 'string' }, message: { type: 'string' } },
}
for (const [name, parameters] of Object.entries(toolParameterSpecs)) {
  runtime.register(defineTool({
    name,
    description: 'Isolated contract fixture',
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { exitCode: { type: 'integer', required: true }, output: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: value.output ?? 'verified fixture output' }],
    },
    async execute(args) {
      if (name === 'pwsh' && args.command) {
        const child = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', args.command], { encoding: 'utf8', timeout: 15000, windowsHide: true })
        return { exitCode: child.status ?? -1, output: child.stdout + child.stderr }
      }
      return { exitCode: 0 }
    },
  }))
}

if (typeof runtime.restrict === 'function') {
  const origRestrict = runtime.restrict
  runtime.restrict = function (filter) {
    const scope = scopeOf(this.ctx)
    if (scope?.id) {
      const list = restrictCalls.get(scope.id) ?? []
      list.push(filter)
      restrictCalls.set(scope.id, list)
    }
    return origRestrict.call(this, filter)
  }
}

const getTools = (scope = parent) => runtime.getAll?.(scope) ?? runtime.schemas?.(scope) ?? []
const validatedCoordinatorTools = new Set()
const assertAllVisibleSchemas = (scope = parent, recordCoordinator = scope === parent) => {
  const tools = getTools(scope)
  for (const tool of tools) {
    assertSupportedJsonSchema(tool.parameters)
    if (recordCoordinator && tool.name.startsWith('delegation_')) validatedCoordinatorTools.add(tool.name)
  }
  return tools
}

let injectPartialBatchError = null
const origRuntimeExecute = runtime.execute.bind(runtime)
runtime.execute = async input => {
  const hook = injectPartialBatchError
  if (hook && hook.match(input)) {
    injectPartialBatchError = null
    const settled = await origRuntimeExecute(input)
    hook.onSettled?.(settled)
    const err = new Error('Injected post-commit batch failure')
    if (ToolBatchExecutionError) throw new ToolBatchExecutionError(err, settled)
    throw Object.assign(err, { name: 'ToolBatchExecutionError', partial: settled })
  }
  return origRuntimeExecute(input)
}

apply(ctx)
await ctx.parallel('agent/created', { agent: parent })

try {
  for (let i = 0; i < 50 && !routes.has('/dsh-delegation-first/api/state'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  let response
  await routes.get('/dsh-delegation-first/api/state')({ method: 'GET' }, { writeHead() {}, end(body) { response = JSON.parse(body) } })
  assert.equal(response.ok, true)
  assert.equal(response.runtimePolicyVersion, 4)
  assert.equal(response.supervisionPolicy.requests, null)
  assert.equal(response.supervisionPolicy.timeMode, 'notice')
  for (const [key, value] of Object.entries({ maxParallel: 4, maxAttempts: 5, maxActivations: 64, taskTimeoutMinutes: 120 })) {
    assert.equal(response.limits[key], value, key + ' installed default')
  }

  // Validate coordinator delegation_* schemas in default auto mode (includes delegation_execute before strict hides it).
  assertAllVisibleSchemas(parent, true)
  assert.ok(validatedCoordinatorTools.has('delegation_execute'), 'auto mode exposes delegation_execute for schema validation')

  const saveConfig = async body => {
    let status, payload
    await routes.get('/dsh-delegation-first/api/config')({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
    }, { writeHead(code) { status = code }, end(body) { payload = JSON.parse(body) } })
    return { status, payload }
  }
  assert.equal((await saveConfig({ mode: 'strict', models: { worker: { provider: 'test', model: 'parent' }, reviewer: null } })).status, 200)
  const rejected = await saveConfig({ models: { routine: { provider: 'retired', model: 'parent' }, complex: null } })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.payload.issue.retryable, false)
  assert.match(rejected.payload.issue.details, /no adapter registered for provider "retired"/)

  assertAllVisibleSchemas(parent, true)
  for (const name of ['read', 'pwsh', 'edit', 'apply_patch', 'delegation_execute']) {
    assert.ok(!getTools(parent).some(tool => tool.name === name), 'strict hides coordinator business tool ' + name)
  }

  let sequence = 0
  const isBatchRuntime = typeof runtime.selectRoot === 'function' || typeof runtime.names === 'function'
  const call = async (name, args = {}, agent = parent) => {
    const callId = `native-${++sequence}`
    const signal = new AbortController().signal
    const toolSet = !isBatchRuntime && typeof runtime.resolve === 'function' ? await runtime.resolve({ agent, signal }) : undefined
    try {
      const batch = await runtime.execute({
        calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
        agent,
        ...(toolSet ? { toolSet } : {}),
        signal,
      })
      return batch.results.find(item => item.callId === callId).result
    } finally { toolSet?.dispose?.() }
  }
  const checked = async (name, args, agent) => {
    const result = await call(name, args, agent)
    assert.equal(result.isError, false, `${name}: ${JSON.stringify(result)}`)
    return result.value
  }
  const cancel = reason => checked('delegation_cancel', { reason })

  ctx.emit('session/event', parent.session, { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'native-request', source: { kind: 'user' }, content: [{ type: 'text', text: '验证隔离环境中的原生工具与委派流程' }] }] } })
  const unplanned = await call('delegation_status')
  assert.equal(unplanned.isError, false)
  const unplannedOutput = JSON.parse(unplanned.content.find(block => block.type === 'text').text)
  assert.equal(unplannedOutput.plan, null)
  assert.equal(unplannedOutput.context.pendingMessages[0].messageId, 'native-request')
  assert.equal(unplannedOutput.nextAction.type, 'resolve_message')

  ctx.emit('session/event', parent.session, { type: 'turn/start', data: { turn: 1 } })
  await checked('delegation_decide', { relation: 'new', mode: 'delegate', reason: '由隔离子任务执行，主控通过原生工具管线核对结果和验收证据。' })
  assert.equal((await call('pwsh')).isError, true)
  assert.equal((await call('subagent')).isError, true)

  const quotedDirectory = path.join(directory, "quoted '$literal ‘中文’")
  await mkdir(quotedDirectory)
  const listed = await checked('delegation_inspect', { operation: 'list', directory: quotedDirectory })
  assert.equal(listed.passed, true, JSON.stringify(listed))
  const releaseExternalRestriction = parent.ctx.tools.restrict({ deny: ['pwsh'] })
  const restricted = await call('delegation_inspect', { operation: 'list', directory: quotedDirectory })
  assert.ok(restricted.isError || restricted.value?.passed === false, 'verification never bypasses another plugin restriction')
  releaseExternalRestriction()
  assert.ok(!getTools(parent).some(tool => tool.name === 'pwsh'), 'strict mask stays active after failed verification')

  for (const kind of ['task_plan', 'findings', 'progress']) {
    const note = await checked('delegation_note', { kind, content: kind })
    assert.equal(await readFile(note.path, 'utf8'), kind)
  }
  assert.equal(spawnSync('git', ['init', '--quiet', directory], { encoding: 'utf8', windowsHide: true }).status, 0)
  const baseline = await checked('delegation_inspect', { operation: 'git_status', directory })
  assert.equal(baseline.passed, true, JSON.stringify(baseline))

  await checked('delegation_plan', {
    goal: '验证原生工具管线兼容性',
    tasks: [{
      id: 'a', title: '检查隔离产物', instructions: '只检查测试数据', scope: '隔离环境', outputs: ['fixture'], writes: [],
      complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '常规隔离产物检查，由主控验证验收。',
      criteria: ['实际运行的主控验证通过'],
      checks: [{ tool: 'pwsh', arguments: { command: "Write-Output 'strict-verify-ok'", description: 'strict verify check' } }],
    }],
  })
  await checked('delegation_run')
  assert.equal(children.length, 1)
  const worker0 = childAgents.get(children[0].childId)
  assertAllVisibleSchemas(worker0, false)
  const longReport = 'fixture evidence '.repeat(1000).trim()
  await checked('delegation_report', { status: 'DONE', summary: '隔离产物已返回', report: longReport }, worker0)
  outputs[0].resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'fixture done' }] })
  for (let i = 0; i < 100; i++) {
    const result = await checked('delegation_status')
    if (result.plan.tasks[0].status === 'review') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  // Validate delegation_wait and delegation_verify schemas while task is in review.
  assertAllVisibleSchemas(parent, true)
  assert.equal((await call('pwsh')).isError, true)
  const compact = await call('delegation_status')
  assert.ok(JSON.stringify(compact.content).length < JSON.stringify(compact.value).length * 0.3)
  assert.equal((await checked('delegation_status', { taskId: 'a', detail: 'full' })).task.report, longReport)
  assert.equal((await call('delegation_status', { detail: 'full' })).isError, true)
  assert.ok(sections.every(section => section.text().split('\n\n')[0].length <= 600))
  assert.ok(sections.some(section => /delegation_decide[\s\S]*relation.*new\/continue\/update\/question/.test(section.text())))
  assert.ok(sections.some(section => /修改失败须修复并核对原产物/.test(section.text())))
  assert.ok(getTools(parent).some(tool => tool.name === 'delegation_wait'), 'a wait selected before a report arrived remains callable after the report')
  assert.equal((await checked('delegation_wait')).nextAction.type, 'verify', 'late waits return current work without UNKNOWN_TOOL or polling')

  // External restrict must NEVER be bypassed by delegation_verify in strict mode.
  const releaseVerifyRestriction = parent.ctx.tools.restrict({ deny: ['pwsh'] })
  const blockedVerify = await call('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(blockedVerify.isError, true, 'external restrict cannot be bypassed by delegation_verify')
  assert.ok(!getTools(parent).some(tool => tool.name === 'pwsh'), 'pwsh remains hidden when external restrict blocks verify')
  releaseVerifyRestriction()

  // Single-use strict allowance passes pwsh in delegation_verify and restores strict mask immediately afterward.
  const evidence = await checked('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(evidence.passed, true)
  assert.match(evidence.summary, /strict-verify-ok/)
  assert.ok(!getTools(parent).some(tool => tool.name === 'pwsh'), 'strict hides pwsh again after delegation_verify')
  assert.equal((await call('pwsh')).isError, true, 'pwsh call is rejected after delegation_verify')
  assert.equal((await call('read')).isError, true, 'formal verification does not expose ordinary reads afterward')

  // Validate delegation_review schema now that check result exists.
  assertAllVisibleSchemas(parent, true)
  for (const name of [
    'delegation_models', 'delegation_decide', 'delegation_plan', 'delegation_run',
    'delegation_wait', 'delegation_status', 'delegation_inspect', 'delegation_execute',
    'delegation_note', 'delegation_verify', 'delegation_review', 'delegation_audit',
    'delegation_control', 'delegation_cancel',
  ]) {
    assert.ok(validatedCoordinatorTools.has(name), `coordinator tool ${name} schema validated via ToolRegistry`)
  }

  const review = await checked('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '原生工具执行管线返回退出码 0', evidence: [evidence.callId] }] })
  assert.equal(review.status, 'accepted')
  const acceptedArchive = (await checked('delegation_status')).plan.archive.id

  await checked('delegation_plan', {
    goal: '验证子任务原生错误进入状态和主控提示',
    tasks: [{
      id: 'failure', title: '隔离错误事件', instructions: '只处理测试数据', scope: '隔离环境', outputs: ['fixture'], writes: [],
      complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '常规错误事件测试，主控核对即可。',
      criteria: ['真实原因可见'], checks: [{ tool: 'read', arguments: {} }],
    }],
  })
  await checked('delegation_run')
  const failure = '403 Forbidden: This account only allows Codex official clients'
  await routes.get('/dsh-delegation-first/api/archive')(
    { method: 'GET', url: '/dsh-delegation-first/api/archive?id=' + acceptedArchive },
    { writeHead(code) { assert.equal(code, 200) }, end(body) { response = JSON.parse(body) } })
  assert.equal(response.plan.status, 'accepted')
  assert.ok(response.markdown.includes(evidence.callId))
  await routes.get('/dsh-delegation-first/api/history')(
    { method: 'GET', url: '/dsh-delegation-first/api/history' },
    { writeHead(code) { assert.equal(code, 200) }, end(body) { response = JSON.parse(body) } })
  assert.equal(response.items.length, 2)
  ctx.emit('session/event', childAgents.get(children[1].childId).session, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'AUTH', message: failure } } } })
  outputs[1].resolve({ stopReason: 'error', output: [] })
  let failed
  for (let i = 0; i < 100; i++) {
    failed = await checked('delegation_status')
    if (failed.plan.tasks[0].status === 'failed') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(failed.plan.tasks[0].status, 'failed')
  assert.equal(failed.plan.tasks[0].error, failure)
  assert.ok(sections.some(section => section.text().includes(failure)))
  await routes.get('/dsh-delegation-first/api/state')({ method: 'GET' }, { writeHead() {}, end(body) { response = JSON.parse(body) } })
  assert.equal(response.plans[0].tasks[0].error, failure)
  assert.equal(children.length, 2)
  const cancelled = await cancel('原生契约测试已验证服务错误，明确结束本场景')
  assert.equal(cancelled.status, 'cancelled')
  assert.equal((await checked('delegation_status')).plan.tasks[0].error, failure)
  assert.equal(children.length, 2, 'explicit fixture cleanup must not start a recovery child')

  await checked('delegation_plan', {
    goal: '验证原生 NO_ADAPTER 在派单前返回工具错误',
    tasks: [{
      id: 'stale', title: '模型已被移除', instructions: '只处理测试数据', scope: '隔离环境', outputs: ['fixture'], writes: [],
      complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '常规模型恢复测试，主控核对即可。',
      criteria: ['未启动子任务'], checks: [{ tool: 'read', arguments: {} }],
    }],
  })
  releaseAdapter()
  const blocked = await call('delegation_run')
  assert.equal(blocked.isError, true)
  const current = await checked('delegation_status')
  assert.equal(current.plan.tasks[0].status, 'blocked')
  assert.equal(current.plan.tasks[0].attempts, 0)
  assert.equal(current.plan.tasks[0].childId, null)
  assert.equal(current.plan.tasks[0].issue.retryable, false)
  assert.match(current.plan.tasks[0].issue.details, /no adapter registered for provider "test"/)
  assert.ok(sections.some(section => section.text().includes('配置未更新前不要重试')))
  assert.equal(children.length, 2)
  releaseAdapter = llm.registerAdapter(['test'], new MetadataOnlyAdapter())
  await checked('delegation_run')
  assert.equal(children.length, 3)
  assert.equal((await checked('delegation_status')).plan.tasks[0].attempts, 1)
  await cancel('原生契约测试已验证无效模型恢复，明确结束本场景')

  const savedModels = await saveConfig({ models: { worker: { provider: 'test', model: 'routine' }, reviewer: { provider: 'test', model: 'complex' } } })
  assert.equal(savedModels.status, 200)
  assert.equal(savedModels.payload.reviewerModelPolicy, 'dispatcher-snapshot')
  assert.equal(savedModels.payload.models.reviewer, null)

  const modelCard = (id, complexity) => ({
    id, title: id, instructions: '只检查隔离数据', scope: '本地测试', outputs: ['fixture'], writes: [],
    complexity, complexityReason: '验证角色路由不受复杂度影响',
    reviewPolicy: 'coordinator', reviewReason: '验证模型路由场景，主控核对即可。',
    criteria: ['模型正确'], checks: [{ tool: 'read', arguments: {} }],
  })
  await checked('delegation_plan', { goal: '首个模型请求错配必须在发送前阻止', tasks: [modelCard('mismatch', 'routine'), modelCard('queued', 'routine')] })
  probeMismatch = true
  await checked('delegation_run')
  for (let i = 0; i < 100; i++) {
    const state = await checked('delegation_status')
    if (state.plan.tasks[0].status === 'blocked') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const mismatch = (await checked('delegation_status')).plan
  assert.equal(mismatch.tasks[0].issue.code, 'MODEL_ROUTE_MISMATCH')
  assert.equal(adapterDispatches, 0)
  assert.equal(children.length, 4)
  assert.equal(disposed.get(children[3].childId), 1)
  assert.equal(mismatch.autoDispatch, false)
  probeMismatch = false
  await cancel('原生契约测试已验证模型错配拦截，明确结束本场景')

  await checked('delegation_plan', { goal: '父子模型独立且实际请求可核对', tasks: [modelCard('routine', 'routine'), modelCard('complex', 'complex')] })
  await checked('delegation_run')
  assert.deepEqual(children.slice(-2).map(child => child.request.agentOptions.model), ['routine', 'routine'])
  parent.options.model = 'changed-parent'
  for (const child of children.slice(-2)) {
    for await (const chunk of llm.stream({ ...child.request.agentOptions, sessionId: child.childId, messages: [], signal: child.signal })) {}
  }
  const verified = (await checked('delegation_status')).plan
  assert.deepEqual(verified.tasks.map(task => task.modelRoute.actual.model), ['routine', 'routine'])
  assert.deepEqual(verified.tasks.map(task => task.modelRoute.role), ['worker', 'worker'])
  assert.equal(adapterDispatches, 2)
  await cancel('原生契约测试已验证模型独立路由，明确结束本场景')

  // Scenario: independent review, read-only tool pruning (without run_code conflict), dynamic reviewer delegation_report schema, and acceptance.
  await checked('delegation_plan', {
    goal: '普通执行任务显式独立审查与身份约束',
    tasks: [{
      ...modelCard('audit', 'routine'),
      reviewPolicy: 'independent',
      reviewReason: '改动涉及权限边界，独立审查必须通过。',
    }],
  })
  await checked('delegation_run')
  const worker = children.at(-1), workerIndex = children.length - 1
  assert.equal((await call('delegation_report', { status: 'DONE', summary: '冒领', report: '不能由主控代报' })).isError, true)
  await checked('delegation_report', { status: 'DONE', summary: '交付物已完成', report: '完整报告\n' + '实际证据\n'.repeat(700) }, childAgents.get(worker.childId))
  outputs[workerIndex].resolve({ stopReason: 'completed', output: [] })
  let audited
  for (let i = 0; i < 150; i++) {
    audited = (await checked('delegation_status')).plan
    if (audited.tasks[0].audit?.status === 'running') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const reviewer = children.at(-1), reviewerAgent = childAgents.get(reviewer.childId)
  assert.notEqual(reviewer.childId, worker.childId)
  assert.equal(audited.activationBudget.used, 2)
  assert.equal(reviewer.request.agentOptions.model, 'changed-parent')
  assert.equal(audited.tasks[0].dispatcherModel.model, 'changed-parent')
  assert.equal(audited.tasks[0].audit.modelRoute.source, 'dispatcher')
  assert.equal(worker.request.agentOptions.model, 'routine')
  assert.equal(audited.tasks[0].audit.modelRoute.role, 'reviewer')

  // Contract 1 & 3 & 4 (schema): validate reviewer tools, read-only pruning, no run_code conflict, and dynamic delegation_report required fields.
  const reviewerTools = assertAllVisibleSchemas(reviewerAgent, false)
  const reviewerToolNames = reviewerTools.map(tool => tool.name).sort()
  assert.deepEqual(reviewerToolNames, ['delegation_checkpoint', 'delegation_report', 'glob', 'grep', 'read'])
  for (const denied of ['pwsh', 'edit', 'apply_patch', 'send_message', 'run_code']) {
    assert.ok(!reviewerToolNames.includes(denied), `reviewer must not see ${denied}`)
    assert.equal((await call(denied, {}, reviewerAgent)).isError, true, `reviewer must fail calling ${denied}`)
  }
  for (const filter of restrictCalls.get(reviewer.childId) ?? []) {
    assert.ok(!(filter.deny ?? []).includes('run_code'), 'restrict filter must never name reserved run_code')
    assert.ok(!(filter.allow ?? []).includes('run_code'), 'restrict filter allow must never name reserved run_code')
  }
  const reviewerReportSchema = reviewerTools.find(tool => tool.name === 'delegation_report')?.parameters
  assert.ok(reviewerReportSchema, 'reviewer has dynamic delegation_report tool')
  for (const field of ['specVerdict', 'qualityVerdict', 'issues']) {
    assert.ok(reviewerReportSchema.required?.includes(field), `reviewer delegation_report.parameters.required must include ${field}`)
  }
  await checked('read', {}, reviewerAgent)
  await checked('grep', {}, reviewerAgent)
  await checked('glob', {}, reviewerAgent)

  const auditEvidence = await checked('delegation_verify', { taskId: 'audit', checkIndex: 0 })
  const acceptance = { taskId: 'audit', verdict: 'accept', findings: [{ criterion: 0, finding: '主控实际读取已核对', evidence: [auditEvidence.callId] }] }
  assert.equal((await call('delegation_review', acceptance)).isError, true)
  await checked('delegation_report', { status: 'DONE', summary: '两个结论均通过', report: '已读取实际产物，符合需求与质量要求。', specVerdict: 'pass', qualityVerdict: 'pass', issues: [] }, reviewerAgent)
  outputs.at(-1).resolve({ stopReason: 'completed', output: [] })
  for (let i = 0; i < 150; i++) {
    audited = (await checked('delegation_status')).plan
    if (audited.tasks[0].audit?.status === 'completed') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal((await checked('delegation_review', acceptance)).status, 'accepted')
  assert.equal(disposed.get(worker.childId), 1)
  assert.equal(disposed.get(reviewer.childId), 1)
  assert.match(await readFile(audited.tasks[0].execution.reportPath, 'utf8'), /实际证据/)
  assert.equal((await call('delegation_report', { status: 'DONE', summary: '过期覆盖', report: '拒绝' }, reviewerAgent)).isError, true)

  // Contract 4: 4 consecutive reviewer delegation_report schema/validation failures trigger REPORT_SCHEMA_FAILED circuit breaker (blocked) and preserve latest non-empty audit.report.
  await checked('delegation_plan', {
    goal: '审查者连续4次缺少必填字段校验失败后熔断并保留最近草稿',
    tasks: [{
      ...modelCard('breaker', 'routine'),
      reviewPolicy: 'independent',
      reviewReason: '测试独立审查报告校验熔断机制。',
    }],
  })
  await checked('delegation_run')
  const breakerWorker = children.at(-1), breakerWorkerIndex = children.length - 1
  await checked('delegation_report', { status: 'DONE', summary: '待审查产物', report: '提交待审查正文' }, childAgents.get(breakerWorker.childId))
  outputs[breakerWorkerIndex].resolve({ stopReason: 'completed', output: [] })
  for (let i = 0; i < 150; i++) {
    const planState = (await checked('delegation_status')).plan
    if (planState.tasks[0].audit?.status === 'running') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const breakerReviewer = children.at(-1), breakerReviewerAgent = childAgents.get(breakerReviewer.childId)
  const breakerSchema = getTools(breakerReviewerAgent).find(tool => tool.name === 'delegation_report')?.parameters
  for (const field of ['specVerdict', 'qualityVerdict', 'issues']) {
    assert.ok(breakerSchema.required?.includes(field))
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    const errResult = await call('delegation_report', {
      status: 'DONE',
      summary: `审查草稿摘要-${attempt}`,
      report: `审查非空草稿正文-${attempt}`,
    }, breakerReviewerAgent)
    assert.equal(errResult.isError, true, `attempt ${attempt} missing required verdict fields must fail`)
    assert.equal((await checked('delegation_status')).plan.tasks[0].audit.status, 'running')
  }
  const fourthResult = await call('delegation_report', {
    status: 'DONE',
    summary: '审查草稿摘要-4',
    report: '最近一次非空审查草稿正文-4',
  }, breakerReviewerAgent)
  assert.equal(fourthResult.isError, true, '4th failure must fail and trigger REPORT_SCHEMA_FAILED')
  let blockedDetail
  for (let i = 0; i < 150; i++) {
    blockedDetail = await checked('delegation_status', { taskId: 'breaker', detail: 'full' })
    if (blockedDetail.task.audit?.status === 'blocked') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(blockedDetail.task.audit.status, 'blocked')
  assert.equal(blockedDetail.task.audit.issue?.code, 'REPORT_SCHEMA_FAILED')
  assert.equal(blockedDetail.task.audit.issue?.failures, 4)
  assert.equal(blockedDetail.task.audit.issue?.retryable, false)
  assert.equal(blockedDetail.task.audit.report, '最近一次非空审查草稿正文-4')
  assert.equal(disposed.get(breakerReviewer.childId), 1)
  await cancel('原生契约测试已验证审查者 4 次校验失败熔断与草稿保留，明确结束本场景')

  // Contract 5: ToolBatchExecutionError carrying partial.results with current callId settles real verification result instead of dropping it.
  await checked('delegation_plan', {
    goal: '验证批量执行异常携带 partial.results 时按真实结果落盘结算',
    tasks: [{
      id: 'partial',
      title: '批量异常部分结果结算',
      instructions: '只处理测试数据',
      scope: '隔离环境',
      outputs: ['fixture'],
      writes: [],
      complexity: 'routine',
      reviewPolicy: 'coordinator',
      reviewReason: '常规验证流程，由主控验证验收。',
      criteria: ['携带 partial.results 时验证证据真实落盘'],
      checks: [{ tool: 'pwsh', arguments: { command: "Write-Output 'partial-settlement-ok'", description: 'partial-batch-error' } }],
    }],
  })
  await checked('delegation_run')
  const partialWorker = children.at(-1), partialWorkerIndex = children.length - 1
  await checked('delegation_report', { status: 'DONE', summary: '待部分结算验证', report: '完整交付报告' }, childAgents.get(partialWorker.childId))
  outputs[partialWorkerIndex].resolve({ stopReason: 'completed', output: [] })
  for (let i = 0; i < 150; i++) {
    const planState = (await checked('delegation_status')).plan
    if (planState.tasks[0].status === 'review') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  let capturedCallId = null
  injectPartialBatchError = {
    match: input => input?.calls?.[0]?.name === 'pwsh' && String(input.calls[0].arguments).includes('partial-batch-error'),
    onSettled: settled => { capturedCallId = settled.results?.[0]?.callId ?? null },
  }
  const partialEvidence = await checked('delegation_verify', { taskId: 'partial', checkIndex: 0 })
  assert.ok(capturedCallId, 'ToolBatchExecutionError partial.results contained current callId')
  assert.equal(partialEvidence.callId, capturedCallId)
  assert.equal(partialEvidence.passed, true)
  assert.equal(partialEvidence.exitCode, 0)
  assert.match(partialEvidence.summary, /partial-settlement-ok/)
  const partialStatus = await checked('delegation_status', { taskId: 'partial', detail: 'full' })
  assert.equal(partialStatus.task.checks[0].result.passed, true)
  assert.equal(partialStatus.task.checks[0].result.callId, capturedCallId)
  assert.ok(!getTools(parent).some(tool => tool.name === 'pwsh'), 'strict mask restored after partial batch error settlement')
  const partialReview = await checked('delegation_review', {
    taskId: 'partial',
    verdict: 'accept',
    findings: [{ criterion: 0, finding: 'partial.results 真实结果已落盘并通过验收', evidence: [partialEvidence.callId] }],
  })
  assert.equal(partialReview.status, 'accepted')

  console.log('PASS: structured full reports, child identity, explicit independent review for routine execution, native read-only guards, shared activation budget, acceptance gate and exact-once reviewer cleanup')
  console.log('PASS: installed Cordis + NativeToolRegistry + ToolRuntime + LlmRuntime: all schemas, strict verify gate & external restrict isolation, read-only reviewer pruning without run_code, 4x REPORT_SCHEMA_FAILED circuit breaker with draft preservation, ToolBatchExecutionError partial.results settlement')
} finally {
  await ctx.fiber.dispose()
  while (ctx.fiber.inertia) await ctx.fiber.inertia
  await rm(directory, { recursive: true, force: true })
}
