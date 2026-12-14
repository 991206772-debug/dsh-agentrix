import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-delegation-test-'))
const previous = { home: process.env.DSH_HOME, mode: process.env.DSH_DELEGATION_FIRST }
let homeSequence = 0
beforeEach(() => { process.env.DSH_HOME = path.join(home, 'host-' + ++homeSequence); process.env.DSH_DELEGATION_FIRST = 'auto' })
after(async () => {
  for (const [key, value] of [['DSH_HOME', previous.home], ['DSH_DELEGATION_FIRST', previous.mode]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value
  }
  await rm(home, { recursive: true, force: true })
})

export async function host(mode) {
  if (mode) process.env.DSH_DELEGATION_FIRST = mode
  const listeners = new Map(), routes = new Map(), definitions = new Map(), cleanups = []
  const calls = new Map()
  let guard
  const injections = [], agent = { id: 'root', options: { provider: 'local', model: 'coordinator' }, inject: message => injections.push(message) }
  const sessions = { get: id => ({ header: id === 'worker' ? { origin: 'subagent', parentSession: 'root' } : { title: '便签保存内容丢失排查' } }) }
  const sessionTitle = { get: session => ({ title: session?.header?.title }) }
  const emit = (name, ...args) => { for (const fn of listeners.get(name) ?? []) fn(...args) }
  const ctx = {
    tools: {
      guard(fn) { guard = fn; return () => {} },
      get: name => definitions.get(name) ?? (name === 'subagent' ? {} : undefined),
      schemas: () => ['subagent', 'read', 'grep', 'glob', 'pwsh'].map(name => ({ name })).concat([...definitions.keys()].map(name => ({ name }))),
      register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) },
    },
    get(name) { return { sessions, sessionTitle, agents: { list: () => [], get: id => id === 'root' ? agent : undefined }, webServer: ctx.webServer,
      userQuestions: { async ask({ questions }) { return { answers: [{ id: questions[0].id, selected: ['取消当前计划'] }] } } },
      llm: { async resolveCallConfig(route) {
        if (route.provider === 'retired') throw Object.assign(new Error('no adapter registered for provider "retired"'), { code: 'NO_ADAPTER' })
        return { config: { ...route }, modelInfo: { id: route.model } }
      } } }[name] },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); return () => listeners.get(name).delete(fn) },
    inject(deps, fn) { fn(ctx) },
    effect(fn) { const dispose = fn(); if (dispose) cleanups.push(dispose); return dispose },
  }
  apply(ctx)
  const state = async (sessionId = null) => {
    let body
    await routes.get('/dsh-delegation-first/api/state')({ method: 'GET', ...(sessionId ? { url: '/dsh-delegation-first/api/state?sessionId=' + sessionId } : {}) }, { writeHead() {}, end(text) { body = JSON.parse(text) } })
    return body.sessions.find(row => row.sessionId === 'root')
  }
  let turn = 0
  return {
    ctx, agent, definitions, emit, state, routes, injections,
    decide(reason = '本次范围已明确，主控直接完成后核对实际产物和验证结果。', relation = 'new') {
      return definitions.get('delegation_decide').execute({ relation, mode: 'direct', reason }, { agent, callId: 'decide-direct', signal: new AbortController().signal })
    },
    async stopping(signal = new AbortController().signal, who = agent) {
      for (const fn of listeners.get('agent/turn-stopping') ?? []) await fn({ agent: who, signal })
    },
    turn(text, messageId = String(++turn)) {
      emit('session/event', { id: 'root' }, { type: 'agent/inbox/spliced', data: { inserted: [{ id: messageId, source: { kind: 'user' }, content: [{ type: 'text', text }] }] } })
      emit('session/event', { id: 'root' }, { type: 'turn/start', data: { turn } })
    },
    call(name, id = 'call', who = agent, args = {}, signal = new AbortController().signal) {
      const exec = { name, callId: id, agent: who, arguments: args, signal }
      calls.set(id, exec)
      return guard(exec)
    },
    async post(id, message, isError = true) {
      const hooks = [...(listeners.get('tools/post-execute') ?? [])]
      const result = { isError, ...(isError ? { error: { message } } : {}), content: [{ type: 'text', text: (isError ? 'Error: ' : '') + message }] }
      const run = index => index < hooks.length ? hooks[index](calls.get(id), result, () => run(index + 1)) : { kind: 'accept' }
      return run(0)
    },
    stream(request, next) {
      const hooks = [...(listeners.get('llm/stream') ?? [])]
      const run = index => index < hooks.length ? hooks[index](request, () => run(index + 1)) : next()
      return run(0)
    },
    result(name, result, id = 'call') { emit('tools/result', { name, callId: id, agent }, result) },
    async request(method, body, headers = {}, input) {
      let status, payload
      await routes.get('/dsh-delegation-first/api/config')({ method, headers: { host: 'localhost:4321', 'content-type': 'application/json', ...headers },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) }, ...input },
        { writeHead(code) { status = code }, end(text) { payload = JSON.parse(text) } })
      return { status, payload }
    },
    async close() { for (const fn of cleanups.reverse()) await fn() },
  }
}

const complex = '1. 重构所有模块并且迁移数据\n2. 批量修复接口同时补充测试套件'

test('strict delegates every business tool, keeps coordinator controls and never restricts native children', async () => {
  const h = await host('strict'); await h.state(); h.turn('查清网页和文件中的问题')
  try {
    for (const name of ['read', 'grep', 'glob', 'web_fetch', 'web_search', 'mcp_business_query', 'edit', 'pwsh', 'delegation_execute']) {
      assert.match(h.call(name), /严格模式[\s\S]*委派/, name)
      assert.equal(h.call(name, 'child-' + name, { id: 'worker' }), undefined, name + ' stays usable by a native child')
    }
    for (const name of ['delegation_plan', 'delegation_status', 'delegation_control', 'delegation_inspect', 'delegation_note']) {
      assert.equal(h.call(name), undefined, name)
    }
    assert.match(h.call('read', 'delegation-check-forged'), /严格模式/, 'a forged verification call ID is not a permit')
    await assert.rejects(h.definitions.get('delegation_execute').execute({}, { agent: h.agent }), /严格模式/, 'the handler also rejects direct invocation')
    h.ctx.tools.get = () => undefined
    h.ctx.tools.schemas = () => []
    assert.match(h.call('web_fetch'), /严格模式[\s\S]*委派/, 'missing delegation must not silently allow direct work')
    assert.equal((await h.state()).turnStats.direct, 0)
  } finally { await h.close() }
})

test('switching to strict invalidates old direct permission without rewriting history or forcing plain chat', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  const h = await host(); await h.state(); h.turn('根据现有上下文解释方案')
  try {
    await h.decide()
    const before = (await h.state()).decision
    assert.equal((await h.request('POST', { mode: 'strict' })).status, 200)
    const strict = await h.state()
    assert.deepEqual(strict.decision, before)
    assert.equal(strict.decisionCurrent, false)
    await assert.rejects(h.decide('主控读取后直接完成。', 'update'), /严格模式[\s\S]*delegate/)
    assert.deepEqual((await h.state()).decision, before)
    await h.stopping()
    assert.equal(h.injections.length, 0, 'plain chat does not create a worker or another model turn')
    assert.equal((await h.request('POST', { mode: 'auto' })).status, 200)
    assert.equal((await h.state()).decisionCurrent, true)
    assert.equal(h.call('read'), undefined)
  } finally { await h.close() }
})

test('strict tool visibility and prompt agree, and switching modes releases only its own restrictions', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  const h = await host(); await h.state()
  const sections = [], denied = new Set()
  const tools = ['read', 'grep', 'glob', 'pwsh', 'web_fetch', 'mcp_business_query', 'subagent', ...h.definitions.keys()].map(name => ({ name }))
  const service = h.ctx.get
  h.ctx.get = name => name === 'agents' ? { list: () => [h.agent], get: id => id === h.agent.id ? h.agent : undefined } : service(name)
  h.ctx.tools.view = () => ({ restrictableNames: tools.map(tool => tool.name) })
  h.ctx.tools.schemas = () => tools.filter(tool => !denied.has(tool.name))
  h.agent.ctx = { tools: { restrict({ deny }) { deny.forEach(name => denied.add(name)); return () => deny.forEach(name => denied.delete(name)) } },
    systemPrompt: { section(value) { sections.push(value); return () => {} } } }
  try {
    h.emit('agent/created', { agent: h.agent })
    assert.equal((await h.request('POST', { mode: 'strict' })).status, 200)
    for (const name of ['read', 'grep', 'glob', 'pwsh', 'web_fetch', 'mcp_business_query', 'delegation_execute']) assert.ok(denied.has(name), name)
    for (const name of ['delegation_plan', 'delegation_inspect', 'delegation_verify']) assert.ok(!denied.has(name), name)
    const request = Object.freeze({ sessionId: 'root', tools: Object.freeze(h.ctx.tools.schemas(h.agent)) })
    h.stream(request, () => request.tools)
    const prompt = sections.map(section => section.text()).join('\n')
    assert.match(prompt, /严格模式[\s\S]*工具任务[\s\S]*委派/)
    assert.doesNotMatch(prompt, /先读；auto|直接执行先记录 direct/)
    assert.equal((await h.request('POST', { mode: 'fixed', threshold: 2 })).status, 200)
    for (const name of ['read', 'pwsh', 'web_fetch', 'delegation_execute']) assert.ok(!denied.has(name), name)
    assert.equal(h.call('web_fetch'), undefined)
    assert.equal((await h.request('POST', { mode: 'off' })).status, 200)
    assert.equal(denied.size, 0)
  } finally { await h.close() }
})

test('strict state separates completed unregistered history from current pending input and never exposes direct work', async () => {
  const h = await host('strict'); await h.state()
  try {
    for (let i = 0; i < 43; i++) {
      h.turn('以前已回复的聊天 ' + i, 'history-' + i)
      h.emit('session/event', { id: 'root' }, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } })
      h.emit('session/event', { id: 'root' }, { type: 'turn/end', data: { turn: i + 1, reason: { kind: 'completed' } } })
    }
    h.turn('开始委派核对当前文件', 'current-input')
    await h.definitions.get('delegation_decide').execute({ relation: 'new', messageId: 'current-input', mode: 'delegate', reason: '当前核对工作交执行者。' }, { agent: h.agent })
    const state = await h.state()
    assert.equal(state.decisionCurrent, true)
    assert.deepEqual(state.pendingMessages, [])
    assert.equal(state.historicalMessages.length, 43)
    assert.ok(state.historicalMessages.every(message => !message.resolution))
    const status = await h.definitions.get('delegation_status').execute({}, { agent: h.agent })
    assert.equal(status.context.historicalMessageCount, 43)
    assert.equal(status.nextAction.type, 'handle_request')
    assert.match(h.call('edit'), /严格模式/)
    h.turn('补充当前需求', 'extra-current')
    assert.equal((await h.state()).decisionCurrent, false)
    assert.deepEqual((await h.state()).pendingMessages.map(message => message.messageId), ['extra-current'])
  } finally { await h.close() }
})

test('host state distinguishes configured authorization from provider validation and native discovery stays separate', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  const h = await host(); await h.state()
  try {
    h.agent.session = { header: {}, snapshotEvents: () => [] }
    assert.equal((await h.request('POST', { models: { worker: { provider: 'local', model: 'worker' } } })).status, 200)
    h.turn('检查配置模型')
    const state = await h.state()
    assert.equal(state.modelRouting.requested.model, 'worker')
    assert.equal(state.modelRouting.authorization.source, 'agentrix-config')
    assert.equal(state.modelRouting.validation, 'not-checked')
    const checked = await h.definitions.get('delegation_models').execute({}, { agent: h.agent, signal: new AbortController().signal })
    assert.equal(checked.passed, true)
    assert.equal(checked.actual, null)
    assert.match(h.call('list_subagent_models'), /delegation_models/)
    await h.request('POST', { mode: 'off' })
    assert.equal(h.call('list_subagent_models'), undefined)
  } finally { await h.close() }
})

test('a new direct request can write unrelated files while the previous plan keeps its deliverables protected', async () => {
  const h = await host(); await h.state()
  try {
    h.turn('生成原需求产物', 'old-demand')
    await h.definitions.get('delegation_plan').execute({ goal: '生成原需求产物', relation: 'new', decisionReason: '原任务交给执行模型。',
      tasks: [{ id: 'old', title: '原任务', instructions: '生成 old.js', scope: 'old.js', outputs: ['old.js'], writes: ['old.js'],
        complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '常规文件生成由主控验收', criteria: ['文件存在'], checks: [{ tool: 'read', arguments: { file_path: 'old.js' } }] }] }, { agent: h.agent, callId: 'plan-old' })
    h.turn('另外修改独立便签', 'new-demand')
    await h.decide('新需求仅修改另一份便签，主控直接处理。', 'new')
    assert.equal(h.call('write', 'new-write', h.agent, { file_path: 'new-note.md' }), undefined)
    assert.match(h.call('edit', 'overlapping-write', h.agent, { file_path: 'old.js' }), /原需求|另一项需求/)
    h.result('write', { isError: true, content: [{ type: 'text', text: 'new-note.md write failed' }] }, 'new-write')
    await h.stopping()
    assert.ok(h.injections.some(message => message.source.kind === 'delegation-direct-recovery'), 'the new request retains direct-write recovery')
    assert.equal(h.injections.filter(message => message.source.kind === 'delegation-recovery').length, 0, 'finishing the new request must not force recovery of the previous plan')
    const result = await new Promise(resolve => h.routes.get('/dsh-delegation-first/api/state')({ method: 'GET', url: '/dsh-delegation-first/api/state?sessionId=root' },
      { writeHead() {}, end(text) { resolve(JSON.parse(text)) } }))
    assert.equal(result.plans[0].source.messageId, 'old-demand')
    assert.equal(result.plans[0].tasks[0].status, 'queued')
    assert.equal(result.sessions[0].source.messageId, 'new-demand')
  } finally { await h.close() }
})

test('host guards and request tools share managed coordination policy, including denied writes', async () => {
  const h = await host(); await h.state()
  const tools = ['read', 'list_agents', 'team_task_list', 'team_task_create', 'team_task_update', 'wait_agent', 'send_message'].map(name => ({ name }))
  let denied = new Set()
  h.ctx.tools.view = () => ({ restrictableNames: new Set(tools.map(tool => tool.name)) })
  h.agent.ctx = { tools: { restrict({ deny }) { denied = new Set(deny); return () => { denied.clear() } } } }
  try {
    h.turn('开发独立接口调试工具')
    await h.definitions.get('delegation_plan').execute({ goal: '交付可验证的独立工具', relation: 'new', decisionReason: '实现交给执行模型，主控检查交付物。',
      tasks: [{ id: 'a', title: '实现页面', instructions: '只修改工具文件', scope: '隔离工具', outputs: ['tool.html'], writes: ['tool.html'],
        dependsOn: [], complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '独立工具文件由主控检查验收', criteria: ['文件可读取'], checks: [{ tool: 'read', arguments: { file_path: 'tool.html' } }] }] },
    { agent: h.agent, callId: 'plan-coordination' })
    assert.deepEqual([...denied], ['send_message', 'team_task_create', 'team_task_update', 'wait_agent'])
    const request = Object.freeze({ sessionId: 'root', provider: 'local', model: 'coordinator', tools: Object.freeze(tools.filter(tool => !denied.has(tool.name))) })
    let dispatched
    h.stream(request, () => { dispatched = request.tools })
    assert.deepEqual(dispatched.map(tool => tool.name), ['read', 'list_agents', 'team_task_list'])
    assert.equal(tools.length, 7, 'scoped restrictions do not mutate the host tool registry')
    assert.match(h.call('send_message', 'wrong-message-channel', h.agent, { target: 'a', message: '补充原任务' }), /delegation_control[\s\S]*steer/)
    assert.match(h.call('team_task_update', 'board-complete', h.agent, { action: 'complete' }), /Agentrix/)
    assert.match(h.call('write', 'denied-write', h.agent, { file_path: 'tool.html' }), /尚未验收/)
    const response = await new Promise(resolve => h.routes.get('/dsh-delegation-first/api/state')({ method: 'GET', url: '/dsh-delegation-first/api/state?sessionId=root' },
      { writeHead() {}, end(text) { resolve(JSON.parse(text)) } }))
    assert.equal(response.coordinationPolicyVersion, 7)
    assert.equal(response.plans[0].coordinationIssue.callId, 'denied-write')
    assert.equal(response.plans[0].completion, null)
    assert.equal(h.call('team_task_list'), undefined)
    assert.equal(h.call('team_task_create', 'unrelated', { id: 'other' }), undefined)
  } finally { await h.close() }
})

test('native messaging remains available outside a managed plan and returns after off or cancellation', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  const h = await host(); await h.state()
  const tools = ['read', 'send_message'].map(name => ({ name }))
  let denied = new Set()
  const service = h.ctx.get
  h.ctx.get = name => name === 'agents' ? { list: () => [h.agent], get: id => id === h.agent.id ? h.agent : undefined } : service(name)
  h.ctx.tools.view = () => ({ restrictableNames: new Set(tools.map(tool => tool.name)) })
  h.agent.ctx = { tools: { restrict({ deny }) { denied = new Set(deny); return () => { denied.clear() } } } }
  const message = () => h.call('send_message', 'native-message', h.agent, { target: 'real-native-peer', message: '沟通原生任务' })
  try {
    assert.equal(message(), undefined, 'no managed plan must not disable native messaging')
    h.turn('委派核对文件')
    await h.definitions.get('delegation_plan').execute({ goal: '核对文件', relation: 'new', decisionReason: '执行者核对，主控验收。',
      tasks: [{ id: 'a', title: '核对文件', instructions: '读取 fixture.txt', scope: 'fixture.txt', outputs: ['fixture.txt'], writes: [],
        complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '只读核对由主控验收', criteria: ['文件存在'], checks: [{ tool: 'read', arguments: { file_path: 'fixture.txt' } }] }] },
    { agent: h.agent, callId: 'messaging-plan' })
    assert.ok(denied.has('send_message'))
    assert.match(message(), /delegation_control[\s\S]*steer/)
    assert.equal(h.call('send_message', 'unmanaged-native-child', { id: 'worker' }, { target: 'real-native-peer', message: '原生沟通' }), undefined,
      'a native child outside the managed executor roster keeps its messaging contract')
    assert.equal((await h.request('POST', { mode: 'off' })).status, 200)
    assert.equal(message(), undefined)
    assert.ok(!denied.has('send_message'), 'turning the plugin off releases agent-scoped restrictions')
    assert.equal((await h.request('POST', { mode: 'auto' })).status, 200)
    assert.ok(denied.has('send_message'))
    h.turn('取消当前计划', 'cancel-messaging-plan')
    await h.definitions.get('delegation_cancel').execute({ reason: '用户取消当前计划', messageId: 'cancel-messaging-plan' },
      { agent: h.agent, callId: 'cancel-messaging-plan', signal: new AbortController().signal })
    assert.equal(message(), undefined)
    assert.ok(!denied.has('send_message'), 'cancelled plans release native messaging')
  } finally { await h.close() }
})

test('the initial coordinator prompt exposes current native check parameter requirements', async () => {
  const h = await host(); await h.state()
  const sections = []
  let readRequired = 'file_path'
  h.ctx.tools.schemas = () => [
    { name: 'read', parameters: { type: 'object', properties: { [readRequired]: { type: 'string' } }, required: [readRequired] } },
    { name: 'pwsh', parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command', 'description'] } },
    ...[...h.definitions.keys()].map(name => ({ name })),
  ]
  h.agent.ctx = { systemPrompt: { section(value) { sections.push(value); return () => {} } } }
  try {
    h.emit('agent/created', { agent: h.agent })
    h.turn('请委派核对实际文件')
    const prompt = () => sections.map(section => typeof section.text === 'function' ? section.text() : section.text).join('\n')
    assert.match(prompt(), /read[\s\S]*file_path/)
    assert.match(prompt(), /pwsh[\s\S]*command/)
    assert.match(prompt(), /pwsh[\s\S]*description/)
    readRequired = 'current_file_path'
    assert.match(prompt(), /current_file_path/, 'requirements must come from the current host schema rather than fixed read/pwsh examples')
    assert.equal((await h.state()).source, null, 'publishing tool guidance does not create or classify a plan')
  } finally { await h.close() }
})

test('managed messaging guidance follows native Team identity and disappears after cancellation', async () => {
  const h = await host(); await h.state()
  const contexts = []
  h.agent.ctx = { systemPrompt: {
    section() { return () => {} },
    getContextOrder(name) { assert.equal(name, 'TEAM_IDENTITY'); return 60 },
    context(value) { contexts.push(value); return () => {} },
  } }
  try {
    h.emit('agent/created', { agent: h.agent })
    const guidance = contexts.find(context => context.name === 'dsh-delegation-first:coordination')
    assert.ok(guidance)
    assert.equal(guidance.required, true)
    assert.ok(guidance.order > 60, 'the current managed contract is presented after native Team identity')
    assert.equal(guidance.text(), '')
    h.turn('委派只读调研')
    await h.definitions.get('delegation_plan').execute({ goal: '调研文件', relation: 'new', decisionReason: '执行者调研并提交报告。',
      tasks: [{ id: 'research', title: '调研文件', instructions: '读取 fixture.txt', scope: 'fixture.txt', outputs: ['fixture.txt'], writes: [],
        complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '只读调研由主控核对验收', criteria: ['事实准确'], checks: [{ tool: 'read', arguments: { file_path: 'fixture.txt' } }] }] },
    { agent: h.agent, callId: 'messaging-guidance-plan' })
    assert.match(guidance.text(), /delegation_control[\s\S]*steer/)
    assert.match(guidance.text(), /send_message/)
    h.turn('取消当前计划', 'cancel-messaging-guidance')
    await h.definitions.get('delegation_cancel').execute({ reason: '用户取消当前计划', messageId: 'cancel-messaging-guidance' },
      { agent: h.agent, callId: 'cancel-messaging-guidance', signal: new AbortController().signal })
    assert.equal(guidance.text(), '', 'completed managed coordination must not replace future native Team messaging guidance')
  } finally { await h.close() }
})

test('the coordinator classifies message relationships without prefix or length guesses', async () => {
  const h = await host(); await h.state()
  const decide = args => h.definitions.get('delegation_decide').execute(args,
    { agent: h.agent, callId: 'classify', signal: new AbortController().signal })
  try {
    h.turn('修复页面标题')
    assert.equal((await h.state()).source, null, 'a received message is not yet an assigned request')
    await decide({ relation: 'new', mode: 'direct', reason: '仅一处标题，修改后读取核对。' })
    const first = (await h.state()).decision
    h.turn('继续完善这个任务')
    assert.equal((await h.state()).source.messageId, '1')
    assert.equal((await h.state()).pendingMessages[0].messageId, '2')
    await decide({ relation: 'continue' })
    assert.deepEqual((await h.state()).decision, first)
    assert.equal(h.call('edit'), undefined)
    h.turn('另外开一个新任务：排查数据库慢查询')
    assert.equal((await h.state()).source.messageId, '1', 'prefixes cannot silently assign or switch requests')
    await decide({ relation: 'new', mode: 'direct', reason: '先读取查询与执行计划，定位后再决定是否委派。' })
    assert.equal((await h.state()).source.messageId, '3')
    const next = (await h.state()).decision
    h.turn('现在进度怎么样')
    await decide({ relation: 'question' })
    assert.deepEqual((await h.state()).decision, next)
    assert.equal((await h.state()).messageResolution.relation, 'question')
    assert.equal((await h.state()).route, null)
    assert.equal((await h.state()).difficulty, null)
  } finally { await h.close() }
})

test('usage before classification stays unassigned, survives reload and follows the model-confirmed request', async () => {
  let h = await host(); await h.state()
  const decide = args => h.definitions.get('delegation_decide').execute(args, { agent: h.agent, callId: 'decide', signal: new AbortController().signal })
  const usage = async () => {
    let body
    await h.routes.get('/dsh-delegation-first/api/state')({ method: 'GET', url: '/dsh-delegation-first/api/state?sessionId=root' }, { writeHead() {}, end(text) { body = JSON.parse(text) } })
    return body.requestUsage[0]
  }
  const event = (seq, tokens) => {
    h.emit('llm/stream', { sessionId: 'root', provider: 'local', model: 'coordinator' }, () => {})
    h.emit('session/event', { id: 'root' }, { type: 'assistant/message', seq, data: { usage: { inputTokens: tokens, outputTokens: 5 } } })
  }
  try {
    h.turn('修复标题'); event(1, 100)
    assert.equal(await usage(), undefined)
    await h.close(); h = await host(); await h.state('root')
    await decide({ relation: 'new', mode: 'direct', reason: '定位标题后修改并验证。' })
    assert.equal((await usage()).roles[0].inputTokens, 100)
    h.turn('进度如何', '2'); event(2, 20)
    assert.equal((await usage()).roles[0].inputTokens, 100)
    await decide({ relation: 'question' })
    assert.equal((await usage()).roles[0].inputTokens, 120)
    h.turn('另外做一个新需求', '3'); event(3, 200)
    await decide({ relation: 'new', mode: 'direct', reason: '先读取新需求涉及文件，再执行和核对。' })
    assert.equal((await usage()).requestId, '3')
    assert.equal((await usage()).roles[0].inputTokens, 200)
    assert.equal((await usage()).roles[0].requests, 1)
  } finally { await h.close() }
})

test('multiple pending messages require an actual message id rather than silently choosing the latest', async () => {
  const h = await host(); await h.state(); h.turn('修复接口'); h.turn('可以开始')
  const decide = args => h.definitions.get('delegation_decide').execute(args, { agent: h.agent })
  try {
    await assert.rejects(decide({ relation: 'new', mode: 'direct', reason: '读取接口后修复并验证。' }), /messageId/)
    await decide({ messageId: '1', relation: 'new', mode: 'direct', reason: '读取接口后修复并验证。' })
    assert.equal((await h.state()).source.messageId, '1')
    await decide({ messageId: '2', relation: 'continue' })
    assert.equal((await h.state()).decisionCurrent, true)
  } finally { await h.close() }
})

test('state separates the latest real user message from the original request and decision', async () => {
  const h = await host(); await h.state()
  try {
    h.turn('先评审，不改代码', 'review'); await h.decide('只读评审，不写代码。')
    h.turn('选择 B，开始实施', 'implement')
    let row = await h.state()
    assert.equal(row.latestMessage?.messageId, 'implement')
    assert.equal(row.latestMessage.text, '选择 B，开始实施')
    assert.ok(Number.isFinite(row.latestMessage.at))
    assert.equal(row.source.messageId, 'review')
    assert.equal(row.decisionCurrent, false)
    await h.decide('开始修改并验证原方案。', 'continue')
    row = await h.state()
    assert.equal(row.latestMessage.messageId, 'implement')
    assert.equal(row.messageResolution.reason, '开始修改并验证原方案。')
    assert.equal(row.decision.reason, '只读评审，不写代码。', 'display changes must not rewrite historical decisions')
  } finally { await h.close() }
})

test('state events notify only the changed session at input, tool and model boundaries and release connections', async () => {
  const h = await host(); await h.state()
  const open = async sessionId => {
    const response = new EventEmitter()
    response.chunks = []; response.ends = 0
    response.writeHead = (status, headers) => { response.status = status; response.headers = headers }
    response.write = chunk => { response.chunks.push(chunk); return true }
    response.end = () => { response.ends++; response.emit('close') }
    const handler = h.routes.get('/dsh-delegation-first/api/events')
    assert.equal(typeof handler, 'function', 'a session-scoped live event route must be registered')
    await handler({ method: 'GET', url: '/dsh-delegation-first/api/events?sessionId=' + sessionId }, response)
    return response
  }
  const wait = () => new Promise(resolve => setTimeout(resolve, 60))
  const changes = response => response.chunks.filter(chunk => chunk.startsWith('data:')).length
  let root, other
  try {
    root = await open('root'); other = await open('other')
    assert.equal(root.status, 200)
    assert.match(root.headers['content-type'], /text\/event-stream/)
    h.turn('运行长命令', 'new-input'); await wait()
    assert.equal(changes(root), 1, 'input and turn-start changes are coalesced')
    assert.equal(changes(other), 0)
    await h.decide(); await wait()
    assert.equal(changes(root), 2)
    h.call('pwsh', 'long-command', h.agent, { command: 'node long-check.mjs' }); await wait()
    assert.equal(changes(root), 3)
    assert.equal((await h.state()).execution.activity.kind, 'tool')
    await wait()
    assert.equal((await h.state()).execution.activity.kind, 'tool', 'quiet tools remain active until their actual result')
    h.result('pwsh', { isError: false, content: [] }, 'long-command'); await wait()
    assert.equal(changes(root), 4)
    const stream = h.stream({ sessionId: 'root', provider: 'local', model: 'coordinator' }, async function* () {
      yield { type: 'block-start' }; yield { type: 'block-delta' }; yield { type: 'block-delta' }
    })
    await wait()
    assert.equal((await h.state()).execution.activity.kind, 'waiting_model_response')
    for await (const chunk of stream) {}
    await wait()
    assert.equal((await h.state()).execution.activity.kind, 'model')
    assert.equal(changes(root), 6, 'token chunks must not each trigger a refresh')
    assert.doesNotMatch(root.chunks.join(''), /运行长命令|long-check|coordinator/, 'notifications contain no task text or credentials')
    root.emit('close')
    h.turn('连接关闭后的消息'); await wait()
    assert.equal(changes(root), 6)
    await h.close()
    assert.equal(other.ends, 1, 'plugin teardown closes its open SSE responses')
  } finally { root?.emit('close'); other?.emit('close'); await h.close() }
})

test('a new plan must bind the actual request before it is saved, with inline confirmation supported', async () => {
  const h = await host(); await h.state(); h.turn('核对指定文件')
  const args = { goal: '核对文件', tasks: [{ id: 'check', title: '核对文件', instructions: '读取指定文件', scope: '仅当前文件', outputs: ['fixture.txt'], writes: [], complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '只读检查由主控验收', criteria: ['文件存在'], checks: [{ tool: 'read', arguments: { path: 'fixture.txt' } }] }] }
  const execute = values => h.definitions.get('delegation_plan').execute(values, { agent: h.agent })
  try {
    await assert.rejects(execute(args), /关联/)
    const result = await execute({ ...args, relation: 'new', decisionReason: '执行者核对文件，主控验证和验收。' })
    assert.equal(result.plan.source.messageId, '1')
    assert.equal(result.plan.decision.requestId, '1')
  } finally { await h.close() }
})

test('auto permits native direct work without a recorded decision and never invents a reason or an extra model turn', async () => {
  const h = await host(); await h.state(); h.turn('只修改已定位的一处文案')
  try {
    assert.equal(h.call('read', 'read'), undefined)
    assert.equal(h.call('pwsh', 'inspect', h.agent, { command: 'Get-ChildItem' }), undefined)
    assert.equal(h.call('edit', 'edit', h.agent, { file_path: 'note.md' }), undefined)
    assert.equal(h.call('pwsh', 'verify', h.agent, { command: 'node --check sample.js' }), undefined)
    await h.stopping()
    const state = await h.state()
    assert.equal(state.decision, null)
    assert.equal(state.turnStats.denied, 0)
    assert.equal(state.execution.toolCalls, 4)
    assert.equal(h.injections.length, 0)
    assert.match(h.call('subagent'), /delegation_plan/, 'native dispatch cannot bypass configured child models')
  } finally { await h.close() }
})

test('auto returns a one-time registration reminder with the original tool result and retains real pending messages', async () => {
  let h = await host(); await h.state(); h.turn('先评审页面', 'review')
  try {
    await h.decide('只读评审页面，由主控直接核对。')
    const original = (await h.state()).decision
    for (let i = 1; i <= 27; i++) h.turn('补充要求 ' + i, 'supplement-' + i)
    assert.equal(h.call('edit', 'edit-without-registration'), undefined)
    const result = await h.post('edit-without-registration', 'Updated fixture.js', false)
    assert.equal(result.kind, 'accept')
    assert.equal(result.additionalContexts?.length, 1)
    assert.match(result.additionalContexts[0].content[0].text, /supplement-1[\s\S]*supplement-27/)
    assert.match(result.additionalContexts[0].content[0].text, /delegation_decide/)
    assert.doesNotMatch(result.additionalContexts[0].content[0].text, /刚才的 edit 未执行/)
    assert.deepEqual((await h.state()).decision, original, 'a reminder must not invent a new choice or reason')
    assert.equal((await h.state()).pendingMessages.length, 27, 'only the coordinator may classify messages')
    assert.equal(h.injections.length, 0, 'use the existing tool step without waking another model turn')
    assert.equal(h.call('pwsh', 'verify-without-registration'), undefined)
    assert.equal((await h.post('verify-without-registration', 'Verified fixture.js', false)).additionalContexts, undefined)
    await h.close(); h = await host(); await h.state('root')
    assert.equal(h.call('edit', 'edit-after-reload'), undefined)
    assert.equal((await h.post('edit-after-reload', 'Updated fixture.js', false)).additionalContexts, undefined, 'reload preserves the reminder limit')
    h.turn('再补一项要求', 'supplement-28')
    assert.equal(h.call('read', 'read-new-supplement'), undefined)
    assert.equal((await h.post('read-new-supplement', 'fixture content', false)).additionalContexts, undefined, 'read-only discovery tools stay quiet in auto mode')
    assert.equal(h.call('glob', 'glob-new-supplement'), undefined)
    assert.equal((await h.post('glob-new-supplement', 'fixture.js', false)).additionalContexts, undefined)
    assert.equal(h.call('grep', 'grep-new-supplement'), undefined)
    assert.equal((await h.post('grep-new-supplement', 'match', false)).additionalContexts, undefined)
    assert.equal(h.call('edit', 'edit-new-supplement'), undefined)
    const afterSupplement = await h.post('edit-new-supplement', 'Updated fixture.js', false)
    assert.equal(afterSupplement.additionalContexts?.length, 1)
    assert.match(afterSupplement.additionalContexts[0].content[0].text, /supplement-28/)
  } finally { await h.close() }
})

test('auto registration reminders leave plain answers, read-only tools, worker calls, cancellation and off mode alone', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  const h = await host(); await h.state(); h.turn('普通提问', 'question')
  try {
    await h.stopping()
    assert.equal(h.injections.length, 0)
    h.call('read', 'coordinator-read')
    assert.equal((await h.post('coordinator-read', 'fixture content', false)).additionalContexts, undefined)
    h.call('glob', 'coordinator-glob')
    assert.equal((await h.post('coordinator-glob', 'index.js', false)).additionalContexts, undefined)
    h.call('edit', 'worker-edit', { id: 'worker' })
    assert.equal((await h.post('worker-edit', 'Updated fixture.js', false)).additionalContexts, undefined)
    const abort = new AbortController(); abort.abort()
    h.call('edit', 'cancelled-edit', h.agent, {}, abort.signal)
    assert.equal((await h.post('cancelled-edit', 'Updated fixture.js', false)).additionalContexts, undefined)
    assert.equal((await h.request('POST', { mode: 'off' })).status, 200)
    h.call('edit', 'off-edit')
    assert.equal((await h.post('off-edit', 'Updated fixture.js', false)).additionalContexts, undefined)
    assert.equal((await h.state()).pendingMessages.length, 1)
  } finally { await h.close() }
})

test('single pending message guidance omits messageId while multi-message guidance keeps every messageId', async () => {
  const h = await host(); await h.state()
  const sections = []
  h.agent.ctx = {
    tools: { restrict() { return () => {} } },
    systemPrompt: { section(value) { sections.push(value); return () => {} } },
  }
  try {
    h.emit('agent/created', { agent: h.agent })
    h.turn('继续收尾验收', '41f98b67-cb04-4ab2-bad3-3d5f2c6ae96a')
    const singlePrompt = sections.map(section => section.text()).join('\n')
    assert.match(singlePrompt, /待关联用户消息.*继续收尾验收/)
    assert.match(singlePrompt, /可省略 messageId/)
    assert.doesNotMatch(singlePrompt, /41f98b67-cb04-4ab2-bad3-3d5f2c6ae96a/)
    assert.equal(h.call('edit', 'single-edit'), undefined)
    const reminder = await h.post('single-edit', 'Updated fixture.js', false)
    assert.equal(reminder.additionalContexts?.length, 1)
    const reminderText = reminder.additionalContexts[0].content[0].text
    assert.match(reminderText, /继续收尾验收/)
    assert.match(reminderText, /单条消息可省略 messageId/)
    assert.doesNotMatch(reminderText, /41f98b67-cb04-4ab2-bad3-3d5f2c6ae96a/)
    await h.definitions.get('delegation_decide').execute({ relation: 'new', mode: 'direct', reason: '单条消息省略 messageId 也可正常绑定。' }, { agent: h.agent })
    assert.equal((await h.state()).pendingMessages.length, 0)
    assert.equal((await h.state()).source.messageId, '41f98b67-cb04-4ab2-bad3-3d5f2c6ae96a')

    h.turn('第一条补充', 'msg-multi-1')
    h.turn('第二条补充', 'msg-multi-2')
    const multiPrompt = sections.map(section => section.text()).join('\n')
    assert.match(multiPrompt, /msg-multi-1[\s\S]*msg-multi-2/)
  } finally { await h.close() }
})

test('managed shell feedback names native reading and supplement tools without rejecting the user adjustment', async () => {
  const h = await host(); await h.state(); h.turn('按设计实现页面')
  try {
    await h.definitions.get('delegation_plan').execute({ goal: '实现页面', decisionReason: '执行者实现页面，主控核对。',
      tasks: [{ id: 'ui', title: '实现页面', instructions: '仅改 client.js', scope: 'client.js', outputs: ['client.js'], writes: ['client.js'],
        complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '页面修改由主控核对验收', criteria: ['页面正确'], checks: [{ tool: 'read', arguments: { file_path: 'client.js' } }] }] }, { agent: h.agent })
    h.turn('补充：折叠任务卡并修正对齐', 'supplement-ui')
    const denial = h.call('pwsh', 'css-query', h.agent, { command: 'Select-String -Path client.js -Pattern alignment' })
    assert.match(denial, /read\/grep\/glob/)
    assert.match(denial, /delegation_control.*steer/)
    assert.match(denial, /读取.*允许/)
    assert.equal(h.call('read', 'read-css', h.agent, { file_path: 'client.js' }), undefined)
    assert.equal(h.call('grep', 'grep-css', h.agent, { path: 'client.js', pattern: 'alignment' }), undefined)
    assert.equal(h.call('glob', 'find-css', h.agent, { pattern: '*.js' }), undefined)
    const state = await h.state()
    assert.equal(state.pendingMessages[0].messageId, 'supplement-ui')
    let snapshot
    await h.routes.get('/dsh-delegation-first/api/state')({ method: 'GET', url: '/dsh-delegation-first/api/state?sessionId=root' },
      { writeHead() {}, end(text) { snapshot = JSON.parse(text) } })
    assert.match(snapshot.plans[0].coordinationIssue.nextAction, /read\/grep\/glob/)
    assert.match(snapshot.plans[0].coordinationIssue.nextAction, /delegation_control.*steer/)
    assert.match(h.call('edit', 'overlap', h.agent, { file_path: 'client.js' }), /重叠/)
  } finally { await h.close() }
})

test('managed work protects its declared files without blocking unrelated direct edits', async () => {
  const h = await host(); await h.state(); h.turn('实现当前功能')
  try {
    await h.definitions.get('delegation_plan').execute({ goal: '实现功能', decisionReason: '执行者负责独立实现，主控验收。',
      tasks: [{ id: 'owned', title: '实现模块', instructions: '修改 owned.js', scope: 'owned.js', outputs: ['owned.js'], writes: ['owned.js'],
        complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '模块实现由主控验收', criteria: ['模块符合要求'], checks: [{ tool: 'read', arguments: { file_path: 'owned.js' } }] }] }, { agent: h.agent })
    assert.equal(h.call('edit', 'independent', h.agent, { file_path: 'notes.md' }), undefined)
    assert.match(h.call('edit', 'overlap', h.agent, { file_path: 'owned.js' }), /产物|重叠/)
    assert.match(h.call('pwsh', 'unknown-write', h.agent, { command: 'arbitrary command' }), /验证|产物|写入/)
    assert.match(h.call('subagent'), /delegation_plan|托管/)
  } finally { await h.close() }
})

test('state exposes the loaded execution policy and a stable runtime build identity', async () => {
  const h = await host(); await h.state()
  try {
    const state = async () => {
      let value
      await h.routes.get('/dsh-delegation-first/api/state')({ method: 'GET' }, { writeHead() {}, end(text) { value = JSON.parse(text) } })
      return value
    }
    const first = await state(), second = await state()
    assert.equal(first.executionPolicyVersion, 1)
    assert.equal(first.storagePolicyVersion, 2)
    assert.match(first.runtimeBuild, /^[a-f0-9]{12}$/)
    assert.equal(first.runtimeBuild, second.runtimeBuild)
    assert.equal(first.runtimeLoadedAt, second.runtimeLoadedAt)
    assert.ok(first.runtimeLoadedAt <= Date.now())
  } finally { await h.close() }
})

test('explicit modes require a recorded decision; ordinary assistant text never supplies the reason', async () => {
  process.env.DSH_HOME = path.join(home, 'explicit-decision')
  const h = await host('20'); await h.state()
  h.agent.options = { provider: 'local', model: 'coordinator-high' }
  try {
    h.turn('修复文章中的错别字')
    assert.equal(h.call('read', 'prepare'), undefined)
    h.emit('session/event', { id: 'root' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '文档已全部修改完成。' }] } } })
    assert.match(h.call('edit', 'before-decision'), /delegation_decide/)
    assert.equal((await h.state()).decision, null)
    const recorded = await h.definitions.get('delegation_decide').execute({ mode: 'direct', reason: '仅修改已定位的一处错字，主控改完读取核对即可。' },
      { agent: h.agent, callId: 'decide', signal: new AbortController().signal })
    assert.equal(recorded.decision.mode, 'direct')
    assert.equal(h.call('edit', 'after-decision'), undefined)
    const state = await h.state()
    assert.equal(state.decision.reason, '仅修改已定位的一处错字，主控改完读取核对即可。')
    assert.equal(state.decision.requestId, '1')
    assert.equal(state.decision.model.model, 'coordinator-high')
    assert.equal(state.turnStats.delegated, 0)
  } finally { await h.close() }
})

test('model-confirmed relationships survive reload and only an explicit new request clears old scope', async () => {
  process.env.DSH_HOME = path.join(home, 'decision-scope')
  let h = await host('20'); await h.state()
  const decide = args => h.definitions.get('delegation_decide').execute(args, { agent: h.agent, callId: 'decision', signal: new AbortController().signal })
  try {
    h.turn('修改文章中的一处错字')
    await h.decide('已定位一处错字，直接修改并读取验证即可。')
    const original = (await h.state()).decision
    h.turn('可以，开始执行')
    await decide({ relation: 'continue' })
    assert.equal(h.call('edit'), undefined)
    assert.deepEqual((await h.state()).decision, original)
    await h.close(); h = await host(); await h.state('root')
    h.agent.options.model = 'another-high'
    assert.deepEqual((await h.state()).decision, original)
    h.turn('还要同步调整另一个文档', '3')
    assert.equal((await h.state()).source.messageId, original.requestId)
    assert.match(h.call('edit'), /delegation_decide/)
    await decide({ relation: 'update', mode: 'direct', reason: '补充后共两处对应文字，直接修改后逐一读取核对。' })
    assert.equal((await h.state()).decision.model.model, 'another-high')
    assert.equal(h.call('edit'), undefined)
    h.turn('排查另一个项目的登录错误', '4')
    assert.equal((await h.state()).source.messageId, original.requestId)
    await decide({ relation: 'new', mode: 'direct', reason: '新项目先读取登录实现再定位错误。' })
    assert.equal((await h.state()).source.messageId, '4')
  } finally { await h.close() }
})

test('the first missing-decision denial immediately guides the same coordinator before another model request', async () => {
  const h = await host('20'); await h.state()
  try {
    h.turn('将当前文档转为 PDF', 'pdf-request')
    const denial = h.call('pwsh', 'convert')
    const result = await h.post('convert', denial)
    assert.equal(result.kind, 'accept')
    assert.equal(result.additionalContexts?.length, 1, 'corrective context accompanies the failed tool, without waiting for turn-stopping')
    assert.match(denial, /未执行/)
    const message = result.additionalContexts[0]
    assert.equal(message.source.kind, 'delegation-decision-recovery')
    assert.match(message.content[0].text, /将当前文档转为 PDF/)
    assert.match(message.content[0].text, /单条消息可省略 messageId/)
    assert.match(message.content[0].text, /尚无已确认需求.*new/s)
    assert.match(message.content[0].text, /目录|路径/)
    assert.equal((await h.state()).decision, null, 'the plugin cannot fabricate a direct decision')
    assert.equal(h.call('read', 'inspect'), undefined)
    const repeated = h.call('pwsh', 'repeat')
    assert.equal((await h.post('repeat', repeated)).additionalContexts, undefined, 'one reminder per pending message')
    await h.stopping()
    assert.equal(h.injections.length, 0, 'turn-stopping does not add a second reminder')
    await h.decide('转换已确认的文档后检查 PDF 文件，主控可直接完成。')
    assert.equal(h.call('pwsh', 'retry-convert'), undefined)
  } finally { await h.close() }
})

test('a missing decision resumes the original coordinator once, with the limit surviving reload and cancellation', async () => {
  process.env.DSH_HOME = path.join(home, 'decision-recovery')
  let h = await host('20'); await h.state()
  try {
    h.turn('只读核对当前文档')
    h.call('read', 'inspection')
    await h.stopping()
    assert.equal(h.injections.length, 1)
    assert.match(h.injections[0].content[0].text, /delegation_decide/)
    assert.equal(h.injections[0].source.kind, 'delegation-decision-recovery')
    await h.stopping()
    assert.equal(h.injections.length, 1)
    await h.close(); h = await host(); await h.state()
    h.turn('继续'); h.call('read', 'inspection-again')
    await h.stopping()
    assert.equal(h.injections.length, 0, 'reload must not reset the automatic recovery limit')
    h.turn('检查另一份文件')
    h.call('read')
    const abort = new AbortController(); abort.abort()
    await h.stopping(abort.signal)
    assert.equal(h.injections.length, 0)
  } finally { await h.close() }
})

test('immediate decision correction respects cancellation and retains its reminder limit after reload', async () => {
  let h = await host('20'); await h.state()
  try {
    h.turn('处理指定文档', 'original')
    const abort = new AbortController(), denial = h.call('pwsh', 'cancelled', h.agent, {}, abort.signal)
    abort.abort()
    assert.equal((await h.post('cancelled', denial)).additionalContexts, undefined)
    const retry = h.call('pwsh', 'active')
    assert.equal((await h.post('active', retry)).additionalContexts.length, 1)
    await h.close(); h = await host(); await h.state('root')
    const afterReload = h.call('pwsh', 'after-reload')
    assert.equal((await h.post('after-reload', afterReload)).additionalContexts, undefined)
    await h.stopping()
    assert.equal(h.injections.length, 0)
    assert.equal((await h.state()).decision, null)
  } finally { await h.close() }
})

test('decision correction lists every real pending message and never authorizes only the latest message', async () => {
  const h = await host('20'); await h.state()
  const decide = args => h.definitions.get('delegation_decide').execute(args, { agent: h.agent })
  try {
    h.turn('转换现有文档', 'document')
    h.turn('先不要转换，改为只核对原文件', 'changed-scope')
    const denied = h.call('pwsh', 'old-command'), correction = await h.post('old-command', denied)
    const text = correction.additionalContexts[0].content[0].text
    assert.match(text, /document/)
    assert.match(text, /changed-scope/)
    await assert.rejects(decide({ messageId: 'document', relation: 'continue' }), /尚无已确认需求.*new/s)
    await decide({ messageId: 'document', relation: 'new', mode: 'direct', reason: '文件已定位，主控直接处理并验证。' })
    assert.match(h.call('pwsh', 'still-pending'), /delegation_decide/)
    await decide({ messageId: 'changed-scope', relation: 'update', mode: 'direct', reason: '按补充仅核对原文件，不执行转换。' })
    const current = await h.state()
    assert.equal(current.decisionCurrent, true)
    assert.equal(current.decision.revisionId, 'changed-scope')
    assert.equal(current.execution.toolCalls, 0, 'correcting a decision never replays the queued command')
  } finally { await h.close() }
})

test('a pending or failed decision save never permits business execution, even without native delegation tools', async () => {
  const h = await host('20'); await h.state(); h.turn('修复指定文档的错字')
  const configuration = (await h.request('GET')).payload
  const runsFile = configuration.file.replace(/\.json$/, '.runs.json')
  try {
    const nativeGet = h.ctx.tools.get
    h.ctx.tools.get = name => name === 'subagent' ? undefined : nativeGet(name)
    const schemas = h.ctx.tools.schemas
    h.ctx.tools.schemas = () => schemas().filter(tool => tool.name !== 'subagent')
    assert.match(h.call('edit'), /delegation_decide/)
    await mkdir(runsFile, { recursive: true })
    const failedSaveDenial = h.call('pwsh', 'failed-save')
    const failedRecovery = await h.post('failed-save', failedSaveDenial)
    assert.equal(failedRecovery.additionalContexts, undefined)
    assert.match(failedRecovery.content.at(-1).text, /未能保存.*仍未执行/)
    await assert.rejects(h.decide())
    assert.equal((await h.state()).decision, null)
    assert.match(h.call('edit'), /delegation_decide/)
    await rmdir(runsFile)
    const saving = h.decide()
    assert.match(h.call('edit', 'while-saving'), /delegation_decide/)
    await saving
    assert.equal(h.call('edit', 'saved'), undefined)
  } finally { await h.close() }
})

test('direct execution exposes current activity without creating a managed plan or changing routing', async () => {
  const h = await host(); await h.state()
  try {
    h.turn('评审文章并改写后生成分享文档')
    const route = (await h.state()).route
    h.call('read', 'read-article', h.agent, { file_path: 'article.md' })
    let state = await h.state()
    assert.equal(state.execution.running, true)
    assert.equal(state.execution.toolCalls, 1)
    assert.equal(state.execution.activity.kind, 'tool')
    assert.equal(state.execution.activity.target, 'article.md')
    h.result('read', { isError: false, content: [] }, 'read-article')
    state = await h.state()
    assert.equal(state.execution.activity.kind, 'waiting_model')
    assert.equal(state.execution.lastResult.tool, 'read')
    assert.equal(state.route, route)
    assert.equal(state.turnStats.delegated, 0)
    h.emit('session/event', { id: 'root' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    assert.equal((await h.state()).execution.running, false)
  } finally { await h.close() }
})

test('a completed parallel tool keeps the remaining tool visible until it also settles', async () => {
  const h = await host(); await h.state()
  try {
    h.turn('并行核对两份资料')
    assert.equal(h.call('read', 'read-first', h.agent, { file_path: 'first.md' }), undefined)
    assert.equal(h.call('grep', 'grep-second', h.agent, { path: 'second.md' }), undefined)
    h.result('grep', { isError: false, content: [] }, 'grep-second')
    let state = await h.state()
    assert.equal(state.execution.activity.kind, 'tool')
    assert.equal(state.execution.activity.tool, 'read')
    assert.equal(state.execution.activity.target, 'first.md')
    assert.equal(state.execution.lastResult.tool, 'grep')
    assert.equal(state.execution.toolCalls, 2)
    h.result('read', { isError: false, content: [] }, 'read-first')
    state = await h.state()
    assert.equal(state.execution.activity.kind, 'waiting_model')
    assert.equal(state.execution.lastResult.tool, 'read')
  } finally { await h.close() }
})

test('a permitted coordinator command exposes its native shell activity without consuming direct work allowance', async () => {
  const h = await host(); await h.state()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  let command
  try {
    h.agent.session = { header: { cwd: home } }
    h.turn('后端由执行者处理，主控独立修改前端')
    await h.definitions.get('delegation_plan').execute({ goal: '前后端分别实现', relation: 'new', decisionReason: '后端委派，主控完成独立前端范围。',
      tasks: [{ id: 'backend', title: '后端', instructions: '实现后端接口', scope: 'backend.js', outputs: ['backend.js'], writes: ['backend.js'],
        complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '常规后端实现由主控验收', criteria: ['接口符合约定'], checks: [{ tool: 'read', arguments: { file_path: 'backend.js' } }] }] },
    { agent: h.agent, callId: 'plan-coordinator-command' })
    h.ctx.tools.execute = async exec => {
      assert.equal(h.call(exec.name, exec.callId, exec.agent, exec.arguments), undefined)
      started.resolve()
      await release.promise
      const result = { isError: false, value: { exitCode: 0 }, content: [] }
      h.result(exec.name, result, exec.callId)
      return result
    }
    command = h.definitions.get('delegation_execute').execute({ tool: 'pwsh', arguments: { command: 'build frontend', workdir: home }, writes: ['frontend.js'] },
      { agent: h.agent, callId: 'coordinator-command', signal: new AbortController().signal })
    await Promise.race([started.promise, command.then(() => { throw new Error('native command must start before completing') })])
    let state = await h.state()
    assert.equal(state.execution.activity.kind, 'tool')
    assert.equal(state.execution.activity.tool, 'pwsh')
    assert.equal(state.execution.toolCalls, 1)
    assert.equal(state.turnStats.direct, 0, 'permitted managed commands do not consume direct work allowance')
    assert.equal(state.turnStats.delegated, 0)
    release.resolve()
    assert.equal((await command).passed, true)
    state = await h.state()
    assert.equal(state.execution.activity.kind, 'waiting_model')
    assert.equal(state.execution.lastResult.tool, 'pwsh')
  } finally { release.resolve(); await command?.catch(() => {}); await h.close() }
})

test('actual request tool removal and restoration are visible without blocking direct work', async () => {
  const h = await host(); await h.state(); h.turn('生成分享文档')
  await h.decide('当前委派入口不可用，主控生成文档并核对交付内容。')
  const tools = [...h.definitions.keys()].map(name => ({ name }))
  const header = tools => h.emit('session/event', { id: 'root' }, { type: 'request/header', data: { header: { tools } } })
  try {
    header([{ name: 'read' }])
    let state = await h.state()
    assert.equal(state.delegationAvailability.status, 'unavailable')
    assert.ok(state.delegationAvailability.missingTools.includes('delegation_plan'))
    assert.equal(h.call('edit', 'direct-allowed', h.agent, { file_path: 'article.md' }), undefined)
    header(tools)
    state = await h.state()
    assert.equal(state.delegationAvailability.status, 'available')
    assert.deepEqual(state.delegationAvailability.missingTools, [])
  } finally { await h.close() }
})

test('workflow-hidden acceptance tools do not mark delegation unavailable or poison the coordinator prompt', async () => {
  const h = await host(); await h.state()
  let denied = new Set()
  const sections = []
  const registered = () => ['subagent', 'read', ...h.definitions.keys()].map(name => ({ name }))
  h.ctx.tools.view = () => ({ restrictableNames: registered().map(tool => tool.name) })
  h.ctx.tools.schemas = () => registered().filter(tool => !denied.has(tool.name))
  h.agent.ctx = {
    tools: { restrict({ deny }) { denied = new Set(deny); return () => { denied.clear() } } },
    systemPrompt: { section(value) { sections.push(value); return () => {} } },
  }
  const header = tools => h.emit('session/event', { id: 'root' }, { type: 'request/header', data: { header: { tools } } })
  try {
    h.emit('agent/created', { agent: h.agent })
    h.turn('调研项目功能与架构')
    assert.ok(sections.some(section => /待关联用户消息[\s\S]*委派.*start:true/.test(section.text())), 'pending-message guidance must offer combined dispatch rather than require a separate classification call')
    await h.definitions.get('delegation_plan').execute({ goal: '调研并总结项目', decisionReason: '执行者调研，主控在正式报告返回后验证验收。',
      tasks: [{ id: 'investigation', title: '项目调研', instructions: '读取实际文件并形成报告', scope: '调研', outputs: ['findings.md'], writes: ['findings.md'],
        complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '只读调研报告由主控核对验收', criteria: ['报告符合项目事实'], checks: [{ tool: 'read', arguments: { file_path: 'findings.md' } }] }] },
    { agent: h.agent, callId: 'plan-investigation' })
    assert.ok(denied.has('delegation_verify') && denied.has('delegation_review'))
    const requestTools = h.ctx.tools.schemas(h.agent)
    header(requestTools)
    let state = await h.state()
    assert.equal(state.delegationAvailability.status, 'available')
    assert.deepEqual(state.delegationAvailability.missingTools, [])
    assert.equal(state.delegationAvailability.nativeAvailable, true)
    assert.ok(sections.length)
    assert.ok(sections.every(section => !section.text().includes('当前会话的委派入口不可用')))

    const verify = h.definitions.get('delegation_verify')
    h.definitions.delete('delegation_verify')
    header(requestTools)
    state = await h.state()
    assert.equal(state.delegationAvailability.status, 'unavailable', 'an actually unregistered tool is not merely phase-hidden')
    assert.ok(state.delegationAvailability.missingTools.includes('delegation_verify'))
    assert.ok(sections.some(section => section.text().includes('当前会话的委派入口不可用')))
    h.definitions.set('delegation_verify', verify)

    header(requestTools.filter(tool => tool.name !== 'delegation_plan'))
    state = await h.state()
    assert.equal(state.delegationAvailability.status, 'unavailable', 'request-scoped removal of a dispatch entry point still warns')
    assert.deepEqual(state.delegationAvailability.missingTools, ['delegation_plan'])
    header(requestTools)
    assert.equal((await h.state()).delegationAvailability.status, 'available')

    const get = h.ctx.tools.get
    h.ctx.tools.get = (name, ...args) => name === 'subagent' ? undefined : get(name, ...args)
    h.ctx.tools.schemas = () => requestTools.filter(tool => tool.name !== 'subagent')
    header(h.ctx.tools.schemas())
    state = await h.state()
    assert.equal(state.delegationAvailability.nativeAvailable, false)
    assert.equal(state.delegationAvailability.status, 'unavailable', 'missing native delegation capability is still reported')
  } finally { await h.close() }
})

test('failed edits survive unrelated success and a completion claim, then prompt the same coordinator once', async () => {
  const h = await host(); await h.state(); h.turn('修改文章案例')
  await h.decide()
  try {
    h.call('edit', 'failed-edit', h.agent, { file_path: 'article.md' })
    h.result('edit', { isError: true, content: [{ type: 'text', text: 'Error: old_string was not found in article.md' }] }, 'failed-edit')
    h.call('read', 'read-back', h.agent, { file_path: 'article.md' })
    h.result('read', { isError: false, content: [] }, 'read-back')
    h.call('write', 'other-document', h.agent, { file_path: 'other.md' })
    h.result('write', { isError: false, content: [] }, 'other-document')
    h.emit('session/event', { id: 'root' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已全部修改完成。' }] } } })
    await h.stopping()
    assert.equal(h.injections.length, 1)
    assert.match(JSON.stringify(h.injections[0]), /article\.md.*old_string|old_string.*article\.md/)
    await h.stopping()
    assert.equal(h.injections.length, 1, 'never repeatedly wake the coordinator')
    assert.equal((await h.state()).execution.unresolvedChanges.length, 1)
    h.call('edit', 'correct-edit', h.agent, { file_path: 'ARTICLE.md' })
    h.result('edit', { isError: false, content: [] }, 'correct-edit')
    assert.deepEqual((await h.state()).execution.unresolvedChanges, [])
    await h.stopping()
    assert.equal(h.injections.length, 1)
  } finally { await h.close() }
})

test('cancellation and worker turns never trigger direct-edit recovery', async () => {
  const h = await host(); await h.state(); h.turn('修改文章案例')
  await h.decide()
  try {
    h.call('edit', 'failed-edit', h.agent, { file_path: 'article.md' })
    h.result('edit', { isError: true, content: [{ type: 'text', text: 'missing old string' }] }, 'failed-edit')
    const controller = new AbortController(); controller.abort()
    await h.stopping(controller.signal)
    await h.stopping(undefined, { id: 'worker' })
    assert.equal(h.injections.length, 0)
  } finally { await h.close() }
})

test('direct failures and the repair allowance follow continuations but never leak into a new request', async () => {
  const h = await host(); await h.state(); h.turn('修改文章案例')
  await h.decide()
  try {
    h.call('edit', 'failed-edit', h.agent, { file_path: 'article.md' })
    h.result('edit', { isError: true, content: [{ type: 'text', text: 'old_string was not found' }] }, 'failed-edit')
    await h.stopping()
    h.turn('继续')
    await h.decide(undefined, 'continue')
    let state = await h.state()
    assert.equal(state.execution.unresolvedChanges.length, 1)
    assert.equal(state.execution.repairUsed, 1)
    await h.stopping()
    assert.equal(h.injections.length, 1)
    h.turn('请核对另一份采购合同')
    await h.decide()
    state = await h.state()
    assert.deepEqual(state.execution.unresolvedChanges, [])
    assert.equal(state.execution.repairUsed, 0)
  } finally { await h.close() }
})

test('policy denials are not recorded as attempted file changes or direct execution failures', async () => {
  process.env.DSH_DELEGATION_FIRST = 'strict'
  const h = await host(); await h.state(); h.turn('修改文章案例')
  try {
    const denial = h.call('edit', 'policy-denied', h.agent, { file_path: 'article.md' })
    assert.match(denial, /先建立任务卡/)
    h.result('edit', { isError: true, content: [{ type: 'text', text: denial }] }, 'policy-denied')
    assert.equal((await h.state()).execution.toolCalls, 0)
    assert.deepEqual((await h.state()).execution.unresolvedChanges, [])
    await h.stopping()
    assert.equal(h.injections.length, 0)
  } finally { await h.close() }
})

test('state includes the current DSH conversation title', async () => {
  const h = await host(); h.turn('修改页面标题')
  assert.equal((await h.state()).sessionTitle, '便签保存内容丢失排查')
  await h.close()
})

test('obsolete reviewer settings are inert and config saves expose the dispatcher-snapshot policy', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  process.env.DSH_HOME = path.join(home, 'automatic-review-model')
  const h = await host()
  try {
    const initial = (await h.request('GET')).payload
    assert.equal(initial.reviewerModelPolicy, 'dispatcher-snapshot')
    const saved = await h.request('POST', { models: { worker: { provider: 'local', model: 'worker' },
      reviewer: { provider: 'retired', model: 'unavailable' }, complex: { invalid: true } } })
    assert.equal(saved.status, 200, saved.payload.error)
    assert.deepEqual(saved.payload.models, { worker: { provider: 'local', model: 'worker' }, reviewer: null })
    const stored = JSON.parse(await readFile(saved.payload.file, 'utf8'))
    assert.equal(stored.models.reviewer, null)
    assert.equal(stored.models.complex, undefined)
  } finally { await h.close() }
})

test('auto routing is advice and never forces a handoff from keywords or operation counts', async () => {
  const h = await host(); await h.state()
  try {
    for (const text of ['修复这一行的空指针', complex]) {
      h.turn(text)
      await h.decide()
      for (let i = 0; i < 20; i++) {
        assert.equal(h.call('read', `read-${i}`), undefined)
        assert.equal(h.call('edit', `edit-${i}`, h.agent, { file_path: `src/${i}.js` }), undefined)
        assert.equal(h.call('pwsh', `verify-${i}`), undefined)
      }
      assert.equal((await h.state()).turnStats.denied, 0)
    }
    assert.match(h.call('subagent'), /delegation_plan/)
  } finally { await h.close() }
})

test('auto coordinator guidance weighs delegation overhead before assigning execution roles', async () => {
  const h = await host(); await h.state()
  const sections = []
  h.agent.ctx = { systemPrompt: { section(value) { sections.push(value); return () => {} } } }
  try {
    h.emit('agent/created', { agent: h.agent })
    h.turn('把刚才的文章开头改得更容易理解')
    const prompt = sections.map(section => section.text()).join('\n\n')
    const discipline = prompt.split('\n\n')[0]
    assert.ok(discipline.length <= 600, 'routing guidance must fit the existing recurring-context budget')
    assert.match(discipline, /委派收益.*准备.*汇报.*验收.*开销/)
    assert.match(discipline, /共享上下文.*direct/)
    assert.match(discipline, /独立执行量.*delegate/)
    assert.match(discipline, /默认direct/)
    assert.match(discipline, /auto小活.*开荒.*强耦合/)
    assert.match(discipline, /按岗拆.*不重叠≠派/)
    assert.match(discipline, /隔噪.*真并行.*独审.*样板定/)
    assert.match(discipline, /委派收益.*冷启动/)
    assert.doesNotMatch(discipline, /普通也可委派/)
    assert.match(discipline, /委派后主控/)
    assert.match(discipline, /显式填reviewPolicy\/reviewReason/)
    assert.match(discipline, /修改失败须修复并核对原产物/)
    assert.doesNotMatch(discipline, /(?:^|\n)主控规划验收，worker执行/)
    await h.decide('主控已掌握原文，只改开头即可完成，另行准备、汇报和验收的开销更大。')
    assert.equal(h.call('edit', 'warm-context-edit', h.agent, { file_path: 'article.md' }), undefined)
    assert.equal((await h.state()).decision.mode, 'direct')
    assert.equal((await h.definitions.get('delegation_status').execute({}, { agent: h.agent })).plan, null)
    assert.equal((await h.state()).turnStats.delegated, 0)
  } finally { await h.close() }
})

test('routing tool schemas distinguish delegation payoff, execution difficulty and review risk', async () => {
  const h = await host(); await h.state()
  try {
    const decide = h.definitions.get('delegation_decide').parameters.properties
    const plan = h.definitions.get('delegation_plan').parameters.properties
    const task = plan.tasks.items.properties
    assert.match(decide.reason.description, /准备.*汇报.*验收/)
    assert.match(plan.decisionReason.description, /收益.*开销/)
    assert.match(task.complexity.description, /未决.*难点/)
    assert.match(task.complexityReason.description, /发布/)
    assert.match(task.reviewPolicy.description, /新任务.*必填|新任务.*显式/)
    assert.ok(plan.tasks.items.required.includes('reviewPolicy'))
    assert.ok(plan.tasks.items.required.includes('reviewReason'))
    assert.match(h.definitions.get('delegation_audit').description, /reviewPolicy.*independent.*coordinator/)
    assert.deepEqual(task.complexity.enum, ['routine', 'complex'])
    assert.deepEqual(task.reviewPolicy.enum, ['coordinator', 'independent'])
  } finally { await h.close() }
})

test('expanded execution limits are authoritative, persist, and reject values above their ranges', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  process.env.DSH_HOME = path.join(home, 'expanded-limits')
  const h = await host()
  try {
    const defaults = { maxParallel: 4, maxAttempts: 5, maxActivations: 64, taskTimeoutMinutes: 120 }
    const maxima = { maxParallel: 8, maxAttempts: 10, maxActivations: 256, taskTimeoutMinutes: 240 }
    const initial = (await h.request('GET')).payload
    for (const [key, value] of Object.entries(defaults)) {
      assert.equal(initial[key], value, key)
      assert.equal(initial.defaults[key], value, key + ' default')
      assert.deepEqual(initial.ranges[key], { min: 1, max: maxima[key] }, key + ' range')
    }
    const limits = { maxParallel: 6, maxAttempts: 6, maxActivations: 128, taskTimeoutMinutes: 180 }
    const saved = await h.request('POST', limits)
    assert.equal(saved.status, 200)
    const stored = JSON.parse(await readFile(saved.payload.file, 'utf8'))
    for (const [key, value] of Object.entries(limits)) {
      assert.equal(saved.payload[key], value, key)
      assert.equal(stored[key], value, key + ' persisted')
      assert.equal((await h.request('POST', { [key]: maxima[key] + 1 })).status, 400, key + ' upper bound')
    }
  } finally { await h.close() }
})

test('new defaults preserve explicitly saved lower execution limits without rewriting them', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  process.env.DSH_HOME = path.join(home, 'saved-limits')
  const h = await host()
  try {
    const file = (await h.request('GET')).payload.file
    const limits = { maxParallel: 2, maxAttempts: 3, maxActivations: 8, taskTimeoutMinutes: 60 }
    const original = JSON.stringify({ version: 3, mode: 'auto', ...limits })
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, original)
    const config = (await h.request('GET')).payload
    for (const [key, value] of Object.entries(limits)) assert.equal(config[key], value, key)
    assert.equal(config.defaults.maxActivations, 64)
    assert.equal(config.defaults.taskTimeoutMinutes, 120)
    assert.equal(await readFile(file, 'utf8'), original)
  } finally { await h.close() }
})

test('legacy execution settings migrate and obsolete review overrides are inert without rewriting the file on read', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  const h = await host()
  try {
    const initial = await h.request('GET')
    const file = initial.payload.file
    const old = JSON.stringify({ version: 2, mode: 'auto', maxParallel: 1,
      models: { routine: { provider: 'local', model: 'worker', reasoningEffort: 'high' }, complex: { provider: 'local', model: 'reviewer' } } })
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, old)
    const migrated = await h.request('GET')
    assert.equal(migrated.payload.modelRouting, 'roles')
    assert.deepEqual(migrated.payload.models, { worker: { provider: 'local', model: 'worker', reasoningEffort: 'high' }, reviewer: null })
    assert.equal(await readFile(file, 'utf8'), old)
    const saved = await h.request('POST', { revision: migrated.payload.revision,
      models: { worker: { provider: 'local', model: 'new-worker' }, reviewer: null,
        routine: { provider: 'local', model: 'obsolete-worker' }, complex: { provider: 'local', model: 'obsolete-reviewer' } } })
    assert.equal(saved.status, 200)
    assert.deepEqual(saved.payload.models, { worker: { provider: 'local', model: 'new-worker' }, reviewer: null })
    const stored = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(stored.version, 3)
    assert.deepEqual(stored.models, saved.payload.models)
    assert.equal(stored.maxParallel, 1)
  } finally { await h.close() }
})

test('history and archive routes expose saved tasks, Markdown downloads, and readable request errors', async () => {
  const h = await host()
  try {
    await h.state()
    const call = (name, args) => h.definitions.get(name).execute(args,
      { agent: h.agent, callId: name, token: {}, signal: new AbortController().signal })
    const request = async (pathname, method = 'GET') => {
      let status, headers, text
      await h.routes.get(pathname.split('?')[0])({ method, url: pathname },
        { writeHead(code, values) { status = code; headers = values }, end(value) { text = value } })
      return { status, headers, text, body: text?.startsWith('{') ? JSON.parse(text) : null }
    }
    await call('delegation_plan', { goal: '保留接口测试档案', tasks: [{
      id: 'a', title: '核对文件', instructions: '读取测试文件', scope: '测试数据', outputs: ['fixture.txt'], writes: [],
      complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '只读检查由主控验收', criteria: ['文件内容符合要求'], checks: [{ tool: 'read', arguments: { path: 'fixture.txt' } }],
    }] })
    h.emit('session/event', { id: 'root' }, { type: 'user/message', data: { id: 'cancel-history', source: { kind: 'user' }, content: '取消当前计划' } })
    await call('delegation_cancel', { reason: '用户取消当前计划', messageId: 'cancel-history' })
    const history = await request('/dsh-delegation-first/api/history')
    assert.equal(history.status, 200)
    const id = history.body.items.find(item => item.goal === '保留接口测试档案').id
    const archive = await request('/dsh-delegation-first/api/archive?id=' + id)
    assert.equal(archive.status, 200)
    assert.equal(archive.body.plan.status, 'cancelled')
    const download = await request('/dsh-delegation-first/api/archive?id=' + id + '&format=markdown')
    assert.equal(download.status, 200)
    assert.match(download.headers['content-disposition'], /attachment/)
    assert.equal(download.text, archive.body.markdown)
    const index = (await h.request('GET')).payload.file.replace(/\.json$/, '.runs.archive/index')
    const corruptId = '2099-01-01T00-00-00-000Z-00000000-0000-0000-0000-000000000000'
    await writeFile(path.join(index, corruptId + '.json'), '{"incomplete":')
    assert.deepEqual((await request('/dsh-delegation-first/api/history')).body.items.map(item => item.id), [id])
    assert.equal((await request('/dsh-delegation-first/api/archive?id=..%2Fconfig')).status, 400)
    assert.equal((await request('/dsh-delegation-first/api/history?before=..')).status, 400)
    const missing = await request('/dsh-delegation-first/api/archive?id=2000-01-01T00-00-00-000Z-00000000-0000-0000-0000-000000000000')
    assert.equal(missing.status, 404)
    assert.match(missing.body.error, /不存在|移动/)
    assert.equal((await request('/dsh-delegation-first/api/history', 'POST')).status, 405)
    assert.equal((await request('/dsh-delegation-first/api/archive', 'POST')).status, 405)
    assert.equal((await request('/dsh-delegation-first/api/delivery?sessionId=root&seq=3')).body.delivery, null)
    assert.equal((await request('/dsh-delegation-first/api/delivery?sessionId=root&seq=-1')).status, 400)
    assert.equal((await request('/dsh-delegation-first/api/delivery?seq=3')).status, 400)
    assert.equal((await request('/dsh-delegation-first/api/delivery', 'POST')).status, 405)
  } finally { await h.close() }
})
test('plans retain the original human request across approval turns and state is scoped to the requested session', async () => {
  const h = await host()
  try {
    await h.state()
    h.turn('修复登录失败提示，并补充测试')
    await h.decide()
    h.turn('可以，开始执行')
    await h.decide(undefined, 'continue')
    const plan = await h.definitions.get('delegation_plan').execute({ goal: '模型整理后的目标', decisionReason: '执行者核对文件后由主控独立验收。', tasks: [{
      id: 'a', title: '核对文件', instructions: '读取测试文件', scope: '测试数据', outputs: ['fixture.txt'], writes: [],
      complexity: 'routine', reviewPolicy: 'coordinator', reviewReason: '只读检查由主控验收', criteria: ['内容符合要求'], checks: [{ tool: 'read', arguments: { path: 'fixture.txt' } }],
    }] }, { agent: h.agent, callId: 'plan', signal: new AbortController().signal })
    assert.equal(plan.plan.source.messageId, '1')
    assert.equal(plan.plan.source.text, '修复登录失败提示，并补充测试')
    let body
    await h.routes.get('/dsh-delegation-first/api/state')({ method: 'GET', url: '/dsh-delegation-first/api/state?sessionId=another-session' },
      { writeHead() {}, end(text) { body = JSON.parse(text) } })
    assert.deepEqual(body.plans, [])
    assert.deepEqual(body.sessions, [])
    assert.equal(body.sessionId, 'another-session')
    await h.routes.get('/dsh-delegation-first/api/state')({ method: 'GET', url: '/dsh-delegation-first/api/state?sessionId=root' },
      { writeHead() {}, end(text) { body = JSON.parse(text) } })
    assert.equal(body.plans.length, 1)
    assert.equal(body.plans[0].source.messageId, '1')
    h.turn('再补充账号锁定的测试')
    await h.definitions.get('delegation_decide').execute({ relation: 'update', mode: 'delegate', reason: '补充锁定场景，继续由原执行任务完成。' }, { agent: h.agent, signal: new AbortController().signal })
    const ongoing = await h.definitions.get('delegation_status').execute({},
      { agent: h.agent, callId: 'status', signal: new AbortController().signal })
    assert.equal(ongoing.plan.source.text, '修复登录失败提示，并补充测试')
    h.emit('session/event', { id: 'root' }, { type: 'user/message', data: { id: 'cancel-original', source: { kind: 'user' }, content: '取消原计划' } })
    await h.definitions.get('delegation_cancel').execute({ reason: '用户取消原计划', messageId: 'cancel-original' },
      { agent: h.agent, callId: 'cancel', signal: new AbortController().signal })
    h.turn('修改首页标题')
    const next = await h.definitions.get('delegation_plan').execute({ goal: '新任务', relation: 'new', decisionReason: '新任务交给执行者，主控核对最终文件。', tasks: plan.plan.tasks },
      { agent: h.agent, callId: 'next-plan', signal: new AbortController().signal })
    assert.equal(next.plan.source.text, '修改首页标题')
    assert.equal(next.plan.source.messageId, '4')
    h.emit('session/event', { id: 'root' }, { type: 'user/message', data: { id: 'cancel-next', source: { kind: 'user' }, content: '取消下一计划' } })
    await h.definitions.get('delegation_cancel').execute({ reason: '用户取消下一计划', messageId: 'cancel-next' },
      { agent: h.agent, callId: 'cancel-next', signal: new AbortController().signal })
  } finally { await h.close() }
})
test('native delegation cannot bypass configured task routing', async () => {
  const h = await host(); await h.state(); h.turn(complex)
  assert.match(h.call('subagent'), /delegation_plan.*delegation_run/s)
  h.result('subagent', { isError: true, error: { message: 'capacity full' } })
  assert.equal((await h.state()).delegated, 0)
  await h.decide()
  assert.equal(h.call('edit'), undefined)
  await h.close()
})
test('a result from a blocked native delegation cannot count as managed dispatch', async () => {
  const h = await host(); await h.state(); h.turn(complex)
  h.call('subagent'); assert.equal((await h.state()).delegated, 0)
  h.result('subagent', { isError: false, value: { subagentId: 'child' } })
  h.result('subagent', { isError: false, value: { subagentId: 'child' } })
  assert.equal((await h.state()).delegated, 0)
  await h.close()
})
test('continuation follows the coordinator decision rather than the wording of the request', async () => {
  const h = await host(); await h.state(); h.turn(complex); await h.decide()
  const original = (await h.state()).decision
  h.turn('还是这个任务，接着完善')
  await h.decide(undefined, 'continue')
  assert.deepEqual((await h.state()).decision, original)
  assert.equal((await h.state()).route, null)
  assert.equal(h.call('edit'), undefined)
  await h.close()
})

test('task wording, length and feature lists never produce automatic scores or dispatches', async () => {
  const h = await host(); await h.state()
  try {
    for (const text of [complex, '修改页面标题', '审计数据库', '实现用户登录注册、短信校验、密码重置和权限控制', '还要在原需求中补充校验。'.repeat(20)]) {
      h.turn(text)
      const state = await h.state()
      assert.equal(state.difficulty, null)
      assert.equal(state.route, null)
      assert.equal(state.source, null)
      assert.equal(state.turnStats.delegated, 0)
    }
  } finally { await h.close() }
})

test('workload thresholds do not rewrite the initial difficulty or route', async () => {
  const h = await host(); await h.state(); h.turn('修改页面标题')
  await h.decide()
  const initial = await h.state()
  for (let i = 0; i < 12; i++) assert.equal(h.call('read', String(i)), undefined)
  for (let i = 0; i < 6; i++) assert.equal(h.call('pwsh', `command-${i}`), undefined)
  for (const file of ['src/a.js', 'src/b.js', 'src/c.js']) {
    assert.equal(h.call('edit', file, h.agent, { file_path: file }), undefined)
  }
  const state = await h.state()
  assert.deepEqual(state.difficulty, initial.difficulty)
  assert.deepEqual(state.route, initial.route)
  await h.close()
})

test('follow-up turns retain the initial difficulty and allow continued direct execution', async () => {
  const h = await host(); await h.state(); h.turn('修改页面标题')
  await h.decide()
  const initial = await h.state()
  for (let i = 0; i < 4; i++) assert.equal(h.call('edit', String(i)), undefined)
  h.turn('继续呢')
  await h.decide(undefined, 'continue')
  assert.equal(h.call('edit', 'fifth'), undefined)
  assert.equal(h.call('edit', 'sixth'), undefined)
  assert.equal(h.call('edit', 'seventh'), undefined)
  const continued = (await h.state()).difficulty
  assert.equal(continued, null)
  assert.deepEqual((await h.state()).decision, initial.decision)
  await h.close()
})

test('large read-only context does not alter difficulty or block later direct work', async () => {
  const h = await host(); await h.state(); h.turn('你评审下代码，看看是否可以优化')
  const initial = await h.state()
  for (let i = 0; i < 40; i++) assert.equal(h.call('read', String(i)), undefined)
  assert.deepEqual((await h.state()).difficulty, initial.difficulty)
  await h.decide()
  assert.equal(h.call('edit'), undefined)
  assert.equal(h.call('read', 'after-delegation'), undefined)
  assert.equal(h.call('pwsh', 'worker', { id: 'worker' }), undefined)
  await h.close()
})

test('model-provided identifiers must refer to actual messages in the current session', async () => {
  const h = await host('20'); await h.state(); h.turn('修复指定文档')
  try {
    await assert.rejects(h.definitions.get('delegation_decide').execute({ relation: 'new', messageId: 'invented', mode: 'direct', reason: '修改后读取并验证。' }, { agent: h.agent }), /真实用户消息/)
    assert.equal((await h.state()).source, null)
    assert.match(h.call('edit'), /delegation_decide/)
  } finally { await h.close() }
})

test('explicit off and fixed modes keep their own execution policy', async () => {
  for (const mode of ['off', '20']) {
    process.env.DSH_DELEGATION_FIRST = mode
    const h = await host(); await h.state(); h.turn('修改页面标题')
    if (mode !== 'off') await h.decide()
    for (let i = 0; i < 15; i++) assert.equal(h.call('pwsh', String(i)), undefined, mode)
    if (mode === 'off') assert.equal(h.call('subagent'), undefined)
    await h.close()
  }
})

test('turn counters reset together while cumulative policy interceptions retain their origin', async () => {
  const h = await host(); await h.state(); h.turn(complex)
  try {
    for (let i = 0; i < 4; i++) assert.match(h.call('subagent', String(i)), /delegation_plan/)
    const first = await h.state()
    assert.equal(first.turnStats.denied, 4)
    assert.equal(first.sessionStats.denied, 4)
    assert.ok(first.sessionStats.since > 0)
    h.turn('继续')
    const next = await h.state()
    assert.deepEqual(next.turnStats, { direct: 0, delegated: 0, denied: 0 })
    assert.equal(next.denied, 4, 'legacy cumulative field must remain compatible')
    assert.equal(next.sessionStats.since, first.sessionStats.since)
  } finally { await h.close() }
})

test('a read-only baseline and three planning notes remain usable after an explicit direct-operation budget is spent', async () => {
  process.env.DSH_DELEGATION_FIRST = '1'
  const h = await host(); await h.state(); h.turn('你评审下代码，看看是否可以优化')
  h.agent.session = { header: { cwd: home } }
  await h.decide()
  try {
    assert.equal(h.call('pwsh', 'initial-baseline'), undefined)
    h.ctx.tools.execute = async exec => {
      assert.equal(h.call(exec.name, exec.callId, exec.agent, exec.arguments), undefined)
      return { isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: 'isolated baseline' }] }
    }
    const invoke = (name, args) => h.definitions.get(name).execute(args,
      { agent: h.agent, callId: 'prepare-' + name, signal: new AbortController().signal })
    await invoke('delegation_inspect', { operation: 'list', directory: home })
    for (const kind of ['task_plan', 'findings', 'progress']) await invoke('delegation_note', { kind, content: '当前需求的准备记录' })
    await invoke('delegation_inspect', { operation: 'git_status', directory: home })
    assert.equal((await h.state()).turnStats.direct, 1)
    assert.equal((await h.state()).turnStats.denied, 0)
    assert.match(h.call('pwsh', 'unknown-script', h.agent, { command: 'Get-ChildItem; Remove-Item business.txt' }), /已阻止业务操作/)
  } finally { await h.close() }
})
test('configuration persists model routes, validates limits, and updates the current gate', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  const h = await host(); await h.state(); h.turn('修改页面标题')
  const saved = await h.request('POST', { mode: 'strict', maxParallel: 1, maxActivations: 4, models: { routine: { provider: 'local', model: 'cheap' }, complex: null } })
  assert.equal(saved.status, 200)
  assert.equal(saved.payload.models.worker.model, 'cheap')
  assert.match(h.call('edit'), /派/)
  assert.equal((await h.request('POST', { maxParallel: 9 })).status, 400)
  assert.equal((await h.request('POST', { maxActivations: 257 })).status, 400)
  assert.equal((await h.request('POST', { models: { routine: { provider: 'local' } } })).status, 400)
  await h.close()
  const reopened = await host(); await reopened.state()
  const read = await reopened.request('GET')
  assert.equal(read.payload.maxParallel, 1); assert.equal(read.payload.maxActivations, 4); assert.equal(read.payload.models.worker.model, 'cheap')
  await reopened.close()
})

test('saving a stale provider explains the fix and preserves the saved configuration', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  const h = await host(); await h.state()
  const previous = await h.request('GET')
  const result = await h.request('POST', { models: { routine: { provider: 'retired', model: 'cheap' }, complex: null } })
  assert.equal(result.status, 400)
  assert.match(result.payload.error, /执行模型.*失效.*DSH Agentrix/)
  assert.equal(result.payload.issue.retryable, false)
  assert.deepEqual((await h.request('GET')).payload.models, previous.payload.models)
  assert.equal((await h.request('POST', { mode: 'off', models: { routine: { provider: 'retired', model: 'cheap' }, complex: null } })).status, 200,
    'an invalid model must not prevent the user from turning delegation off')
  await h.close()
})

test('configuration accepts same-origin JSON and rejects foreign or non-JSON writes', async () => {
  const h = await host(); await h.state()
  try {
    assert.equal((await h.request('POST', { maxParallel: 3 }, { 'content-type': 'text/plain' })).status, 415)
    assert.equal((await h.request('POST', { maxParallel: 3 }, { origin: 'http://localhost:9999' })).status, 403)
    assert.equal((await h.request('POST', { maxParallel: 3 }, { 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await h.request('POST', { maxParallel: 3 }, { origin: 'http://localhost:4321' })).status, 200)
  } finally { await h.close() }
})

test('a slow configuration request body does not block a later complete save', async () => {
  const h = await host(); await h.state()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const slow = h.request('POST', { maxParallel: 3 }, {}, {
    async *[Symbol.asyncIterator]() { entered.resolve(); await release.promise; yield Buffer.from('{"maxParallel":3}') },
  })
  await entered.promise
  let timer
  try {
    const saved = await Promise.race([h.request('POST', { maxParallel: 4 }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('complete request was blocked by an unfinished body')), 1000) })])
    assert.equal(saved.status, 200)
  } finally {
    clearTimeout(timer)
    release.resolve(); await slow; await h.close()
  }
})

test('environment pins only the policy and numeric zero is a fixed budget', async () => {
  const h = await host('0'); await h.state()
  try {
    const initial = (await h.request('GET')).payload
    assert.equal(initial.mode, 'fixed')
    assert.equal(initial.threshold, 0)
    assert.equal(initial.locked, true)
    assert.equal((await h.request('POST', { mode: 'off' })).status, 409)
    const saved = await h.request('POST', { maxParallel: 3, models: { worker: { provider: 'local', model: 'cheap' } } })
    assert.equal(saved.status, 200)
    assert.equal(saved.payload.maxParallel, 3)
    assert.equal(saved.payload.models.worker.model, 'cheap')
    assert.equal(saved.payload.mode, 'fixed')
  } finally { await h.close() }
})

test('blank threshold cannot silently change a stored budget', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  const h = await host(); await h.state()
  try {
    assert.equal((await h.request('POST', { mode: 'fixed', threshold: '' })).status, 400)
    const saved = await h.request('POST', { mode: 'off' })
    assert.equal(saved.status, 200)
    assert.equal(saved.payload.threshold, 2)
  } finally { await h.close() }
})

test('configuration exposes authoritative ranges and rejects stale or concurrent revision saves', async () => {
  delete process.env.DSH_DELEGATION_FIRST
  const h = await host(); await h.state()
  try {
    await h.request('POST', { mode: 'auto', models: { routine: null, complex: null } })
    const initial = (await h.request('GET')).payload
    assert.deepEqual(initial.ranges.maxAttempts, { min: 1, max: 10 })
    assert.equal(initial.defaults.taskTimeoutMinutes, 120)
    assert.equal(initial.source.kind, 'file')
    assert.ok(initial.revision)
    assert.ok(initial.updatedAt > 0)
    const replies = await Promise.all([
      h.request('POST', { revision: initial.revision, maxParallel: 3 }),
      h.request('POST', { revision: initial.revision, maxParallel: 4 }),
    ])
    assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409])
    const conflict = replies.find(reply => reply.status === 409)
    assert.equal(conflict.payload.code, 'CONFIG_CONFLICT')
    assert.notEqual(conflict.payload.revision, initial.revision)
    const latest = (await h.request('GET')).payload
    assert.equal(latest.maxParallel, replies.find(reply => reply.status === 200).payload.maxParallel)
    const { writeFile } = await import('node:fs/promises')
    await writeFile(latest.file, JSON.stringify({ ...latest, maxParallel: 2 }), 'utf8')
    const external = await h.request('POST', { revision: latest.revision, maxParallel: 1 })
    assert.equal(external.status, 409)
    assert.equal(external.payload.maxParallel, 2)
  } finally { await h.close() }
})

test('modern DSH ToolRegistry getAll fallback keeps delegation availability accurate without schemas()', async () => {
  const h = await host(); await h.state()
  try {
    const tools = [...h.definitions.values()]
    delete h.ctx.tools.schemas
    h.ctx.tools.getAll = () => tools
    h.turn('核对配置')
    const state = await h.state()
    assert.equal(state.delegationAvailability.status, 'available')
    assert.deepEqual(state.delegationAvailability.missingTools, [])
  } finally { await h.close() }
})

test('failed apply_patch tracks actual patch targets and clears once the target file is patched or edited successfully', async () => {
  const h = await host(); await h.state(); h.turn('修改配置文件')
  try {
    const patchText = '*** Begin Patch\n*** Update File: src/locale/en_US.json\n@@\n- old\n+ new\n*** End Patch'
    assert.equal(h.call('apply_patch', 'patch-fail-1', h.agent, { input: patchText }), undefined)
    h.emit('tools/result', { name: 'apply_patch', callId: 'patch-fail-1', agent: h.agent, arguments: { input: patchText } },
      { isError: true, content: [{ type: 'text', text: 'Error: Patch rejected before any change' }] })
    let state = await h.state()
    assert.equal(state.execution.unresolvedChanges.length, 1)
    assert.equal(state.execution.unresolvedChanges[0].target, 'src/locale/en_US.json')

    // Subsequent edit on the same target clears the failed apply_patch entry
    assert.equal(h.call('edit', 'edit-ok-1', h.agent, { file_path: 'src/locale/en_US.json' }), undefined)
    h.emit('tools/result', { name: 'edit', callId: 'edit-ok-1', agent: h.agent, arguments: { file_path: 'src/locale/en_US.json' } },
      { isError: false, content: [{ type: 'text', text: 'updated' }] })
    state = await h.state()
    assert.deepEqual(state.execution.unresolvedChanges, [])
  } finally { await h.close() }
})

test('PRD build approval triggers a one-time phase reassessment reminder on the next gated write without blocking small direct work', async () => {
  const h = await host('auto'); await h.state()
  try {
    h.turn('先编写并评审 PRD 文档', 'req-prd')
    await h.decide('需求阶段先直接起草 PRD 文档。', 'new')

    // Reading a file mentioning readyForBuild must NOT arm a phase transition
    assert.equal(h.call('read', 'read-doc', h.agent, { file_path: 'docs/prd.md' }), undefined)
    h.emit('tools/result', { name: 'read', callId: 'read-doc', agent: h.agent, arguments: { file_path: 'docs/prd.md' } },
      { isError: false, content: [{ type: 'text', text: JSON.stringify({ readyForBuild: true }) }] })
    assert.equal(h.call('write', 'write-prd', h.agent, { file_path: 'docs/prd.md' }), undefined)
    const prdWritePost = await h.post('write-prd', 'ok', false)
    assert.equal(prdWritePost.additionalContexts, undefined)

    // User approves PRD and switches to build phase; coordinator keeps direct via continue
    h.turn('PRD 已确认，开始开工实现', 'msg-approve')
    await h.definitions.get('delegation_decide').execute({ relation: 'continue', messageId: 'msg-approve' },
      { agent: h.agent, callId: 'decide-continue', signal: new AbortController().signal })

    // devflow_prd_check returns readyForBuild: true
    assert.equal(h.call('devflow_prd_check', 'prd-check-1', h.agent, { prd: 'docs/prd.md' }), undefined)
    h.emit('tools/result', { name: 'devflow_prd_check', callId: 'prd-check-1', agent: h.agent, arguments: { prd: 'docs/prd.md' } },
      { isError: false, value: { ok: true, readyForBuild: true }, content: [{ type: 'text', text: '{"ok":true,"readyForBuild":true}' }] })

    // Next gated write is ALLOWED (not blocked!) and receives a one-time friendly phase reassessment reminder
    assert.equal(h.call('write', 'build-write-1', h.agent, { file_path: 'src/small-fix.js' }), undefined)
    const firstBuildPost = await h.post('build-write-1', 'written', false)
    assert.equal(firstBuildPost.additionalContexts?.length, 1)
    assert.equal(firstBuildPost.additionalContexts[0].source.kind, 'delegation-phase-reassess')
    assert.match(firstBuildPost.additionalContexts[0].content[0].text, /需求已转入编码实施阶段/)
    assert.match(firstBuildPost.additionalContexts[0].content[0].text, /delegation_decide\(\{?relation:"update"/)
    assert.match(firstBuildPost.additionalContexts[0].content[0].text, /delegation_plan\(.*start:true/)
    assert.match(firstBuildPost.additionalContexts[0].content[0].text, /小需求或需单步直做.*可继续直做/)

    // Subsequent edits in the same small direct task are neither blocked nor reminded again
    assert.equal(h.call('edit', 'build-edit-2', h.agent, { file_path: 'src/small-fix.js' }), undefined)
    const secondBuildPost = await h.post('build-edit-2', 'edited', false)
    assert.equal(secondBuildPost.additionalContexts, undefined)

    // Re-running devflow_prd_check on the same request does not re-arm the consumed one-time reminder
    h.emit('tools/result', { name: 'devflow_prd_check', callId: 'prd-check-2', agent: h.agent, arguments: { prd: 'docs/prd.md' } },
      { isError: false, value: { ok: true, readyForBuild: true }, content: [{ type: 'text', text: '{"ok":true,"readyForBuild":true}' }] })
    assert.equal(h.call('edit', 'build-edit-3', h.agent, { file_path: 'src/small-fix.js' }), undefined)
    assert.equal((await h.post('build-edit-3', 'edited', false)).additionalContexts, undefined)

    // Starting a new request and updating via delegation_decide clears pending reassessment without emitting stale reminder
    h.turn('开始第二个模块需求', 'req-2')
    await h.decide('先写第二个模块 PRD。', 'new')
    h.emit('tools/result', { name: 'devflow_prd_check', callId: 'prd-check-req2', agent: h.agent, arguments: { prd: 'docs/prd2.md' } },
      { isError: false, value: { readyForBuild: true }, content: [{ type: 'text', text: '{"readyForBuild":true}' }] })
    await h.definitions.get('delegation_decide').execute({ relation: 'update', mode: 'direct', reason: '只有单文件小改动，重判后仍直做。' },
      { agent: h.agent, callId: 'decide-reassess', signal: new AbortController().signal })
    assert.equal(h.call('write', 'req2-write', h.agent, { file_path: 'src/req2.js' }), undefined)
    assert.equal((await h.post('req2-write', 'written', false)).additionalContexts, undefined)
  } finally { await h.close() }
})

test('direct coordinator verification loop warns at 2, trips circuit breaker at 3, blocks 4th, ignores jobId polling, and resets on edit', async () => {
  const h = await host('auto'); await h.state()
  try {
    h.turn('直接修改并核验项目', 'req-verify')
    await h.decide('主控直接完成并核验。', 'new')

    // Polling an in-progress jobId never triggers notices or blocks
    for (let i = 0; i < 4; i++) {
      assert.equal(h.call('devflow_verify', 'poll-' + i, h.agent, { jobId: 'job-active' }), undefined)
      const pollBody = JSON.stringify({ jobId: 'job-active', status: 'running', prd: 'prd.md' })
      const postRes = await h.post('poll-' + i, pollBody, false)
      assert.equal(postRes.additionalContexts, undefined)
      h.emit('tools/result', { name: 'devflow_verify', callId: 'poll-' + i, agent: h.agent, arguments: { jobId: 'job-active' } },
        { isError: false, content: [{ type: 'text', text: pollBody }] })
    }

    const runVerify = async (callId, jobId, ts, testStatus = 'failed') => {
      const args = { prd: 'prd.md' }
      assert.equal(h.call('devflow_verify', callId, h.agent, args), undefined)
      const payload = {
        jobId,
        timestamp: ts,
        receiptPath: `/tmp/${jobId}.json`,
        prd: 'prd.md',
        inputSha256: 'hash-123',
        build: { status: 'passed' },
        test: { status: testStatus },
        hygiene: { status: 'passed' },
        acceptance: { pendingIds: ['AC-1'] },
      }
      const postRes = await h.post(callId, JSON.stringify(payload), false)
      h.emit('tools/result', { name: 'devflow_verify', callId, agent: h.agent, arguments: args },
        { isError: false, value: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] })
      return postRes
    }

    // 1st run -> no warning
    assert.equal((await runVerify('v-1', 'j-1', '2026-12-14T10:00:00Z')).additionalContexts, undefined)
    // 2nd identical fingerprint -> advisory reminder with checkOnly suggestion
    const second = await runVerify('v-2', 'j-2', '2026-12-14T10:01:00Z')
    assert.equal(second.additionalContexts?.length, 1)
    assert.equal(second.additionalContexts[0].source.kind, 'delegation-verify-notice')
    assert.match(second.additionalContexts[0].content[0].text, /checkOnly:\s*true/)
    // 3rd identical fingerprint -> circuit breaker context listing blockers
    const third = await runVerify('v-3', 'j-3', '2026-12-14T10:02:00Z')
    assert.equal(third.additionalContexts?.length, 1)
    assert.equal(third.additionalContexts[0].source.kind, 'delegation-verify-stalled')
    assert.match(third.additionalContexts[0].content[0].text, /熔断/)
    assert.match(third.additionalContexts[0].content[0].text, /test=failed/)
    assert.match(third.additionalContexts[0].content[0].text, /AC-1/)

    // 4th attempt is blocked in tools/guard before execution
    assert.match(h.call('devflow_verify', 'v-4-blocked', h.agent, { prd: 'prd.md' }), /熔断/)

    // A successful code edit clears the block & count
    assert.equal(h.call('edit', 'fix-code', h.agent, { file_path: 'src/app.js' }), undefined)
    assert.equal((await h.post('fix-code', 'updated', false)).additionalContexts, undefined)
    h.emit('tools/result', { name: 'edit', callId: 'fix-code', agent: h.agent, arguments: { file_path: 'src/app.js' } },
      { isError: false, content: [{ type: 'text', text: 'updated' }] })

    // Next verify is allowed again and starts fresh at count = 1
    assert.equal((await runVerify('v-5', 'j-5', '2026-12-14T10:03:00Z')).additionalContexts, undefined)
  } finally { await h.close() }
})
