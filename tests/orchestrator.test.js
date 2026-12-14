import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createOrchestrator, DEFAULT_OPTIONS } from '../orchestrator.js'
import { buildCompletion, buildDelivery } from '../completion.js'

const cleanup = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()() })
const tick = () => new Promise(resolve => setTimeout(resolve, 15))
async function waitFor(predicate) {
  for (let i = 0; i < 150; i++) { if (predicate()) return; await tick() }
  assert.ok(predicate(), 'the expected public task state did not arrive')
}
const card = (id, overrides = {}) => {
  const complexity = overrides.complexity ?? 'routine'
  return {
    id, title: id, instructions: '检查指定文件，给出具体结果', scope: '只检查当前任务',
    outputs: ['result.txt'], writes: [], dependsOn: [], complexity,
    reviewPolicy: complexity === 'complex' ? 'independent' : 'coordinator',
    reviewReason: complexity === 'complex' ? '复杂任务需要独立审查' : '常规任务由主控直接验证验收',
    criteria: ['交付物存在且内容符合要求'], checks: [{ tool: 'read', arguments: { path: 'result.txt' } }], ...overrides,
  }
}

test('a plan cannot omit an original requirement from its task coverage', async () => {
  const f = await fixture()
  await assert.rejects(f.execute('delegation_plan', {
    goal: '实现检索与真实改写', decisionReason: '两个功能由执行者实现，主控验证。',
    requirements: [
      { id: 'R1', text: '资料检索已接入聊天', evidence: 'execution' },
      { id: 'R2', text: '真实模型完成改写', evidence: 'execution' },
    ],
    tasks: [card('retrieval', { criteria: ['资料检索已接入聊天'], requirementIds: ['R1'],
      checks: [{ tool: 'pwsh', arguments: { command: 'node retrieval.test.js' } }] })],
  }), /R2.*未覆盖|未覆盖.*R2/)
  assert.equal(f.snapshot(), undefined)
  assert.equal(f.pending.length, 0)
})

test('replacing a plan in the same request preserves original requirement identities after reload', async () => {
  const f = await fixture()
  const requirements = [{ id: 'R1', text: '检索接入聊天', evidence: 'static' }, { id: 'R2', text: '真实改写', evidence: 'static' }]
  await f.execute('delegation_plan', { goal: '实现两个要求', decisionReason: '执行者实现，主控核对。', requirements,
    tasks: [card('a', { criteria: requirements.map(item => item.text), requirementIds: ['R1', 'R2'] })] })
  await f.cancel({ reason: '取消本次执行计划，稍后继续原需求' })
  await f.reload()
  await assert.rejects(f.execute('delegation_plan', { goal: '只实现检索', relation: 'update', decisionReason: '继续原需求。', requirements: requirements.slice(0, 1),
    tasks: [card('a', { criteria: ['检索接入聊天'], requirementIds: ['R1'] })] }), /R2.*不能.*删|不能.*删.*R2/)
  assert.equal(f.snapshot().tasks[0].criteria.length, 2)
})

test('a completed subplan without original requirement coverage has only a plan receipt', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [
    { criterionId: 'C1', finding: '已核对本任务交付物', evidence: [proof.results[0].ref] },
  ] })
  assert.equal(f.snapshot().completion.scope, 'plan')
  assert.equal(f.snapshot().completion.coverage.status, 'untracked')
  const output = f.render('delegation_status', {}, await f.execute('delegation_status'))
  assert.match(output, /当前计划|本计划/)
  assert.match(output, /完整需求.*待核对|未登记.*需求/)
})

test('a supplement extends the original requirement ledger and preserves acceptance bindings on reload', async () => {
  const f = await fixture()
  await f.execute('delegation_plan', { goal: '完成文章', decisionReason: '执行者写作，主控核对。',
    requirements: [{ id: 'R1', text: '正文内容正确', evidence: 'static' }],
    tasks: [card('article', { criteria: ['正文内容正确'], requirementIds: ['R1'] })] })
  await f.execute('delegation_run')
  const childId = f.snapshot().tasks[0].childId
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'supplement', source: { kind: 'user' }, content: [{ type: 'text', text: '请加一段使用说明' }] } })
  await f.execute('delegation_decide', { relation: 'update', messageId: 'supplement', mode: 'delegate', reason: '在原文补充说明。' })
  await f.execute('delegation_control', { action: 'steer', taskId: 'article', inputIds: ['supplement'], message: '原文补充使用说明。', additionalCriteria: ['正文包含使用说明'] })
  assert.equal(f.snapshot().tasks[0].childId, childId)
  assert.equal(f.snapshot().requirements.length, 2)
  assert.equal(f.snapshot().tasks[0].acceptance.length, 2)
  assert.deepEqual(f.snapshot().tasks[0].requirementIds, ['R1', 'R2'])
  await f.reload()
  assert.equal(f.snapshot().requirements[1].text, '正文包含使用说明')
  assert.equal((await f.execute('delegation_status')).context.requirements.items.length, 2)
})

test('a short supplement does not force a registration recovery turn while the plan is active', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  await f.execute('delegation_run')
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'short-supplement', source: { kind: 'user' },
    content: [{ type: 'text', text: '补充一下' }] } })
  const waiting = f.endTurn()
  await tick()
  assert.equal(f.parent.injected.some(message => message.source?.kind === 'delegation-decision-recovery'), false)
  await f.report(0, { status: 'DONE', summary: '原任务已执行', report: '等待主控核对补充和交付物。' })
  f.pending[0].resolve({ stopReason: 'completed', output: [] })
  await waiting
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
})

test('original requirements need their own bound evidence before the request receipt is verified', async () => {
  const f = await fixture()
  await writeFile(path.join(f.directory, 'result.txt'), 'verified document')
  const requirements = [{ id: 'R1', text: '正文完整', evidence: 'static' }, { id: 'R2', text: '相关验证已实际执行', evidence: 'execution' }]
  await f.execute('delegation_plan', { directory: f.directory, goal: '交付并验证正文', decisionReason: '执行者整理内容，主控验证。', requirements,
    tasks: [card('article', { criteria: requirements.map(item => item.text), requirementIds: ['R1', 'R2'],
      acceptance: [{ criterionId: 'C1', evidence: 'static', checks: [0] }, { criterionId: 'C2', evidence: 'execution', checks: [1] }],
      checks: [{ tool: 'read', arguments: { path: 'result.txt' } }, { tool: 'pwsh', arguments: { command: 'node check-document.js' } }] })] })
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  assert.equal(f.snapshot().coverage.status, 'pending')
  const proof = await f.execute('delegation_verify', { taskId: 'article' })
  await f.execute('delegation_review', { taskId: 'article', verdict: 'accept', findings: proof.results.map((result, index) => ({
    criterionId: 'C' + (index + 1), status: 'pass', finding: '已依据对应验证结果核对', evidence: [result.ref],
  })) })
  assert.equal(f.snapshot().completion.coverage.status, 'verified')
  assert.deepEqual(f.snapshot().completion.coverage.items.map(item => [item.id, item.status]), [['R1', 'pass'], ['R2', 'pass']])
  const archive = await f.engine.readArchive(f.snapshot().archive.id)
  assert.match(archive.markdown, /R1：正文完整；已验收/)
  await f.reload()
  assert.equal(f.snapshot().coverage.passed, 2)
})

test('managed read guidance precedes shell attempts and a supplement steers the same worker', async () => {
  const f = await fixture(); await f.plan([card('ui', { writes: ['client.js'], outputs: ['client.js'] })]); await f.execute('delegation_run')
  const childId = f.snapshot().tasks[0].childId
  assert.match(f.engine.summary(f.parent.id), /read\/grep\/glob/)
  const denial = f.engine.coordinatorWriteBlock({ agent: f.parent, name: 'pwsh', arguments: { command: 'Select-String client.js alignment' } })
  assert.match(denial, /read\/grep\/glob/)
  assert.match(denial, /delegation_control.*steer/)
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'layout-update', source: { kind: 'user' }, content: [{ type: 'text', text: '补充折叠和对齐要求' }] } })
  await f.execute('delegation_decide', { relation: 'update', messageId: 'layout-update', mode: 'delegate', reason: '由原执行者继续修正同一页面。' })
  await f.execute('delegation_control', { action: 'steer', taskId: 'ui', inputIds: ['layout-update'], message: '按补充要求修正原页面。', additionalCriteria: ['任务卡可折叠且左右对齐'] })
  assert.equal(f.snapshot().tasks[0].childId, childId)
  assert.equal(f.pending.length, 1)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.ok(f.snapshot().tasks[0].criteria.includes('任务卡可折叠且左右对齐'))
})

test('ordinary command failures on a readonly plan do not claim shell write protection', async () => {
  const f = await fixture(); await f.plan([card('readonly')])
  const exec = { agent: f.parent, name: 'pwsh', callId: 'command-failed', arguments: { command: 'invalid command' } }
  assert.equal(f.engine.coordinatorWriteBlock(exec), undefined)
  f.engine.recordCoordinationFailure(exec, 'command not found')
  assert.doesNotMatch(f.snapshot().coordinationIssue.nextAction, /普通 pwsh\/bash 暂不可用/)
  assert.doesNotMatch(f.engine.summary(f.parent.id), /普通 pwsh\/bash 暂不可用/)
})

test('nested project directory binds write protection, verification and delivery to the same files', async () => {
  const f = await fixture(), project = path.join(f.directory, 'project')
  await mkdir(project); f.parent.session.header.cwd = f.directory
  const verified = []
  const execute = f.ctx.tools.execute.bind(f.ctx.tools)
  f.ctx.tools.execute = exec => { verified.push(exec.arguments); return execute(exec) }
  const result = await f.execute('delegation_plan', { directory: 'project', start: true, goal: '实现已确认的页面',
    decisionReason: '方案已确定，由执行者实现和自测，主控验证。', tasks: [card('ui', { writes: ['client.js'], outputs: ['client.js'],
      checks: [{ tool: 'read', arguments: { file_path: 'client.js' } }, { tool: 'pwsh', arguments: { command: 'node --test' } }] })] })
  assert.equal(result.plan.cwd, project)
  assert.deepEqual(result.plan.tasks[0].writes, [path.join(project, 'client.js')])
  assert.equal(f.calls[0].request.cwd, project)
  assert.equal(f.parent.session.header.cwd, f.directory, 'verification must not change the coordinator session directory')
  assert.match(f.engine.coordinatorWriteBlock({ agent: f.parent, name: 'edit', arguments: { file_path: path.join(project, 'client.js') } }), /重叠/)
  assert.equal(f.engine.coordinatorWriteBlock({ agent: f.parent, name: 'edit', arguments: { file_path: 'unrelated.js' } }), undefined)
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'ui' })
  assert.equal(verified[0].file_path, path.join(project, 'client.js'))
  assert.equal(verified[1].workdir, project)
  await f.execute('delegation_review', { taskId: 'ui', verdict: 'accept', findings: [{ criterion: 0, finding: '已核对', evidence: proof.results.map(item => item.ref) }] })
  assert.equal((await buildDelivery(f.snapshot(), f.snapshot().completion)).files[0].path, path.join(project, 'client.js'))
})

test('relative task paths with a conflicting check directory are rejected before recording or dispatch', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await assert.rejects(f.execute('delegation_plan', { start: true, goal: '实现子工程', decisionReason: '方案已定，执行者实现。',
    tasks: [card('ui', { writes: ['client.js'], outputs: ['client.js'], checks: [{ tool: 'pwsh', arguments: { command: 'node --test', workdir: path.join(f.directory, 'project') } }] })] }), /directory.*目录|目录.*directory/)
  assert.equal(f.calls.length, 0)
  assert.equal(f.snapshot(), undefined)
  assert.equal(f.engine.decisionFor(f.parent.id), null)
})

test('an explicit project directory scopes searches and cannot move a continued plan', async () => {
  const f = await fixture(), project = path.join(f.directory, 'project')
  await mkdir(project); f.parent.session.header.cwd = f.directory
  const result = await f.execute('delegation_plan', { directory: project, goal: '查阅子工程', decisionReason: '独立查阅子工程。', tasks: [card('a', {
    checks: [{ tool: 'grep', arguments: { pattern: 'verified' } }, { tool: 'glob', arguments: { pattern: '*.js' } }] })] })
  assert.deepEqual(result.plan.tasks[0].checks.map(check => check.arguments.path), [project, project])
  await assert.rejects(f.execute('delegation_plan', { relation: 'continue', directory: f.directory, goal: '继续', tasks: [card('ignored')] }), /目录.*不能|不能.*目录/)
  assert.equal(f.snapshot().cwd, project)
})

test('plan tool describes message binding and mode transitions before the first call', async () => {
  const f = await fixture(), properties = f.definition('delegation_plan').parameters.properties
  assert.match(properties.relation.description, /continue.*沿用.*update/)
  assert.match(properties.decisionReason.description, /待关联.*必填/)
  assert.match(properties.directory.description, /父会话.*子工程/)
  await f.execute('delegation_decide', { mode: 'direct', reason: '先由主控设计。' })
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'implement', source: { kind: 'user' }, content: [{ type: 'text', text: '按方案开始实现' }] } })
  await assert.rejects(f.execute('delegation_plan', { relation: 'continue', goal: '实现', tasks: [card('a')] }), /decisionReason.*update/)
  const result = await f.execute('delegation_plan', { relation: 'update', messageId: 'implement', decisionReason: '设计已定，执行者实现，主控验收。', start: true, goal: '实现', tasks: [card('a')] })
  assert.equal(result.plan.decision.mode, 'delegate')
  assert.equal(f.calls.length, 1)
})

const malformedArguments = (tool = 'delegation_plan', raw = '{"checks":[{"arguments":{"command":"echo 1","tool":"pwsh"}]}') => {
  let detail
  try { JSON.parse(raw) } catch (error) { detail = error.message }
  return { code: 'MALFORMED_RESPONSE', message: `Tool call "${tool}": ${detail}\n\nReceived arguments:\n${raw}` }
}

async function acceptedDelivery(options = {}, delivery = { summary: '文章及改动已核对。', inlineFiles: ['article.md'] }) {
  const f = await fixture({ ...options, beforeResult: async (exec, value) => {
    if (exec.name === 'delegation_review') {
      exec.agent.session.append('assistant/message', { turn: 1, step: 1,
      message: { id: 'review-message', role: 'assistant', source: { kind: 'model', provider: 'local', model: 'parent' },
        content: [...(!options.noReviewText ? [{ type: 'text', text: '实际结果已核对，提交验收。' }] : []),
          { type: 'tool-call', id: exec.callId, name: exec.name, arguments: JSON.stringify(exec.arguments) }] } })
      exec.agent.session.append('tool/call', { turn: 1, step: 1, callId: exec.callId, name: exec.name, arguments: JSON.stringify(exec.arguments) })
    }
    await options.beforeResult?.(exec, value)
  } })
  f.parent.session.header.cwd = f.directory
  await writeFile(path.join(f.directory, 'article.md'), '# 已验收文章\n\n这是应直接展示给用户的完整正文。')
  await f.plan([card('article', { outputs: ['article.md'] })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'article' })
  await f.execute('delegation_review', { taskId: 'article', verdict: 'accept', ...(delivery ? { delivery } : {}),
    findings: [{ criterionId: 'C1', finding: '实际内容符合要求', evidence: [proof.results[0].ref] }] })
  return f
}

test('accepted work is delivered through an identified native delivery record before the coordinator finishes', async () => {
  const f = await acceptedDelivery()
  assert.equal(f.snapshot().delivery.status, 'pending')
  await f.endTurn()
  const delivery = f.snapshot().delivery
  assert.equal(delivery.status, 'delivered')
  const messages = f.parent.session.appended.filter(event => event.data.source?.kind === 'delegation-delivery')
  assert.equal(messages.length, 1)
  assert.equal(messages[0].type, 'deliverables/presented', 'program output uses the native delivery event without fabricating a model step')
  assert.equal(messages[0].data.messageId, delivery.messageId)
  assert.equal(messages[0].data.turn, 1)
  assert.equal(messages[0].data.source.receiptId, f.snapshot().completion.id)
  assert.equal(messages[0].data.callId, delivery.callId)
  assert.equal(messages[0].intent, undefined)
  assert.match(delivery.documents[0].content, /完整正文/)
  assert.equal(delivery.files[0].path, path.join(f.directory, 'article.md'))
  assert.equal(f.calls.length, 1)
  assert.equal(f.snapshot().recovery.used, 0)
})

test('failed native delivery flush keeps acceptance and retries the same record without duplication', async () => {
  const f = await acceptedDelivery(), get = f.ctx.get.bind(f.ctx)
  let writes = 0
  f.ctx.get = name => name === 'sessions' ? { async flush() { if (++writes === 1) throw new Error('temporary session storage failure'); return true } } : get(name)
  await f.endTurn()
  assert.equal(f.snapshot().delivery.status, 'failed')
  assert.equal(f.snapshot().completion.outcome, 'completed')
  await f.endTurn()
  assert.equal(f.snapshot().delivery.status, 'delivered')
  assert.equal(writes, 2)
  assert.equal(f.parent.session.appended.filter(event => event.type === 'deliverables/presented').length, 1)
})

test('a failed final delivery preserves acceptance and retries only the same delivery after reload', async () => {
  const f = await acceptedDelivery(), append = f.parent.session.append
  const receiptId = f.snapshot().completion.id
  f.parent.session.append = function (type, data, intent) {
    if (data.source?.kind === 'delegation-delivery') throw new Error('交付消息暂时无法写入')
    return append.call(this, type, data, intent)
  }
  await f.endTurn()
  assert.equal(f.snapshot().delivery.status, 'failed')
  assert.match(f.snapshot().delivery.error, /无法写入/)
  assert.equal(f.snapshot().completion.id, receiptId)
  const messageId = f.snapshot().delivery.messageId
  f.parent.session.append = append
  await f.reload(); await f.endTurn()
  assert.equal(f.snapshot().delivery.status, 'delivered')
  assert.equal(f.snapshot().delivery.messageId, messageId)
  assert.equal(f.snapshot().completion.id, receiptId)
  assert.equal(f.pending.length, 1)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('a committed delivery is recovered from the native journal without publishing a duplicate', async () => {
  const f = await acceptedDelivery(); await f.endTurn()
  const messageId = f.snapshot().delivery.messageId
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    stored.plans[0].delivery.status = 'pending'
    await writeFile(file, JSON.stringify(stored))
  })
  await f.endTurn(); await f.endTurn()
  assert.equal(f.snapshot().delivery.status, 'delivered')
  assert.equal(f.parent.session.appended.filter(event => event.data.messageId === messageId).length, 1)
})

test('a changed deliverable is withheld until the original task is verified and accepted again', async () => {
  const f = await acceptedDelivery({}, null)
  const original = f.snapshot(), output = path.join(f.directory, 'article.md')
  await writeFile(output, '# 主控继续修改后的内容')
  await f.endTurn()

  assert.equal(f.snapshot().status, 'review')
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.snapshot().tasks[0].checks[0].result, null)
  assert.equal(await f.engine.readDelivery(f.parent.id, original.delivery.anchorSeq), null)
  assert.equal(f.parent.session.appended.some(event => event.type === 'deliverables/presented'), false)

  const proof = await f.execute('delegation_verify', { taskId: 'article' })
  await f.execute('delegation_review', { taskId: 'article', verdict: 'accept',
    findings: [{ criterionId: 'C1', finding: '已核对修改后的产物', evidence: [proof.results[0].ref] }] })
  await f.endTurn()
  assert.equal(f.snapshot().archive.id, original.archive.id)
  assert.notEqual(f.snapshot().completion.id, original.completion.id)
  assert.equal(f.snapshot().delivery.status, 'delivered')
  assert.equal(f.pending.length, 1)
  const messages = f.parent.session.appended.filter(event => event.type === 'deliverables/presented')
  assert.deepEqual(messages.map(event => event.data.source.receiptId), [f.snapshot().completion.id])
})

test('a second plan in the same turn preserves and sends both accepted deliveries once', async () => {
  const f = await acceptedDelivery({}, null)
  const first = f.snapshot()
  assert.equal(first.delivery.status, 'pending')
  await writeFile(path.join(f.directory, 'second.md'), '# 第二阶段的产物')
  await f.execute('delegation_plan', { goal: '处理同一需求的下一阶段', relation: 'continue',
    decisionReason: '由执行者核对下一阶段并返回产物', start: true, tasks: [card('second', { outputs: ['second.md'] })] })
  await f.complete(1, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'second' })
  await f.execute('delegation_review', { taskId: 'second', verdict: 'accept',
    findings: [{ criterionId: 'C1', finding: '已核对第二阶段', evidence: [proof.results[0].ref] }] })
  await f.endTurn(); await f.endTurn()

  const bundles = f.parent.session.appended.filter(event => event.type === 'deliverables/presented').map(event => event.data)
  assert.deepEqual(bundles.map(bundle => [bundle.turn, bundle.source.receiptId, bundle.files[0].path]), [
    [1, first.completion.id, path.join(f.directory, 'article.md')],
    [1, f.snapshot().completion.id, path.join(f.directory, 'second.md')],
  ])
  assert.equal((await f.engine.readArchive(first.archive.id)).plan.delivery.status, 'delivered')
  assert.equal((await f.engine.readDelivery(f.parent.id, first.delivery.anchorSeq)).receiptId, first.completion.id)
  assert.equal(f.pending.length, 2)
})

test('both accepted stages stay attached to the same final reply after reload', async () => {
  const f = await acceptedDelivery({ noReviewText: true }, null)
  const firstArchive = f.snapshot().archive.id
  const first = f.snapshot().delivery
  assert.equal(first.anchorSeq, null)
  await writeFile(path.join(f.directory, 'second.md'), '第二阶段')
  await f.execute('delegation_plan', { goal: '继续本轮下一阶段', relation: 'continue', start: true,
    decisionReason: '核对另一份产物。', tasks: [card('second', { outputs: ['second.md'] })] })
  await f.complete(1, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'second' })
  await f.execute('delegation_review', { taskId: 'second', verdict: 'accept',
    findings: [{ criterionId: 'C1', finding: '符合要求', evidence: [proof.results[0].ref] }] })
  const second = f.snapshot().delivery
  const { seq } = f.parent.session.append('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '两阶段完成' }] } })
  await f.endTurn()
  await f.emit('session/event', f.parent, { type: 'turn/end', seq: seq + 2, data: { turn: 1, reason: { kind: 'completed' } } })
  await f.reload()
  assert.equal((await f.engine.readArchive(firstArchive)).plan.delivery.anchorSeq, seq)
  assert.deepEqual((await f.engine.readDeliveries(f.parent.id, seq)).map(item => item.receiptId), [first.receiptId, second.receiptId])
  assert.equal((await f.engine.readDelivery(f.parent.id, seq)).receiptId, second.receiptId)
})

test('a legacy developer delivery is recognized without publishing a second native record', async () => {
  const f = await acceptedDelivery(), delivery = f.snapshot().delivery
  f.parent.session.append('developer/message', { turn: 1, step: 1, message: { id: delivery.messageId, role: 'developer',
    source: { kind: 'delegation-delivery', receiptId: delivery.receiptId }, content: [{ type: 'text', text: '已有交付记录' }] } }, { surfaceOp: 'append' })
  await f.endTurn()
  assert.equal(f.snapshot().delivery.status, 'delivered')
  assert.equal(f.parent.session.appended.filter(event => event.type === 'deliverables/presented').length, 0)
  assert.equal(f.parent.session.appended.filter(event => event.data.message?.id === delivery.messageId).length, 1)
})

test('delivery lookup stays bound to its original session and reply after a newer plan replaces the active plan', async () => {
  const f = await acceptedDelivery(); await f.endTurn()
  const delivery = f.snapshot().delivery
  assert.equal((await f.engine.readDelivery(f.parent.id, delivery.anchorSeq)).receiptId, delivery.receiptId)
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'another-request', source: { kind: 'user' }, content: '另一项需求' } })
  await f.execute('delegation_decide', { relation: 'new', messageId: 'another-request', mode: 'delegate', reason: '执行另一项独立任务。' })
  await f.plan([card('another')])
  const archived = await f.engine.readDelivery(f.parent.id, delivery.anchorSeq)
  assert.equal(archived.messageId, delivery.messageId)
  assert.match(archived.documents[0].content, /完整正文/)
  assert.equal(await f.engine.readDelivery('unrelated-session', delivery.anchorSeq), null)
  await assert.rejects(f.engine.readDelivery(f.parent.id, -1), /交付|序号/)
})

test('inline delivery is restricted to planned outputs and failed acceptance cannot publish a delivery', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', delivery: { inlineFiles: ['unrelated-secret.txt'] },
    findings: [{ criterionId: 'C1', finding: '内容符合要求', evidence: [proof.results[0].ref] }] }), /交付|产物/)
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.snapshot().delivery, undefined)
})

test('a bounded inline preview ends at a complete UTF-8 character', async () => {
  const f = await fixture()
  const file = path.join(f.directory, 'article.md')
  const prefix = 'a'.repeat(128 * 1024 - 1)
  await writeFile(file, prefix + '中文')
  const delivery = await buildDelivery({ sessionId: f.parent.id, cwd: f.directory },
    { id: 'preview', deliverables: [{ taskId: 'document', title: '正文', paths: [file] }] }, { inlineFiles: [file] })
  assert.equal(delivery.documents[0].truncated, true)
  assert.equal(delivery.documents[0].content, prefix)
})

test('inline delivery never resolves a missing project directory against the plugin process directory', async () => {
  const delivery = await buildDelivery({ sessionId: 'legacy-session', goal: '展示已验收文件' }, {
    id: 'legacy-receipt', outcome: 'completed', accepted: 1, total: 1, remaining: [],
    deliverables: [{ taskId: 'a', title: '文章', paths: ['completion.js'] }],
  }, { inlineFiles: ['completion.js'] })
  assert.equal(delivery.documents[0].content, '')
  assert.match(delivery.documents[0].error, /工作目录/)
})

test('truncated argument recovery identifies the tail and lets the host handle exhausted or aborted retries', async () => {
  const f = await fixture()
  const failure = malformedArguments('delegation_plan', '{"goal":"' + 'x'.repeat(800) + 'TRUNCATED_HERE')
  const recover = signal => f.emit('agent/request-error', { agent: f.parent, failure, signal }, () => 'handled downstream')
  assert.equal(await recover(AbortSignal.abort()), 'handled downstream')
  assert.deepEqual(await recover(), { kind: 'retry' })
  assert.match(f.engine.requestContext('parent').argumentRecovery.excerpt, /TRUNCATED_HERE$/)
  assert.deepEqual(await recover(), { kind: 'retry' })
  assert.equal(await recover(), 'handled downstream')
})

test('malformed delegation arguments retry in the same coordinator with durable feedback before a plan exists', async () => {
  const f = await fixture()
  const recover = () => f.emit('agent/request-error', { agent: f.parent, turn: 1, step: 1,
    failure: malformedArguments(), signal: new AbortController().signal }, () => undefined)
  assert.deepEqual(await recover(), { kind: 'retry' })
  assert.equal(f.pending.length, 0)
  assert.equal(f.snapshot(), undefined)
  let recovery = f.engine.requestContext('parent').argumentRecovery
  assert.equal(recovery.used, 1)
  assert.equal(recovery.status, 'retrying')
  assert.equal(f.parent.session.appended.length, 1)
  assert.equal(f.parent.session.appended[0].type, 'user/message')
  assert.match(JSON.stringify(f.parent.session.appended[0].data), /JSON.*未执行|未执行.*JSON/)
  await f.reload()
  assert.deepEqual(await recover(), { kind: 'retry' })
  assert.equal((await f.execute('delegation_status')).plan, null)
  assert.equal(await recover(), undefined)
  recovery = f.engine.requestContext('parent').argumentRecovery
  assert.equal(recovery.used, 2)
  assert.equal(recovery.status, 'exhausted')
  assert.equal(f.parent.session.appended.length, 2)
  assert.equal(f.pending.length, 0)
})

test('classifying the original user message and successfully calling a tool do not reset its argument recovery budget', async () => {
  const f = await fixture()
  f.emit('session/event', f.parent, { type: 'user/message', data: {
    id: 'new-writing-request', source: { kind: 'user' }, content: [{ type: 'text', text: '写出完整文章' }] } })
  const recover = () => f.emit('agent/request-error', { agent: f.parent, failure: malformedArguments(),
    signal: new AbortController().signal }, () => undefined)
  await recover()
  await f.execute('delegation_plan', { relation: 'new', decisionReason: '执行者完成正文，主控验证验收。', goal: '完成文章', tasks: [card('a')] })
  f.emit('session/event', f.parent, { type: 'tool/call', data: { name: 'delegation_plan' } })
  assert.equal(f.engine.requestContext('parent').argumentRecovery.status, 'parsed')
  assert.equal(f.engine.requestContext('parent').argumentRecovery.used, 1)
  await recover()
  assert.equal(await recover(), undefined)
  assert.equal(f.engine.requestContext('parent').argumentRecovery.used, 2)
})

test('argument recovery ignores service errors, valid JSON, unowned tools, disabled plugins and cancelled signals', async () => {
  for (const failure of [{ ...malformedArguments(), code: 'AUTH' }, malformedArguments('write'),
    malformedArguments('delegation_plan', '{"start":true}'), { code: 'MALFORMED_RESPONSE', message: 'Unexpected provider response' }]) {
    const f = await fixture()
    let fallback = 0
    assert.equal(await f.emit('agent/request-error', { agent: f.parent, failure, signal: new AbortController().signal }, () => { fallback++; return 'fallback' }), 'fallback')
    assert.equal(fallback, 1)
    assert.equal(f.parent.session.appended.length, 0)
  }
  for (const disabled of [false, true]) {
    const f = await fixture({ enabled: !disabled })
    assert.equal(await f.emit('agent/request-error', { agent: f.parent, failure: malformedArguments(),
      signal: disabled ? new AbortController().signal : AbortSignal.abort() }, () => undefined), undefined)
    assert.equal(f.parent.session.appended.length, 0)
    assert.equal(f.pending.length, 0)
  }
})

test('explicit coordinator review decouples execution complexity without bypassing evidence acceptance', async () => {
  const f = await fixture()
  const reason = '资料范围较大但交付仅为可核对的编辑建议，由主控验证验收。'
  await f.plan([card('a', { complexity: 'complex', reviewPolicy: 'coordinator', reviewReason: reason })])
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  assert.equal(f.snapshot().tasks[0].reviewPolicy, 'coordinator')
  assert.equal(f.snapshot().tasks[0].audit, undefined)
  assert.equal(f.pending.length, 1)
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [] }), /验证/)
  await f.reload()
  assert.equal(f.snapshot().tasks[0].reviewReason, reason)
  const state = await f.execute('delegation_status')
  assert.match(f.render('delegation_status', {}, state), /coordinator/)
  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '实际内容符合要求', evidence: [proof.results[0].ref] }] })
  assert.equal(f.snapshot().completion.outcome, 'completed')
  const saved = await f.engine.readArchive(f.snapshot().archive.id)
  assert.match(saved.markdown, /审查方式：主控验证验收/)
  assert.ok(saved.markdown.includes(reason))
})

test('worker and reviewer activations carry the current contract and the same legacy request without duplicate dispatch', async () => {
  const f = await fixture()
  await f.execute('delegation_plan', { directory: f.directory, goal: '核对隔离文件', decisionReason: '执行者核对，独立审查后由主控验收。',
    tasks: [card('a', { complexity: 'complex' })] })
  await f.execute('delegation_run')
  const check = (spec, model) => {
    assert.equal(spec.parent, f.parent, 'rc.3 reads the live parent from the top level')
    assert.equal(spec.cwd, f.directory)
    assert.equal(spec.maxDepth, 1)
    assert.equal(spec.agentOptions.model, model)
    assert.ok(spec.prompt[0].text.length > 0)
    for (const field of ['parent', 'cwd', 'maxDepth', 'agentOptions', 'prompt']) {
      assert.equal(spec.request[field], spec[field], 'legacy and current contracts must carry the same ' + field)
    }
  }
  check(f.calls[0], 'cheap')
  await f.complete(0, { stopReason: 'completed', output: [] })
  check(f.calls[1], 'parent')
  assert.equal(f.snapshot().tasks[0].audit.status, 'running')
  assert.equal(f.calls.length, 2, 'one worker and one reviewer are admitted exactly once')
})

test('explicit independent review remains mandatory for routine execution and preserves the dispatcher model', async () => {
  const f = await fixture()
  await f.plan([card('a', { reviewPolicy: 'independent', reviewReason: '改动虽少但影响权限边界，须独立审查。' })])
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  assert.equal(f.snapshot().tasks[0].audit.status, 'running')
  assert.equal(f.calls[1].request.agentOptions.model, 'parent')
  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  const accept = () => f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '实际验证通过', evidence: [proof.results[0].ref] }] })
  await assert.rejects(accept(), /独立审查/)
  await f.finishAudit(1, { specVerdict: 'pass', qualityVerdict: 'pass', issues: [] })
  await accept()
  assert.equal(f.snapshot().completion.outcome, 'completed')
})

test('review policy choices require a valid explicit reason before any dispatch', async () => {
  for (const fields of [
    { reviewPolicy: 'skip', reviewReason: '不能跳过验收' },
    { reviewPolicy: 'coordinator', reviewReason: undefined },
    { reviewPolicy: 'independent', reviewReason: ' ' },
    { reviewPolicy: undefined, reviewReason: '缺少对应方式' },
    { reviewPolicy: undefined, reviewReason: undefined },
  ]) {
    const f = await fixture()
    await assert.rejects(f.plan([card('a', fields)]), /reviewPolicy|审查/)
    assert.equal(f.pending.length, 0)
  }
})

test('fix dispatch and re-review carry only the affected criteria and reports instead of the entire specification', async () => {
  const f = await fixture()
  await f.plan([card('a', { complexity: 'complex', instructions: 'UNRELATED_FULL_SPEC '.repeat(250),
    criteria: ['返回包含必要字段', 'UNRELATED_ACCEPTANCE_CRITERION'] })])
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  const originalReport = f.snapshot().tasks[0].execution.reportPath
  await f.finishAudit(1, { specVerdict: 'fail', qualityVerdict: 'pass', issues: [
    { criterion: 0, severity: 'important', finding: '返回缺少必要字段', evidence: ['result.txt:2'] }] })
  const issue = f.snapshot().tasks[0].issues[0]
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issueIds: [issue.id] })
  const fix = f.calls[2].request.prompt[0].text
  assert.ok(fix.includes(originalReport))
  assert.ok(fix.includes(issue.id))
  assert.doesNotMatch(fix, /UNRELATED_FULL_SPEC|UNRELATED_ACCEPTANCE_CRITERION/)
  assert.ok(fix.length < f.calls[0].request.prompt[0].text.length * 0.5)
  await f.complete(2, { stopReason: 'completed', output: [] })
  const audit = f.calls[3].request.prompt[0].text
  assert.ok(audit.includes(originalReport))
  assert.ok(audit.includes(f.snapshot().tasks[0].execution.reportPath))
  assert.ok(audit.includes(issue.id))
  assert.doesNotMatch(audit, /UNRELATED_FULL_SPEC|UNRELATED_ACCEPTANCE_CRITERION/)
  await f.finishAudit(3, { specVerdict: 'pass', qualityVerdict: 'pass', issues: [],
    resolutions: [{ id: issue.id, status: 'ADDRESSED', evidence: ['result.txt:2 已修复'] }] })
  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [
    { criterionId: 'C1', finding: '仅核对修复仍不足以完成最终验收', evidence: [proof.results[0].ref] }] }), /逐条/)
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: ['C1', 'C2'].map(criterionId =>
    ({ criterionId, finding: '实际结果满足原验收标准', evidence: [proof.results[0].ref] })) })
  assert.equal(f.snapshot().completion.outcome, 'completed')
})

test('rework preserves coordinator feedback, referenced verification outputs and report paths', async () => {
  const f = await fixture()
  await f.plan([card('a', { complexity: 'complex', checks: [
    { tool: 'read', arguments: { path: 'result.txt' } },
    { tool: 'pwsh', arguments: { command: 'node --test' } },
  ] })])
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  await f.finishAudit(1, { specVerdict: 'fail', qualityVerdict: 'pass', issues: [
    { criterion: 0, severity: 'important', finding: '正文缺少必要字段', evidence: ['result.txt:2'] },
  ] })
  const { tasks: [original], archive } = f.snapshot()
  const auditReportPath = original.audit.execution.reportPath
  const shortOutput = '正文核对结果'
  const longOutput = '检查失败明细'.repeat(500)
  const execute = f.ctx.tools.execute
  f.ctx.tools.execute = async exec => {
    const result = await execute(exec)
    result.content[0].text = exec.name === 'read' ? shortOutput : longOutput
    return result
  }
  f.setExit(1)
  const short = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const long = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 1 })
  assert.equal(await readFile(long.outputPath, 'utf8'), longOutput)
  const rework = { taskId: 'a', verdict: 'rework', issues: [
    { criterion: 0, severity: 'important', finding: '检查命令失败', evidence: [short.callId, long.ref] },
    { criterion: 0, severity: 'important', finding: '重复引用正文的核验结果', evidence: [short.ref] },
  ] }
  for (const feedback of ['x'.repeat(6001), 42]) {
    await assert.rejects(f.execute('delegation_review', { ...rework, feedback }), /返工说明/)
    assert.equal(f.snapshot().tasks[0].issues.length, original.issues.length)
    assert.equal(f.snapshot().tasks[0].status, 'review')
  }
  const feedback = '先补正文，再核对失败的命令输出。\n修复范围限于原问题。'
  await f.execute('delegation_review', { ...rework, feedback })
  const task = f.snapshot().tasks[0]
  assert.ok(task.feedback.endsWith('主控补充指引：' + feedback))
  assert.deepEqual(task.reworkContext.evidenceDetails, [
    { callId: short.callId, ref: short.ref, tool: 'read', passed: true, summary: shortOutput },
    { callId: long.callId, ref: long.ref, tool: 'pwsh', passed: false, exitCode: 1, outputPath: long.outputPath, summary: longOutput.slice(0, 500) },
  ])
  assert.equal(task.reworkContext.archivePath, archive.summaryPath)
  assert.equal(task.reworkContext.auditReportPath, auditReportPath)
  const prompt = f.calls[2].request.prompt[0].text
  for (const fragment of [feedback, archive.summaryPath, auditReportPath,
    `${short.callId}（${short.ref}） [read，通过]；摘要：${shortOutput}`,
    `${long.callId}（${long.ref}） [pwsh，未通过，exit=1] 完整输出：${long.outputPath}；摘要：${longOutput.slice(0, 500)}`]) {
    assert.ok(prompt.includes(fragment), fragment)
  }
  await f.complete(2, { stopReason: 'completed', output: [] })
  const audit = f.calls[3].request.prompt[0].text
  assert.ok(audit.includes(auditReportPath))
  assert.ok(audit.includes(archive.summaryPath))
})

test('contextFiles are validated and included on both initial and focused rework dispatch', async () => {
  const f = await fixture()
  assert.ok(f.definition('delegation_plan').parameters.properties.tasks.items.properties.contextFiles)
  for (const contextFiles of [[' '], 'docs/prd.md']) {
    await assert.rejects(f.plan([card('a', { contextFiles })]), /关联参考文件/)
    assert.equal(f.snapshot(), undefined)
  }
  const contextFiles = ['docs/prd.md', 'docs/handoff.md']
  await f.plan([card('a', { contextFiles }), card('b', { contextFiles: [], dependsOn: ['a'] })])
  assert.deepEqual(f.snapshot().tasks[0].contextFiles, contextFiles)
  assert.equal(Object.hasOwn(f.snapshot().tasks[1], 'contextFiles'), false)
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [
    { criterion: 0, severity: 'important', finding: '需要按接口契约补齐字段', evidence: [proof.ref] },
  ] })
  for (const call of f.calls) {
    assert.ok(call.request.prompt[0].text.includes('关联参考文件（按需只读）：' + contextFiles.join('、')))
    assert.doesNotMatch(call.request.prompt[0].text, /主控准备记录/)
  }
  assert.match(f.calls[1].request.prompt[0].text, /本次仅修复原问题/)
  await assert.rejects(stat(f.file + '.notes'), { code: 'ENOENT' })
})

test('worker dispatch links existing preparation notes for the current request only', async () => {
  const source = { messageId: 'previous-request', text: '原需求' }
  const f = await fixture({ source })
  const previous = await f.execute('delegation_note', { kind: 'progress', content: '上个需求的进度' })
  source.messageId = 'current-request'
  const notes = []
  for (const kind of ['task_plan', 'findings']) {
    const { path: notePath } = await f.execute('delegation_note', { kind, content: kind + ' 内容' })
    assert.equal(await readFile(notePath, 'utf8'), kind + ' 内容')
    notes.push(notePath)
  }
  await f.plan([card('a'), card('b', { dependsOn: ['a'] })]); await f.execute('delegation_run')
  const prompt = f.calls[0].request.prompt[0].text
  assert.ok(prompt.includes('主控准备记录（按需只读）：' + notes.join('、')))
  assert.ok(!prompt.includes(previous.path))

  const directory = path.dirname(notes[0]), outside = path.join(f.directory, 'outside-notes')
  await mkdir(outside)
  await writeFile(path.join(outside, 'task_plan.md'), '越界准备记录')
  await unlink(notes[0]); await unlink(notes[1]); await rmdir(directory)
  await symlink(outside, directory, process.platform === 'win32' ? 'junction' : 'dir')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [
    { criterionId: 'C1', finding: '核对完毕', evidence: [proof.ref] },
  ] })
  assert.doesNotMatch(f.calls[1].request.prompt[0].text, /主控准备记录/)
})

test('new user criteria retain the full task brief and audit even when existing findings also need repair', async () => {
  const f = await fixture()
  await f.plan([card('a', { complexity: 'complex', instructions: 'FULL_BRIEF_REQUIRED_FOR_NEW_SCOPE' })])
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  await f.finishAudit(1, { specVerdict: 'fail', qualityVerdict: 'pass', issues: [
    { criterion: 0, severity: 'important', finding: '缺少字段', evidence: ['result.txt:2'] }] })
  const message = { id: 'new-delivery-rule', source: { kind: 'user' }, content: [{ type: 'text', text: '还需要操作说明' }] }
  f.emit('session/event', f.parent, { type: 'user/message', data: message })
  await f.execute('delegation_decide', { relation: 'update', messageId: message.id, mode: 'delegate', reason: '将新增操作说明纳入原任务。' })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', inputIds: [message.id], additionalCriteria: ['NEW_DELIVERY_CRITERION'] })
  assert.equal(f.snapshot().tasks[0].reworkContext.expanded, true)
  assert.match(f.calls[2].request.prompt[0].text, /FULL_BRIEF_REQUIRED_FOR_NEW_SCOPE/)
  assert.match(f.calls[2].request.prompt[0].text, /NEW_DELIVERY_CRITERION/)
  await f.complete(2, { stopReason: 'completed', output: [] })
  assert.match(f.calls[3].request.prompt[0].text, /FULL_BRIEF_REQUIRED_FOR_NEW_SCOPE/)
  assert.match(f.calls[3].request.prompt[0].text, /NEW_DELIVERY_CRITERION/)
})

test('identical findings from one audit keep one stable issue without merging distinct evidence', async () => {
  const f = await fixture()
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const issue = { criterion: 0, severity: 'important', finding: '引用行号不正确', evidence: ['result.txt:2', 'result.txt:4'] }
  await f.finishAudit(1, { specVerdict: 'fail', qualityVerdict: 'pass', issues: [issue,
    { ...issue, evidence: [...issue.evidence].reverse() }, { ...issue, evidence: ['other.txt:2'] }] })
  assert.equal(f.snapshot().tasks[0].issues.length, 2)
  assert.notEqual(f.snapshot().tasks[0].issues[0].id, f.snapshot().tasks[0].issues[1].id)
})

test('repeated successful observations notify the original coordinator once without stopping or spending correction budget', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const child = f.children[0]
  const observe = i => f.engine.observe({ agent: child, name: 'pwsh', callId: 'repeat-' + i,
    arguments: { command: 'count characters' } }, { isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: '119' }] })
  for (let i = 0; i < 3; i++) observe(i)
  await waitFor(() => f.parent.injected.some(message => message.source.kind === 'delegation-supervision'))
  let task = f.snapshot().tasks[0]
  assert.equal(task.supervision.pending.code, 'REPEATED_OBSERVATION')
  assert.equal(task.supervision.pending.advisory, true)
  assert.equal(task.supervision.used, 0)
  assert.equal(f.snapshot().recovery.used, 0)
  await f.execute('delegation_control', { taskId: 'a', action: 'steer', message: '这些计算不再影响需求，先交付完整结果。' })
  for (let i = 3; i < 15; i++) observe(i)
  await tick()
  assert.equal(f.parent.injected.filter(message => message.source.kind === 'delegation-supervision').length, 1)
  task = f.snapshot().tasks[0]
  assert.equal(task.supervision.used, 0)
  assert.equal(task.status, 'running')
  assert.equal(f.pending.length, 1)
  assert.equal(f.pending[0].receipt.disposed, undefined)
})

test('a requested progress checkpoint wakes the coordinator once with evidence and keeps the same child running', async () => {
  const f = await fixture(); await f.plan([card('draft')]); await f.execute('delegation_run')
  const child = f.children[0]
  f.engine.observe({ agent: child, name: 'read', callId: 'draft-read', arguments: { file_path: 'result.txt' } },
    { isError: false, content: [{ type: 'text', text: '现稿内容' }] })
  f.engine.observe({ agent: child, name: 'pwsh', callId: 'draft-check', arguments: { command: 'check draft' } },
    { isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: '正文1567字，检查通过' }] })
  const args = { phase: 'verification', summary: '现稿和自检结果已具备，请主控核对是否还需调整。',
    nextStep: '没有新的必要修改则提交正式报告。', evidence: ['draft-read', 'draft-check'], requestReview: true }
  await f.checkpoint(0, args)
  await waitFor(() => f.parent.injected.some(message => message.source.kind === 'delegation-supervision'))
  let task = f.snapshot().tasks[0]
  assert.equal(task.supervision.pending.code, 'PROGRESS_REVIEW')
  assert.equal(task.supervision.pending.advisory, true)
  const status = await f.execute('delegation_status')
  assert.equal(status.nextAction.type, 'supervise')
  const summary = JSON.parse(f.render('delegation_status', {}, status)).plan.tasks[0]
  assert.equal(summary.supervision.checkpoint.summary, args.summary)
  assert.deepEqual(summary.supervision.pending.evidence, args.evidence)
  await f.endTurn()
  assert.equal(f.snapshot().recovery.used, 0, 'an advisory must not spend completion recovery when the coordinator has not acted yet')
  await f.execute('delegation_control', { taskId: 'draft', action: 'steer', message: '已有检查结果，核对剩余要求后提交报告，不再反复校准字数。' })
  assert.equal(f.calls.at(-1)[1], child.id)
  await f.checkpoint(0, args)
  await tick()
  assert.equal(f.parent.injected.filter(message => message.source.kind === 'delegation-supervision').length, 1)
  task = f.snapshot().tasks[0]
  assert.equal(task.supervision.used, 0)
  assert.equal(task.status, 'running')
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.pending.length, 1)
  assert.equal(f.pending[0].receipt.disposeCount, undefined)
  const savedNotice = JSON.parse(await readFile(f.file, 'utf8')).plans[0].tasks[0].supervision.notices.PROGRESS_REVIEW_verification
  assert.ok(savedNotice)
  await f.reload()
  assert.equal(f.snapshot().tasks[0].supervision.notices.PROGRESS_REVIEW_verification, savedNotice)
})

test('the first successful declared deliverable wakes its coordinator once while scratch writes and failed writes do not', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await f.plan([card('draft', { outputs: ['article.md'], writes: ['article.md', 'scratch.md'] })]); await f.execute('delegation_run')
  const child = f.children[0]
  const observed = (file, id, failed = false) => f.engine.observe({ agent: child, name: 'write', callId: id,
    arguments: { file_path: path.join(f.directory, file) } }, { isError: failed, content: [{ type: 'text', text: failed ? 'write failed' : 'written' }] })
  observed('scratch.md', 'scratch-write')
  observed('article.md', 'failed-draft', true)
  await f.engine.history()
  assert.equal(f.parent.injected.length, 0)
  observed('article.md', 'first-draft')
  await waitFor(() => f.parent.injected.some(message => message.source.kind === 'delegation-supervision'))
  let task = f.snapshot().tasks[0]
  assert.equal(task.supervision.pending.code, 'PROGRESS_REVIEW')
  assert.deepEqual(task.supervision.pending.evidence, ['first-draft'])
  assert.match(task.supervision.pending.reason, /article\.md/)
  assert.match(await readFile(f.snapshot().archive.summaryPath, 'utf8'), /最近工具证据.*article\.md/)
  await f.execute('delegation_control', { taskId: 'draft', action: 'steer', message: '已有初稿，合并执行必要检查，满足原要求后提交报告。' })
  observed('article.md', 'revised-draft')
  await tick()
  task = f.snapshot().tasks[0]
  assert.equal(f.parent.injected.filter(message => message.source.kind === 'delegation-supervision').length, 1)
  assert.equal(task.supervision.used, 0)
  assert.equal(task.status, 'running')
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.pending[0].receipt.disposeCount, undefined)
})

test('a committed final report supersedes a pending progress inquiry without accepting the task', async () => {
  const f = await fixture(); await f.plan([card('draft')]); await f.execute('delegation_run')
  f.engine.observe({ agent: f.children[0], name: 'read', callId: 'draft-proof' }, { isError: false, content: [] })
  await f.checkpoint(0, { phase: 'verification', summary: '已自检，等主控核对。', nextStep: '提交正式报告。', evidence: ['draft-proof'], requestReview: true })
  assert.equal(f.snapshot().tasks[0].supervision.pending.code, 'PROGRESS_REVIEW')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const task = f.snapshot().tasks[0]
  assert.equal(task.supervision.pending, null)
  assert.equal(task.status, 'review')
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('dispatch distinguishes required criteria from suggestions and reuses successful checks without dropping the task contract', async () => {
  const f = await fixture()
  const instructions = '用户已确认正文1500到1900汉字；现稿必读，旧评审只在事实有疑问时参考。'
  const criterion = '保留用户指定的全部事实和链接'
  await f.plan([card('draft', { instructions, criteria: [criterion] })]); await f.execute('delegation_run')
  const prompt = f.calls[0].request.prompt[0].text
  assert.match(prompt, /用户硬要求与主控建议/)
  assert.match(prompt, /只在相关产物.*重验/)
  assert.match(prompt, /requestReview:true/)
  assert.ok(prompt.includes(instructions), 'the program must preserve rather than rewrite the original brief')
  assert.ok(prompt.includes('C1：' + criterion), 'required criteria must remain binding')
  const properties = f.definition('delegation_plan').parameters.properties.tasks.items.properties
  assert.match(properties.instructions.description, /必读.*按需/)
  assert.match(properties.criteria.description, /用户要求/)
})

test('independent reviewers can request evidence-based progress supervision in the compact status', async () => {
  const f = await fixture(); await f.plan([card('a', { reviewPolicy: 'independent', reviewReason: '核对权限相关事实' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  f.engine.observe({ agent: f.children[1], name: 'read', callId: 'audit-proof' }, { isError: false, content: [] })
  await f.checkpoint(1, { phase: 'investigation', summary: '事实存在冲突，需主控裁决。', nextStep: '核对原始要求。', evidence: ['audit-proof'], requestReview: true })
  const status = await f.execute('delegation_status')
  const task = JSON.parse(f.render('delegation_status', {}, status)).plan.tasks[0]
  assert.equal(task.audit.supervision.pending.code, 'PROGRESS_REVIEW')
  assert.equal(task.audit.supervision.checkpoint.summary, '事实存在冲突，需主控裁决。')
  assert.equal(f.snapshot().tasks[0].audit.status, 'running')
})

test('one plan call records delegation and starts its configured worker without a separate run', async () => {
  const f = await fixture()
  const result = await f.execute('delegation_plan', { goal: '一次派发隔离任务', decisionReason: '执行者核对文件，主控验证验收。', start: true, tasks: [card('a')] })
  assert.equal(f.engine.decisionFor(f.parent.id).mode, 'delegate')
  assert.equal(result.plan.tasks[0].status, 'running')
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].request.agentOptions.model, 'cheap')
  assert.equal(result.nextAction.type, 'wait')
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 1, 'a legacy duplicate run must not start a second worker')
})

test('batch verification runs every configured check once and retains separate evidence without accepting the task', async () => {
  const f = await fixture()
  await f.plan([card('a', { checks: [{ tool: 'read', arguments: { path: 'result.txt' } }, { tool: 'pwsh', arguments: { command: 'node --test' } }] })])
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  const result = await f.execute('delegation_verify', { taskId: 'a' })
  assert.equal(result.passed, true)
  assert.deepEqual(result.results.map(item => item.checkIndex), [0, 1])
  assert.equal(new Set(result.results.map(item => item.ref)).size, 2)
  assert.deepEqual(result.criteria, [{ id: 'C1', criterion: 0, text: '交付物存在且内容符合要求' }])
  assert.ok(result.results.every(item => item.criteria === undefined && item.nextAction === undefined))
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().completion, null)
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '两项检查均已实际核对', evidence: result.results.map(item => item.ref) }] })
  assert.equal(f.snapshot().completion.outcome, 'completed')
})

test('combined dispatch keeps plan-only compatibility and does not launch an invalid model', async () => {
  for (const start of [undefined, false]) {
    const f = await fixture()
    await f.execute('delegation_plan', { goal: '只保存', decisionReason: '保存后再检查', ...(start === undefined ? {} : { start }), tasks: [card('a')] })
    assert.equal(f.calls.length, 0)
    assert.equal(f.snapshot().tasks[0].status, 'queued')
  }
  const invalid = await fixture({ models: { worker: { provider: 'local', model: 'missing' } } })
  await assert.rejects(invalid.execute('delegation_plan', { goal: '校验后才启动', decisionReason: '执行者检查', start: true, tasks: [card('a')] }), /model unavailable|模型/)
  assert.equal(invalid.calls.length, 0)
  assert.equal(invalid.snapshot().tasks[0].attempts, 0)
})

test('batch verification retains failed checks and rejects overlapping verification and acceptance', async () => {
  const f = await fixture()
  await f.plan([card('a', { checks: [{ tool: 'pwsh', arguments: { command: 'node --test' } }, { tool: 'read', arguments: { path: 'result.txt' } }] })])
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  const entered = Promise.withResolvers(), gate = Promise.withResolvers(), original = f.ctx.tools.execute
  let count = 0
  f.setExit(1)
  f.ctx.tools.execute = async exec => {
    count++
    if (count === 1) { entered.resolve(); await gate.promise }
    return original(exec)
  }
  const checking = f.execute('delegation_verify', { taskId: 'a' })
  await entered.promise
  await assert.rejects(f.execute('delegation_verify', { taskId: 'a' }), /正在执行/)
  await assert.rejects(f.execute('delegation_verify', { taskId: 'a', checkIndex: 1 }), /正在执行/)
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [] }), /等待正在执行/)
  gate.resolve()
  const result = await checking
  assert.deepEqual(result.results.map(item => item.passed), [false, true])
  assert.equal(result.passed, false)
  assert.equal(count, 2)
  assert.equal(f.snapshot().completion, null)
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [] }), /尚未全部通过/)
  f.setExit(0)
  const single = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(single.passed, true)
  assert.ok(single.ref)
  assert.equal(single.results, undefined, 'legacy single-check shape is preserved')
})

test('cancellation during batch verification stops later checks and cannot record post-cancel success', async () => {
  const f = await fixture()
  await f.plan([card('a', { checks: [{ tool: 'read', arguments: { path: 'result.txt' } }, { tool: 'read', arguments: { path: 'other.txt' } }] })])
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  const original = f.ctx.tools.execute
  let count = 0
  f.ctx.tools.execute = async exec => {
    count++
    await f.cancel({ reason: '用户在验证期间取消' })
    return original(exec)
  }
  await assert.rejects(f.execute('delegation_verify', { taskId: 'a' }), /取消/)
  assert.equal(count, 1)
  assert.equal(f.snapshot().tasks[0].checks[0].result, null)
  assert.equal(f.snapshot().completion.outcome, 'cancelled')
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('managed report schemas expose only fields belonging to the current child role', async () => {
  const f = await fixture({ scopedTools: true })
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  const worker = f.definition('delegation_report', 0)
  assert.equal(worker.parameters.properties.specVerdict, undefined)
  assert.equal(worker.parameters.properties.qualityVerdict, undefined)
  assert.equal(worker.parameters.properties.issues, undefined)
  assert.ok(worker.parameters.properties.concerns)
  await assert.rejects(f.report(0, { status: 'DONE', summary: '冒充审查', report: '不应通过', specVerdict: 'pass' }), /执行者不能/)
  await f.complete(0, { stopReason: 'completed', output: [] })
  const reviewer = f.definition('delegation_report', 1)
  assert.ok(reviewer.parameters.properties.specVerdict)
  assert.ok(reviewer.parameters.properties.qualityVerdict)
  assert.ok(reviewer.parameters.properties.issues)
  await assert.rejects(f.report(1, { status: 'DONE', summary: '缺审查结论', report: '不应通过' }), /独立审查必须/)
  await f.finishAudit(1, { specVerdict: 'pass', qualityVerdict: 'pass', issues: [] })
  assert.equal(f.snapshot().tasks[0].audit.status, 'completed')
})

test('acceptance uses supplied criterion IDs and current-task evidence references across reload', async () => {
  const f = await fixture()
  await f.plan([card('a', { criteria: ['结果为 31', '数量为 3'] }), card('b')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.complete(1, { stopReason: 'completed', output: [] })
  const first = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.match(first.ref ?? '', /^E[0-9a-f]{12}$/)
  assert.deepEqual(first.criteria, [{ id: 'C1', criterion: 0, text: '结果为 31' }, { id: 'C2', criterion: 1, text: '数量为 3' }])
  const foreign = await f.execute('delegation_verify', { taskId: 'b', checkIndex: 0 })
  const findings = ref => ['C1', 'C2'].map(criterionId => ({ criterionId, finding: '已实际核对', evidence: [ref] }))
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: findings(foreign.ref) }), /本次主控验证|当前可用/)
  const current = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.notEqual(current.ref, first.ref)
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: findings(first.ref) }), /本次主控验证|当前可用/)
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: findings(first.callId) }), /本次主控验证|当前可用/)
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [
    { criterionId: 'C9', finding: '错误编号', evidence: [current.ref] }, findings(current.ref)[1],
  ] }), /C1.*C2/)
  await f.reload()
  const compact = JSON.parse(f.render('delegation_status', {}, await f.execute('delegation_status')))
  assert.deepEqual(compact.plan.tasks[0].criteria, first.criteria)
  assert.equal(compact.plan.tasks[0].checks[0].ref, current.ref)
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: findings(current.ref) })
  assert.deepEqual(f.snapshot().tasks[0].review.findings.map(item => item.criterion), [0, 1])
  assert.ok(f.snapshot().tasks[0].review.findings.every(item => item.evidence[0] === current.callId))
  await f.execute('delegation_review', { taskId: 'b', verdict: 'accept', findings: [{ criterion: 0, finding: '旧格式继续有效', evidence: [foreign.callId] }] })
  assert.equal(f.snapshot().completion.outcome, 'completed')
})

test('event waiting returns the first actionable report while other workers keep running', async () => {
  const f = await fixture()
  await f.plan([card('a'), card('b')]); const started = await f.execute('delegation_run')
  assert.equal(started.nextAction.type, 'wait')
  let returned = false
  const waiting = f.execute('delegation_wait').then(value => { returned = true; return value })
  await tick(); assert.equal(returned, false)
  await f.complete(0, { stopReason: 'completed', output: [] })
  const result = await waiting
  assert.equal(result.nextAction.type, 'verify')
  assert.deepEqual(result.nextAction.taskIds, ['a'])
  assert.equal(f.snapshot().tasks[1].status, 'running')
  assert.equal(f.pending[1].receipt.disposeCount, undefined)
  assert.equal(f.snapshot().recovery.used, 0)
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const accepted = await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '已核对', evidence: [proof.ref] }] })
  assert.equal(accepted.nextAction.type, 'wait')
  const incoming = f.execute('delegation_wait')
  await tick()
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'supplement-wait', source: { kind: 'user' }, content: [{ type: 'text', text: '补充检查标准' }] }] } })
  const updated = await incoming
  assert.equal(updated.nextAction.type, 'resolve_message')
  assert.equal(f.calls.length, 2)
  assert.equal(f.snapshot().tasks[1].status, 'running')
  await f.cancel({ reason: '隔离等待测试结束，明确取消剩余任务' })
})

for (const reason of ['parallel', 'write-conflict']) for (const stopping of [false, true]) {
  test(`queued ${reason} work waits for another session without spending recovery (${stopping ? 'turn end' : 'wait tool'})`, async () => {
    const f = await fixture({ maxParallel: reason === 'parallel' ? 1 : 4 })
    const other = { ...f.parent, id: 'queued-parent', injected: [] }
    const get = f.ctx.get.bind(f.ctx)
    f.ctx.get = name => name === 'agents' ? { get: id => id === other.id ? other : get(name).get(id), list: () => [...get(name).list(), other] } : get(name)
    const writes = reason === 'write-conflict' ? ['shared.txt'] : []
    await f.plan([card('holder', { writes })]); await f.execute('delegation_run')
    await f.plan([card('queued', { writes })], other); await f.execute('delegation_run', {}, other)
    assert.equal(f.snapshot(other.id).dispatchWait.reason, reason)
    let returned = false
    const waiting = (stopping ? f.emit('agent/turn-stopping', { agent: other, signal: new AbortController().signal })
      : f.execute('delegation_wait', {}, other)).then(value => { returned = true; return value })
    await tick(); assert.equal(returned, false, 'queued work must remain suspended without calling the model again')
    assert.equal(f.snapshot(other.id).recovery.used, 0)
    await f.complete(0, { stopReason: 'completed', output: [] })
    const proof = await f.execute('delegation_verify', { taskId: 'holder', checkIndex: 0 })
    await f.execute('delegation_review', { taskId: 'holder', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '已核对', evidence: [proof.ref] }] })
    await waitFor(() => f.calls.length === 2)
    await tick(); assert.equal(returned, false, 'dispatch events alone must not wake the coordinator model')
    await f.report(1, { status: 'DONE', summary: '原排队任务已执行', report: '等待主控验证验收' })
    f.pending[1].resolve({ stopReason: 'completed', output: [] })
    await waiting
    assert.equal(f.snapshot(other.id).tasks[0].status, 'review')
    assert.equal(f.snapshot(other.id).completion, null)
    assert.equal(f.snapshot(other.id).recovery.used, 0)
    assert.equal(f.calls.length, 2)
    await f.cancel({ reason: '隔离排队测试结束' }, other)
  })
}

test('acceptance returns automatic dispatch guidance instead of inviting a duplicate run', async () => {
  const f = await fixture()
  await f.plan([card('a'), card('b', { dependsOn: ['a'] })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const value = await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '已核对', evidence: [proof.ref] }] })
  assert.equal(value.nextAction.type, 'wait')
  assert.match(value.nextAction.message, /自动.*启动|自动.*推进/)
  await waitFor(() => f.calls.length === 2)
  assert.equal(f.snapshot().tasks[1].attempts, 1)
})

test('explicit cancellation ends an event wait without reopening or double releasing the worker', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const waiting = f.execute('delegation_wait')
  await tick()
  await f.cancel({ reason: '用户明确取消隔离测试' })
  const result = await waiting
  assert.equal(result.plan.cancellation.cleanup.status, 'pending', 'the wait wakes as soon as cancellation is requested')
  assert.equal(result.nextAction.type, 'handle_failure', 'an in-flight cleanup must not be reported as finished')
  assert.equal((await f.execute('delegation_status')).nextAction.type, 'finished')
  assert.equal(f.snapshot().completion.outcome, 'cancelled')
  assert.equal(f.calls.length, 1)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  assert.equal(f.snapshot().recovery.used, 0)
})

test('reference-based rework still requires new verification and explicit issue resolutions', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const old = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [
    { criterionId: 'C1', severity: 'important', finding: '实际产物需要修正', evidence: [old.ref] },
  ] })
  await f.complete(1, { stopReason: 'completed', output: [] })
  const fresh = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const findings = [{ criterionId: 'C1', finding: '返工产物已实际核对', evidence: [fresh.ref] }]
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings }), /未解决/)
  const id = f.snapshot().tasks[0].issues.find(issue => issue.status === 'open').id
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings,
    resolutions: [{ id, status: 'ADDRESSED', evidence: [old.ref] }] }), /本次主控验证/)
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings,
    resolutions: [{ id, status: 'ADDRESSED', evidence: [fresh.ref] }] })
  assert.equal(f.snapshot().completion.outcome, 'completed')
  assert.equal(f.calls.length, 2)
})

test('failed verification asks for a review of the failure rather than repeated verification', async () => {
  const f = await fixture(); await f.plan([card('a', { checks: [{ tool: 'pwsh', arguments: { command: 'node verify.mjs' } }] })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] }); f.setExit(1)
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(proof.passed, false)
  assert.equal(proof.nextAction.type, 'review')
  assert.match(proof.nextAction.message, /失败/)
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '不能冒充通过', evidence: [proof.ref] }] }), /主控验证尚未全部通过/)
  assert.equal(f.snapshot().completion, null)
})

test('default task summaries and notifications retain concerns and the required acceptance step', async () => {
  const f = await fixture({ autoConclude: true })
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.report(0, { status: 'DONE_WITH_CONCERNS', summary: '文件已核对', report: '完整交付说明', concerns: ['真实数据库行为尚未验证'] })
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
  const value = await f.execute('delegation_status')
  const compact = JSON.parse(f.render('delegation_status', {}, value)).plan.tasks[0]
  assert.equal(compact.execution.status, 'DONE_WITH_CONCERNS')
  assert.deepEqual(compact.execution.concerns, ['真实数据库行为尚未验证'])
  await waitFor(() => f.parent.injected.some(message => JSON.stringify(message).includes('真实数据库行为尚未验证')))
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.match(proof.nextAction.message, /concernsResolution/)
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', concernsResolution: '本次仅验收静态文件，保留真实数据库验证限制。',
    findings: [{ criterionId: 'C1', finding: '已按本次范围核对', evidence: [proof.ref] }] })
  assert.equal(f.snapshot().completion.outcome, 'completed')
})

test('one failed result notification retries the same identified message without another child or recovery turn', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  f.parent.status = 'idle'
  const steer = f.parent.steer.bind(f.parent)
  let calls = 0
  f.parent.steer = message => { if (++calls === 1) throw new Error('temporary inbox failure'); steer(message) }
  await f.complete(0, { stopReason: 'completed', output: [] })
  await waitFor(() => f.parent.injected.length === 1)
  assert.equal(calls, 2)
  assert.equal(f.snapshot().tasks[0].resultNotification.status, 'delivered')
  assert.equal(f.parent.injected[0].id, f.snapshot().tasks[0].resultNotification.messageId)
  assert.equal(f.pending.length, 1)
  assert.equal(f.snapshot().recovery.used, 0)
  await f.reload()
  assert.equal(f.parent.injected.length, 1, 'a delivered notification is not sent again on reload')
})

test('failed result notifications survive reload, stop after two attempts and never wake a cancelled plan', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  f.parent.status = 'idle'
  let sends = 0
  f.parent.steer = () => { sends++; throw new Error('inbox unavailable') }
  await f.complete(0, { stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot().tasks[0].resultNotification?.attempts === 1 && f.snapshot().tasks[0].resultNotification.status === 'failed')
  const id = f.snapshot().tasks[0].resultNotification.messageId
  assert.equal(f.snapshot().tasks[0].resultNotification.attempts, 1)
  await f.reload()
  await waitFor(() => f.snapshot().tasks[0].resultNotification.attempts === 2 && f.snapshot().tasks[0].resultNotification.status === 'failed')
  assert.equal(sends, 2)
  assert.equal(f.snapshot().tasks[0].resultNotification.messageId, id)
  assert.equal(f.snapshot().tasks[0].resultNotification.status, 'failed')
  await f.reload(); await f.cancel(); await tick()
  assert.equal(sends, 2)
  assert.equal(f.pending.length, 1)
})

test('reload during notification retry persistence preserves the unsent retry and drains the old writer', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run'); f.parent.status = 'idle'
  const release = Promise.withResolvers(), original = fs.promises.writeFile
  const steer = f.parent.steer.bind(f.parent)
  let sends = 0, captured = false, reloading
  f.parent.steer = message => { if (++sends === 1) throw new Error('temporary inbox failure'); steer(message) }
  fs.promises.writeFile = async (file, content, ...rest) => {
    if (!captured && file.startsWith(f.file + '.') && file.endsWith('.tmp')) {
      const notice = JSON.parse(content).plans[0]?.tasks[0].resultNotification
      if (notice?.attempts === 2 && notice.status === 'pending') { captured = true; await release.promise }
    }
    return original(file, content, ...rest)
  }
  syncBuiltinESMExports()
  try {
    await f.complete(0, { stopReason: 'completed', output: [] }); await waitFor(() => captured)
    reloading = f.reload()
    await new Promise(resolve => setImmediate(resolve))
    release.resolve(); await reloading
    const restored = f.snapshot().tasks[0].resultNotification
    assert.ok(restored.status === 'delivered' || restored.attempts < 2, JSON.stringify({ sends, restored }))
    await waitFor(() => f.snapshot().tasks[0].resultNotification.status === 'delivered')
    assert.equal(sends, 2)
    assert.equal(f.snapshot().tasks[0].resultNotification.attempts, 2)
    assert.equal(f.parent.injected.length, 1)
    assert.equal(f.pending.length, 1)
    assert.equal(f.engine.storageError, null)
  } finally {
    release.resolve()
    try { await reloading } finally { fs.promises.writeFile = original; syncBuiltinESMExports() }
  }
})

test('old notification retries cannot notify a replacement attempt or suppress its actual result', async t => {
  for (const action of ['rework', 'retry']) await t.test(action, async () => {
    const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
    f.parent.status = 'idle'
    let first = true
    const steer = f.parent.steer.bind(f.parent)
    f.parent.steer = message => { if (first) { first = false; throw new Error('temporary notification failure') } steer(message) }
    if (action === 'rework') await f.complete(0, { stopReason: 'completed', output: [] })
    else { f.pending[0].reject(new Error('execution failed')); await waitFor(() => f.snapshot().tasks[0].status === 'failed') }
    await waitFor(() => f.snapshot().tasks[0].resultNotification?.status === 'failed')
    if (action === 'rework') {
      const proof = await f.execute('delegation_verify', { taskId: 'a' })
      await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [{
        criterionId: 'C1', severity: 'important', finding: '原需求有一处遗漏', evidence: [proof.results[0].ref] }] })
    } else await f.execute('delegation_control', { taskId: 'a', action: 'retry', message: '执行故障已解决，重试原任务' })
    await new Promise(resolve => setTimeout(resolve, 350))
    assert.equal(f.parent.injected.length, 0, 'old timer cannot announce the replacement running attempt as returned')
    await f.complete(1, { stopReason: 'completed', output: [] })
    await waitFor(() => f.parent.injected.length === 1)
    assert.match(f.parent.injected[0].content[0].text, /已返回：review/)
    assert.equal(f.snapshot().tasks[0].resultNotification.childId, f.pending[1].receipt.childId)
    assert.equal(f.snapshot().tasks[0].resultNotification.attempt, 2)
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(f.parent.injected.length, 1)
  })
})

test('cancellation during notification persistence prevents sending or waking the coordinator', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  f.parent.status = 'idle'
  const events = f.parent.session.snapshotEvents.bind(f.parent.session), done = Promise.withResolvers()
  let scheduled = false
  f.parent.session.snapshotEvents = () => {
    if (!scheduled && f.snapshot().tasks[0].status === 'review') {
      scheduled = true
      setImmediate(async () => {
        try {
          assert.equal(f.snapshot().tasks[0].resultNotification.attempts, 1)
          await f.cancel({ reason: '结果通知保存期间用户取消' }); done.resolve()
        } catch (error) { done.reject(error) }
      })
    }
    return events()
  }
  await f.complete(0, { stopReason: 'completed', output: [] }); await done.promise
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(f.parent.injected.length, 0)
  assert.notEqual(f.snapshot().tasks[0].resultNotification.status, 'delivered')
})

test('a failed notification cannot wake the coordinator after its result was already accepted', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run'); f.parent.status = 'idle'
  const steer = f.parent.steer.bind(f.parent)
  let first = true
  f.parent.steer = message => { if (first) { first = false; throw new Error('temporary inbox failure') } steer(message) }
  await f.complete(0, { stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot().tasks[0].resultNotification?.status === 'failed')
  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '已核对', evidence: [proof.results[0].ref] }] })
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(f.parent.injected.length, 0)
})

test('long verification output stays complete across reload and can be read in bounded chunks', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const output = '已核对的正文\n'.repeat(800) + 'TAIL:尚未完成真实数据库验证'
  const execute = f.ctx.tools.execute
  f.ctx.tools.execute = async exec => { const result = await execute(exec); result.content[0].text = output; return result }
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(proof.truncated, true)
  assert.equal(proof.outputCharacters, output.length)
  assert.equal(await readFile(proof.outputPath, 'utf8'), output)
  assert.ok(proof.summary.length <= 2000)
  assert.match(f.render('delegation_verify', {}, proof), /truncated|截断/)
  assert.match(proof.readOutput, /delegation_status.*checkIndex/)
  await f.reload()
  let actual = '', offset = 0
  do {
    const args = { taskId: 'a', detail: 'full', checkIndex: 0, offset, limit: 700 }
    const value = await f.execute('delegation_status', args)
    const chunk = JSON.parse(f.render('delegation_status', args, value))
    assert.equal(chunk.available, 'full')
    assert.ok(chunk.content.length <= 700)
    actual += chunk.content; offset = chunk.nextOffset
  } while (offset !== null)
  assert.equal(actual, output)
  await assert.rejects(f.execute('delegation_status', { detail: 'full', checkIndex: 0 }), /taskId/)
  await assert.rejects(f.execute('delegation_status', { taskId: 'a', checkIndex: 0 }), /full/)
  await assert.rejects(f.execute('delegation_status', { taskId: 'a', detail: 'full', checkIndex: 0, offset: -1 }), /offset/)
  await assert.rejects(f.execute('delegation_status', { taskId: 'a', detail: 'full', checkIndex: 0, limit: 100000 }), /limit/)
  const archive = await f.engine.readArchive(f.snapshot().archive.id)
  assert.ok(archive.markdown.includes(proof.outputPath))
  assert.match(archive.markdown, /摘要.*截断|截断.*摘要/)
})

test('failure to retain a new verification output invalidates the older result and preserves its history', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const old = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await writeFile(path.join(f.snapshot().archive.directory, 'verification'), 'not a directory')
  const execute = f.ctx.tools.execute
  f.ctx.tools.execute = async exec => { const result = await execute(exec); result.content[0].text = '长验证结果'.repeat(1000); return result }
  await assert.rejects(f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 }), /完整验证输出保存失败.*未登记/)
  await f.reload()
  assert.equal(f.snapshot().tasks[0].checks[0].result, null)
  assert.ok(f.snapshot().tasks[0].evidence.some(item => item.callId === old.callId))
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '旧结果不能代替失败的新验证', evidence: [old.callId] }] }), /本次主控验证/)
  assert.equal(f.snapshot().completion, null)
})

test('normal results advance three dependent tasks without spending completion recovery', async () => {
  const f = await fixture({ autoConclude: true })
  await f.plan([card('a'), card('b', { dependsOn: ['a'] }), card('c', { dependsOn: ['b'] })])
  await f.execute('delegation_run')
  for (const [index, taskId] of ['a', 'b', 'c'].entries()) {
    const waiting = f.endTurn()
    await tick()
    await f.report(index, { status: 'DONE', summary: taskId + ' 已返回', report: '交付物已检查，等待主控验证' })
    await waiting
    assert.equal(f.snapshot().recovery.used, 0, 'a normal result notification is not a missing-step recovery')
    assert.equal(f.snapshot().completion, null)
    const proof = await f.execute('delegation_verify', { taskId, checkIndex: 0 })
    await f.execute('delegation_review', { taskId, verdict: 'accept', findings: [{ criterion: 0, finding: '实际检查通过', evidence: [proof.callId] }] })
  }
  assert.equal(f.snapshot().completion.outcome, 'completed')
  assert.equal(f.calls.length, 3)
  assert.equal(f.parent.injected.filter(message => message.source.kind === 'delegation-recovery').length, 0)
  assert.equal(f.parent.injected.filter(message => message.source.kind === 'delegation-result').length, 3)
  assert.ok(f.pending.every(item => item.receipt.disposeCount === 1))
})

test('completion recovery is bounded per unchanged stage and advances only with actual validation', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.endTurn(); await f.endTurn()
  assert.equal(f.snapshot().recovery.used, 2)
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(proof.passed, true)
  await f.endTurn()
  assert.equal(f.snapshot().recovery.used, 1, 'actual verification starts the acceptance stage without inheriting the prior stage cap')
  assert.equal(f.snapshot().completion, null)
  await f.execute('delegation_status')
  await f.endTurn()
  assert.equal(f.snapshot().recovery.used, 2, 'status reads do not reset the recovery cap')
  await f.reload()
  await f.endTurn()
  assert.equal(f.snapshot().completion.outcome, 'blocked')
})

test('the worker receives the exact planned verification tools and arguments without changing its model', async () => {
  const f = await fixture()
  const checks = [{ tool: 'read', arguments: { file_path: 'src/result.js' } },
    { tool: 'pwsh', arguments: { command: 'node --test tests/specific-contract.test.js', description: 'Verify the delivery contract' } }]
  await f.plan([card('a', { checks })]); await f.execute('delegation_run')
  const prompt = f.calls[0].request.prompt.map(block => block.text).join('\n')
  for (const check of checks) {
    assert.ok(prompt.includes(check.tool))
    assert.ok(prompt.includes(JSON.stringify(check.arguments)), 'planned check arguments are supplied intact')
  }
  assert.match(prompt, /局部实现|实现细节/)
  assert.equal(f.calls[0].request.agentOptions.model, 'cheap')
  assert.equal(f.snapshot().tasks[0].execution, null)
})

test('checkpoint evidence feedback identifies the wrong type and real call ids so the same worker can correct it', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  f.engine.observe({ agent: f.children[0], name: 'read', callId: 'actual-read-proof' }, { isError: false, content: [] })
  const schema = f.definition('delegation_checkpoint').parameters.properties.evidence
  assert.match(schema.description, /callId/)
  const args = { phase: 'verification', summary: '已核对实际文件', nextStep: '继续自检后报告', evidence: [{ tool: 'read', result: '文件正确' }] }
  await assert.rejects(f.checkpoint(0, args), error => {
    assert.match(error.message, /evidence\[0\].*字符串/)
    assert.match(error.message, /callId/)
    assert.ok(error.message.includes('actual-read-proof'))
    assert.doesNotMatch(error.message, /阶段证据 必须是 1~1000/)
    return true
  })
  await assert.rejects(f.checkpoint(0, { ...args, evidence: ['cargo test 成功'] }), /callId.*actual-read-proof|actual-read-proof.*callId/s)
  await f.checkpoint(0, { ...args, evidence: ['actual-read-proof'] })
  assert.equal(f.snapshot().tasks[0].supervision.checkpointRecovery, undefined)
  assert.deepEqual(f.snapshot().tasks[0].supervision.checkpoint.evidence, ['actual-read-proof'])
  for (const [evidence, error] of [[[], /1~8/], [[''], /不能为空/], [['x'.repeat(1001)], /超过 1000/]]) {
    await assert.rejects(f.checkpoint(0, { ...args, evidence }), error)
    await f.checkpoint(0, { ...args, evidence: ['actual-read-proof'] })
    assert.equal(f.snapshot().tasks[0].supervision.checkpointRecovery, undefined, 'a corrected checkpoint resets consecutive evidence errors')
  }
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  assert.equal(f.pending.length, 1)
})

test('three consecutive checkpoint evidence errors suspend only checkpoints and notify the original coordinator once', async () => {
  const f = await fixture({ scopedTools: true }); await f.plan([card('a', { writes: ['result.txt'] })]); await f.execute('delegation_run')
  const child = f.children[0], restrictions = []
  child.ctx.tools.restrict = ({ deny }) => { restrictions.push([...deny]); return () => {} }
  f.ctx.tools.view = () => ({ restrictableNames: ['read', 'write', 'delegation_checkpoint', 'delegation_report'] })
  f.engine.observe({ agent: child, name: 'read', callId: 'valid-proof' }, { isError: false, content: [] })
  f.engine.observe({ agent: child, name: 'read', callId: 'failed-proof' }, { isError: true, content: [] })
  const args = { phase: 'verification', summary: '阶段进展', nextStep: '继续原任务' }
  for (const evidence of [[{ tool: 'read' }], ['cargo test 成功'], ['failed-proof']]) await assert.rejects(f.checkpoint(0, { ...args, evidence }), /evidence|证据|checkpoint/)
  const task = f.snapshot().tasks[0]
  assert.equal(task.supervision.checkpointRecovery.failures, 3)
  assert.equal(task.supervision.checkpointRecovery.suspended, true)
  assert.ok(restrictions.at(-1).includes('delegation_checkpoint'))
  assert.ok(!restrictions.at(-1).includes('delegation_report'))
  assert.ok(!restrictions.at(-1).includes('write'))
  assert.match(f.engine.guardChild({ agent: child, name: 'delegation_checkpoint' }), /暂.*delegation_report/)
  assert.equal(f.engine.guardChild({ agent: child, name: 'write', arguments: { file_path: 'result.txt' } }), undefined)
  await assert.rejects(f.checkpoint(0, { ...args, evidence: ['valid-proof'] }), /暂.*delegation_report/)
  assert.equal(f.snapshot().tasks[0].supervision.checkpointRecovery.failures, 3)
  await waitFor(() => f.parent.injected.some(message => message.source.kind === 'delegation-supervision'))
  assert.equal(f.parent.injected.filter(message => message.source.kind === 'delegation-supervision').length, 1)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.snapshot().tasks[0].supervision.used, 0)
  assert.equal(f.pending[0].receipt.disposed, undefined)
  const saved = JSON.parse(await readFile(f.file, 'utf8')).plans[0].tasks[0]
  assert.equal(saved.supervision.checkpointRecovery.suspended, true, 'the recovery limit is persisted rather than reset by status reads')
  await f.complete(0, { stopReason: 'completed', output: [] })
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [{ criterion: 0, severity: 'important', finding: '按实际验证证据修正交付物', evidence: [proof.results[0].callId] }] })
  assert.equal(f.snapshot().tasks[0].attempts, 2)
  assert.equal(f.snapshot().tasks[0].supervision.checkpointRecovery, undefined, 'an explicitly authorized new attempt gets a new checkpoint recovery window')
})

test('checkpoints retain early successful evidence without exposing the full index or accepting foreign and stale calls', async () => {
  const f = await fixture()
  await f.plan([card('a'), card('b')]); await f.execute('delegation_run')
  for (let i = 0; i < 64; i++) f.engine.observe({ agent: f.children[0], name: 'read', callId: 'read-' + i }, { isError: false, content: [] })
  f.engine.observe({ agent: f.children[0], name: 'read', callId: 'failed-read' }, { isError: true, content: [{ type: 'text', text: 'file not found' }] })
  f.engine.observe({ agent: f.children[1], name: 'read', callId: 'foreign-read' }, { isError: false, content: [] })
  const args = { phase: 'investigation', summary: '已核对早期读取的接口定义', nextStep: '按定义实现', evidence: ['read-0'] }
  await f.checkpoint(0, args)
  assert.equal(f.snapshot().tasks[0].supervision.evidence.length, 16, 'recent activity remains compact')
  assert.equal(f.snapshot().tasks[0].supervision.evidenceIndex, undefined, 'the UI snapshot does not include the internal lookup index')
  const full = await f.execute('delegation_status', { taskId: 'a', detail: 'full' })
  assert.equal(full.task.supervision.evidenceIndex, undefined, 'full task reports do not resend all tool metadata')
  await assert.rejects(f.checkpoint(0, { ...args, evidence: ['failed-read'] }), /证据/)
  await assert.rejects(f.checkpoint(0, { ...args, evidence: ['foreign-read'] }), /证据/)
  await f.engine.readArchive(f.snapshot().archive.id)
  const saved = JSON.parse(await readFile(f.file, 'utf8')).plans[0].tasks[0]
  assert.equal(saved.supervision.evidenceIndex['read-0'].failed, false, 'the index is persisted, not inferred from the recent window')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [{ criterion: 0, severity: 'important', finding: '需要修正实际结果', evidence: [proof.callId] }] })
  await assert.rejects(f.checkpoint(2, args), /证据/, 'the previous attempt does not authorize evidence in the new attempt')
  f.engine.observe({ agent: f.children[2], name: 'read', callId: 'new-attempt-read' }, { isError: false, content: [] })
  await f.checkpoint(2, { ...args, evidence: ['new-attempt-read'] })
  await f.reload()
  const restored = await f.engine.readArchive(f.snapshot().archive.id)
  assert.equal(restored.plan.tasks[0].supervision.evidenceIndex['new-attempt-read'].failed, false)
  assert.equal(restored.plan.tasks[0].supervision.evidenceIndex['read-0'], undefined)
})

test('managed coordination guards conflicting tools but preserves observers and unrelated agents', async () => {
  const f = await fixture()
  assert.equal(f.engine.guardCoordination({ agent: f.parent, name: 'team_task_create', arguments: {} }), undefined, 'direct work keeps its existing tools')
  await f.plan([card('a')]); await f.execute('delegation_run')
  for (const id of ['parent', f.children[0].id]) {
    for (const name of ['team_task_create', 'team_task_update', 'wait_agent', 'subagent']) {
      const message = f.engine.guardCoordination?.({ agent: id === 'parent' ? f.parent : f.children[0], name, callId: `${id}-${name}`, arguments: {} })
      assert.match(message ?? '', /delegation_status|delegation_control|delegation_report/)
    }
    for (const name of ['read', 'team_task_list', 'team_task_get', 'list_agents']) assert.equal(f.engine.guardCoordination({ agent: { id }, name, arguments: {} }), undefined)
  }
  assert.equal(f.engine.guardCoordination({ agent: { id: 'another-session' }, name: 'team_task_create', arguments: {} }), undefined)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.snapshot().activationBudget.used, 1)
  assert.equal(f.pending[0].receipt.disposeCount, undefined)
  f.config.enabled = false
  assert.equal(f.engine.guardCoordination?.({ agent: f.parent, name: 'team_task_create', arguments: {} }), undefined)
})

test('failed coordinator operations cannot complete a running task and resolve only after relevant progress', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  await assert.rejects(f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 }), /待评审/)
  let issue = f.snapshot().coordinationIssue
  assert.equal(issue?.tool, 'delegation_verify')
  assert.equal(issue?.taskId, 'a')
  assert.match(issue?.nextAction ?? '', /等待.*报告/)
  assert.equal(issue?.resolvedAt, undefined)
  await f.execute('delegation_status')
  assert.equal(f.snapshot().coordinationIssue.resolvedAt, undefined, 'a successful status read does not repair a failed operation')
  await assert.rejects(f.execute('delegation_report', { status: 'DONE', summary: '已完成', report: '主控声称文件已交付' }), /子会话身份/)
  issue = f.snapshot().coordinationIssue
  assert.equal(issue.tool, 'delegation_report')
  f.emit('session/event', f.parent, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已交付，任务全部完成。' }] } } })
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.snapshot().tasks[0].execution, null)
  assert.equal(f.snapshot().recovery.used, 0)
  await assert.rejects(readFile(path.join(f.directory, 'result.txt')), { code: 'ENOENT' })
  await f.complete(0, { stopReason: 'completed', output: [] })
  assert.ok(f.snapshot().coordinationIssue.resolvedAt, 'the actual worker report advances the stage')
  assert.equal(f.snapshot().completion, null)
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '已核对实际结果', evidence: [proof.callId] }] })
  assert.equal(f.snapshot().completion.outcome, 'completed')
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('coordination failures deduplicate policy and transport observations and persist across reload', async () => {
  const f = await fixture(); await f.plan([card('a')])
  const exec = { agent: f.parent, name: 'team_task_update', callId: 'duplicate-board-completion', arguments: { action: 'complete' } }
  const denial = f.engine.guardCoordination?.(exec)
  assert.match(denial ?? '', /Agentrix/)
  f.engine.guardCoordination(exec)
  f.engine.observe(exec, { isError: true, content: [{ type: 'text', text: denial }] })
  await f.engine.readArchive(f.snapshot().archive.id)
  const saved = JSON.parse(await readFile(f.file, 'utf8')).plans[0]
  assert.equal(saved.coordinationIssue.callId, exec.callId)
  assert.equal(saved.recentEvents.filter(event => event.type === 'plan.coordination_failed').length, 1)
  await f.reload()
  assert.equal(f.snapshot().coordinationIssue.callId, exec.callId)
  assert.equal(f.snapshot().completion, null)
  const archive = await f.engine.readArchive(f.snapshot().archive.id)
  assert.match(archive.markdown, /主控操作未执行/)
  assert.match(archive.markdown, /team_task_update/)
})

test('a failed verification remains unresolved when its successful transport omits the structured failure value', async () => {
  const f = await fixture()
  await f.plan([card('a', { checks: [{ tool: 'pwsh', arguments: { command: 'isolated check' } }] })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  f.setExit(1)
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(proof.passed, false)
  const issue = f.snapshot().coordinationIssue
  assert.equal(issue.tool, 'delegation_verify')
  assert.equal(issue.resolvedAt, undefined)
  f.emit('session/event', f.parent, { type: 'tool/call', data: { name: 'delegation_verify', callId: issue.callId, arguments: JSON.stringify({ taskId: 'a', checkIndex: 0 }) } })
  f.emit('session/event', f.parent, { type: 'tool/result', data: { message: { toolCallId: issue.callId, isError: false, content: [{ type: 'text', text: JSON.stringify(proof) }] } } })
  assert.equal(f.snapshot().coordinationIssue.resolvedAt, undefined, 'transport success cannot turn failed verification into successful progress')
  assert.equal(f.snapshot().completion, null)
  f.setExit(0)
  await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.ok(f.snapshot().coordinationIssue.resolvedAt, 'a new successful verification resolves the original issue')
})

test('verification follows host cancellation without adding a plugin execution deadline', async () => {
  const controller = new AbortController(), f = await fixture({ signal: controller.signal })
  await f.plan([card('long-check')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  let received
  const original = f.ctx.tools.execute
  f.ctx.tools.execute = async exec => { received = exec.signal; return original(exec) }
  await f.execute('delegation_verify', { taskId: 'long-check', checkIndex: 0 })
  assert.equal(received, controller.signal, 'the host signal must be forwarded without a hidden 60-second deadline')
  controller.abort()
  assert.equal(received.aborted, true)
})

test('failure of a separate direct request never interrupts the previous managed request', async () => {
  const f = await fixture()
  await f.plan([card('old')]); await f.execute('delegation_run')
  const before = f.snapshot(), original = f.pending[0]
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'new-direct', source: { kind: 'user' }, content: '另外核对独立文档，原任务继续。' } })
  await f.execute('delegation_decide', { messageId: 'new-direct', relation: 'new', mode: 'direct', reason: '独立需求只核对另一份文档，不改原产物。' })
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: new Error('new direct request failed') } } })
  const after = f.snapshot()
  assert.equal(after.tasks[0].status, 'running')
  assert.equal(after.tasks[0].childId, before.tasks[0].childId)
  assert.equal(f.calls[0].signal.aborted, false)
  assert.equal(original.receipt.disposeCount, undefined)
  assert.equal(after.completion, null)
  assert.equal(after.coordinatorIssue, undefined)
})

test('long user supplements preserve their tail in status, forwarding and reload', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  const tail = '末尾硬要求：保留原始文件，禁止修改数据库'
  const text = '甲'.repeat(4200) + tail
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'long-input', source: { kind: 'user' }, content: text } })
  assert.equal(f.engine.pendingMessages('parent')[0].text.length, text.length)
  assert.ok(f.engine.pendingMessages('parent')[0].text.endsWith(tail))
  await f.execute('delegation_decide', { messageId: 'long-input', relation: 'update', mode: 'delegate', reason: '沿用原执行者并纳入完整补充。' })
  await f.execute('delegation_control', { taskId: 'a', action: 'steer', inputIds: ['long-input'], additionalCriteria: [tail], message: '按完整补充继续。' })
  assert.ok(f.calls.at(-1)[2][0].text.includes(text))
  await f.reload()
  assert.equal(f.engine.requestContext('parent').messages.find(message => message.messageId === 'long-input').text.length, text.length)
  assert.ok(f.engine.requestContext('parent').messages.find(message => message.messageId === 'long-input').text.endsWith(tail))
})

test('an unclassified supplemental message cannot make its coordinator failure stop an existing worker', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'unclassified', source: { kind: 'user' }, content: '另外核对一份文档' } })
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'error', error: new Error('new input failed before classification') } } })
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.calls[0].signal.aborted, false)
})

test('long message summaries stay bounded while their exact original is available only to the owning coordinator', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  const text = '补充'.repeat(5000) + '末尾要求'
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'long-original', source: { kind: 'user' }, content: text } })
  const value = await f.execute('delegation_status')
  const output = JSON.parse(f.render('delegation_status', {}, value))
  assert.ok(output.context.pendingMessages[0].text.length <= 400)
  assert.equal(output.context.pendingMessages[0].truncated, true)
  assert.ok(output.plan.pendingMessages[0].text.length <= 400)
  assert.equal(output.plan.pendingMessages[0].truncated, true)
  assert.match(output.context.pendingMessages[0].readOriginal, /long-original/)
  const receiptOutput = f.render('delegation_status', {}, { ...value, completion: buildCompletion(f.snapshot(), '等待主控确认补充') })
  assert.equal(receiptOutput.includes(text), false, 'receipt responses also keep message originals out of the default model context')
  assert.match(receiptOutput, /readOriginal/)
  const full = await f.execute('delegation_status', { messageId: 'long-original', detail: 'full' })
  assert.equal(full.message.text, text)
  await assert.rejects(f.execute('delegation_status', { messageId: 'foreign-message', detail: 'full' }), /消息/)
})

test('a model-confirmed new request never cancels or rewrites the existing worker plan', async () => {
  const f = await fixture(); await f.plan([card('old')]); await f.execute('delegation_run')
  const originalSource = f.snapshot().source
  const message = { id: 'new-request', source: { kind: 'user' }, content: [{ type: 'text', text: '另外开个新任务' }] }
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { inserted: [message] } })
  assert.equal(f.snapshot().inputs?.length ?? 0, 0)
  await f.execute('delegation_decide', { relation: 'new', mode: 'direct', reason: '新任务先读取资料，不替换旧任务的执行。' })
  assert.equal(f.engine.sourceOf('parent').messageId, 'new-request')
  assert.deepEqual(f.snapshot().source, originalSource)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.snapshot().cancelled, false)
  assert.equal(f.pending[0].receipt.disposeCount, undefined)
  assert.equal(f.calls.length, 1)
  await assert.rejects(f.plan([card('new')]), /当前计划尚未验收/)
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'old', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'old', verdict: 'accept', findings: [{ criterion: 0, finding: '旧需求交付已独立核对', evidence: [proof.callId] }] })
  assert.equal(f.snapshot().completion.outcome, 'completed')
  assert.equal(f.conclusions.includes('parent'), false, 'finishing the old plan cannot end the coordinator handling the new request')
})

test('the delegation decision is recorded separately from planning and actual child activation', async () => {
  const f = await fixture()
  const decision = await f.execute('delegation_decide', { mode: 'delegate', reason: '执行需要逐份核对多份文件，交给执行模型后由主控验证。' })
  assert.equal(f.calls.length, 0)
  const planned = await f.execute('delegation_plan', { goal: '完成任务并由主控验收', tasks: [card('a')] })
  assert.equal(planned.plan.decision.reason, decision.decision.reason)
  assert.equal(f.calls.length, 0)
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 1)
  const archived = await f.engine.readArchive(f.snapshot().archive.id)
  assert.match(archived.markdown, /主控决定：委派/)
  assert.ok(archived.markdown.includes(decision.decision.reason))
})

test('a direct coordinator update preserves its running delegated plan and accepts the original worker', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await f.plan([card('backend', { writes: ['src-tauri/src'] })]); await f.execute('delegation_run')
  const original = f.snapshot(), childId = original.tasks[0].childId
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'character', source: { kind: 'user' }, content: '补充独立前端角色需求' } })
  await f.execute('delegation_decide', { relation: 'update', messageId: 'character', mode: 'delegate', reason: '先准备把独立前端角色交给执行者。' })
  const result = await f.execute('delegation_decide', { relation: 'update', messageId: 'character', mode: 'direct', reason: '前端角色由主控直接完成，原后端任务继续。' })
  assert.equal(result.decision.mode, 'direct')
  assert.equal(f.snapshot().decision.mode, 'delegate')
  assert.equal(f.snapshot().decision.reason, original.decision.reason)
  assert.equal(f.snapshot().tasks[0].childId, childId)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  assert.match(f.engine.coordinatorWriteBlock({ agent: f.parent, name: 'write', arguments: { file_path: 'src-tauri/src/main.rs' } }), /重叠/)
  assert.equal(f.engine.coordinatorWriteBlock({ agent: f.parent, name: 'write', arguments: { file_path: 'src/Character.tsx' } }), undefined)
  await f.execute('delegation_run')
  assert.equal(f.pending.length, 1)
  await f.execute('delegation_control', { action: 'steer', taskId: 'backend', inputIds: ['character'], additionalCriteria: ['后端错误文案保持短句'], message: '前端由主控实现，仅同步错误文案要求。' })
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'backend' })
  await f.execute('delegation_review', { taskId: 'backend', verdict: 'accept', findings: [0, 1].map(criterion => ({ criterion, finding: '已核对', evidence: [proof.results[0].ref] })) })
  assert.equal(f.snapshot().completion.outcome, 'completed')
  assert.equal(f.engine.decisionFor(f.parent.id).mode, 'direct')
  assert.equal(f.pending.length, 1)
  await assert.rejects(f.execute('delegation_plan', { goal: '新委派必须单独确认', start: true, tasks: [card('new')] }), /delegation_decide/)
  assert.equal(f.pending.length, 1, 'a completed plan cannot authorize a new delegation while the current decision is direct')
})

test('confirmed queued delegation can continue while the coordinator keeps its direct stage decision', async () => {
  const f = await fixture(); await f.plan([card('backend')])
  await f.execute('delegation_decide', { relation: 'update', mode: 'direct', reason: '主控先处理独立前端，后端沿用已确认计划。' })
  await f.reload()
  assert.equal(f.engine.decisionFor(f.parent.id).mode, 'direct')
  assert.equal(f.snapshot().decision.mode, 'delegate')
  const result = await f.execute('delegation_plan', { relation: 'continue', decisionReason: '继续原后端任务，不重新安排。', start: true, goal: '沿用后端', tasks: [card('ignored')] })
  assert.equal(result.plan.tasks[0].id, 'backend')
  assert.equal(result.plan.tasks[0].status, 'running')
  assert.equal(f.engine.decisionFor(f.parent.id).mode, 'direct')
  assert.equal(f.pending.length, 1)
})

test('an interrupted delegated plan resumes from continue without overwriting the direct coordinator decision', async () => {
  const f = await fixture(); await f.plan([card('backend')]); await f.execute('delegation_run')
  await f.execute('delegation_decide', { relation: 'update', mode: 'direct', reason: '主控处理独立前端，原后端继续。' })
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'continue-mixed', source: { kind: 'user' }, content: '继续原任务' } })
  await f.execute('delegation_decide', { relation: 'continue', messageId: 'continue-mixed' })
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.pending.length, 2)
  assert.equal(f.engine.decisionFor(f.parent.id).mode, 'direct')
  assert.equal(f.snapshot().decision.mode, 'delegate')
})

test('a different request cannot start the previous delegation after recording its own direct update', async () => {
  const f = await fixture(); await f.plan([card('old')])
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'another', source: { kind: 'user' }, content: '单独处理另一项需求' } })
  await f.execute('delegation_decide', { relation: 'new', messageId: 'another', mode: 'direct', reason: '另一需求由主控直接处理。' })
  await f.execute('delegation_decide', { relation: 'update', messageId: 'another', mode: 'direct', reason: '继续主控的独立需求，不更改旧任务。' })
  await assert.rejects(f.execute('delegation_run'), /当前需求|关联|delegation_decide/)
  assert.equal(f.pending.length, 0)
  assert.equal(f.snapshot().tasks[0].status, 'queued')
})

test('delegated dependencies advance while the coordinator decision records direct independent work', async () => {
  const f = await fixture(); await f.plan([card('first'), card('second', { dependsOn: ['first'] })]); await f.execute('delegation_run')
  await f.execute('delegation_decide', { relation: 'update', mode: 'direct', reason: '主控处理独立前端，两个后端任务沿用原计划。' })
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'first' })
  await f.execute('delegation_review', { taskId: 'first', verdict: 'accept', findings: [{ criterion: 0, finding: '已核对', evidence: [proof.results[0].ref] }] })
  await waitFor(() => f.snapshot().tasks[1].status === 'running')
  assert.equal(f.pending.length, 2)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  assert.equal(f.snapshot().tasks[1].attempts, 1)
  assert.equal(f.engine.decisionFor(f.parent.id).mode, 'direct')
  assert.equal(f.snapshot().decision.mode, 'delegate')
})

test('new plans cannot start without a valid delegation reason; legacy queued plans remain compatible', async () => {
  const f = await fixture()
  await f.execute('delegation_plan', { goal: '先准备再决定', tasks: [card('a')] })
  await assert.rejects(f.execute('delegation_run'), /delegation_decide/)
  assert.equal(f.calls.length, 0)
  await assert.rejects(f.execute('delegation_decide', { mode: 'delegate', reason: '' }), /非空/)
  await assert.rejects(f.execute('delegation_decide', { mode: 'other', reason: '执行核对工作后由主控验收。' }), /direct.*delegate/)
  await assert.rejects(f.execute('delegation_decide', { mode: 'direct', reason: '准备直接重复修改这些交付文件。' }), /不能同时/)
  assert.equal(f.calls.length, 0)
  await f.execute('delegation_decide', { mode: 'delegate', reason: '执行模型核对文件，主控独立验证并验收结果。' })
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 1)

  const legacy = await fixture()
  await legacy.execute('delegation_plan', { goal: '旧版已排队任务', tasks: [card('old')] })
  await legacy.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    delete stored.plans[0].decisionProtocolVersion
    delete stored.decisions
    await writeFile(file, JSON.stringify(stored))
  })
  await legacy.execute('delegation_run')
  assert.equal(legacy.calls.length, 1)
  assert.equal(legacy.snapshot().decision, null, 'legacy startup must not invent a reason')
})

test('review uses the dispatching coordinator snapshot across model changes and reload instead of saved review overrides', async () => {
  const f = await fixture({ models: { worker: { provider: 'local', model: 'cheap' }, reviewer: { provider: 'retired', model: 'obsolete-reviewer' } } })
  let main = { provider: 'local', model: 'dispatcher-high', reasoningEffort: 'high' }
  f.parent.session.requestHeader = () => ({ config: main })
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  const dispatcher = f.snapshot().tasks[0].dispatcherModel
  assert.equal(dispatcher.model, 'dispatcher-high')
  assert.equal(dispatcher.reasoningEffort, 'high')
  assert.equal(dispatcher.attempt, 1)
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).plans[0].tasks[0].dispatcherModel.model, 'dispatcher-high')
  main = { provider: 'local', model: 'later-selector', reasoningEffort: 'low' }
  f.config.enabled = false
  await f.report(0, { status: 'DONE', summary: '执行已返回', report: '等待原分发者模型审查' })
  f.pending[0].resolve({ stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
  await f.reload()
  f.config.enabled = true
  await f.execute('delegation_audit', { taskId: 'a' })
  const audit = f.snapshot().tasks[0].audit
  assert.deepEqual(f.calls[1].request.agentOptions, { provider: 'local', model: 'dispatcher-high', reasoningEffort: 'high' })
  assert.equal(audit.modelRoute.source, 'dispatcher')
  let sent = 0
  f.emit('llm/stream', { sessionId: audit.childId, provider: 'local', model: 'dispatcher-high', reasoningEffort: 'high' }, () => { sent++ })
  assert.throws(() => f.emit('llm/stream', { sessionId: audit.childId, provider: 'local', model: 'later-selector', reasoningEffort: 'low' }, () => { sent++ }), /模型请求与任务配置不一致/)
  assert.equal(sent, 1)
  assert.equal(f.snapshot().tasks[0].dispatcherModel.model, 'dispatcher-high')
})

test('review retries keep the original dispatcher and a new worker attempt captures the new coordinator', async () => {
  const f = await fixture()
  f.parent.options = { provider: 'local', model: 'first-coordinator', reasoningEffort: 'high' }
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  f.pending[1].reject(new Error('审查服务暂时失败'))
  await waitFor(() => f.snapshot().tasks[0].audit.status === 'failed')
  f.parent.options = { provider: 'local', model: 'second-coordinator', reasoningEffort: 'low' }
  await f.execute('delegation_audit', { taskId: 'a', message: '原服务已恢复，重试审查' })
  assert.equal(f.calls[2].request.agentOptions.model, 'first-coordinator')
  assert.equal(f.calls[2].request.agentOptions.reasoningEffort, 'high')
  await f.finishAudit(2, { specVerdict: 'pass', qualityVerdict: 'pass', issues: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [
    { criterion: 0, severity: 'important', finding: '交付缺少约定内容', evidence: [proof.callId] },
  ] })
  assert.equal(f.snapshot().tasks[0].dispatcherModel.model, 'second-coordinator')
  assert.equal(f.snapshot().tasks[0].dispatcherModel.attempt, 2)
  await f.complete(3, { stopReason: 'completed', output: [] })
  assert.equal(f.calls[4].request.agentOptions.model, 'second-coordinator')
  assert.equal(f.calls[4].request.agentOptions.reasoningEffort, 'low')
  const events = await readFile(path.join(f.snapshot().archive.directory, 'events.jsonl'), 'utf8')
  assert.ok(events.includes('first-coordinator') && events.includes('second-coordinator'))
})

test('legacy returned work records a review-time fallback without rewriting its historical model route', async () => {
  const f = await fixture(); await f.plan([card('legacy')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    delete stored.plans[0].tasks[0].dispatcherModel
    await writeFile(file, JSON.stringify(stored))
  })
  const workerRoute = f.snapshot().tasks[0].modelRoute
  f.parent.options = { provider: 'local', model: 'legacy-review-coordinator' }
  await f.execute('delegation_audit', { taskId: 'legacy' })
  assert.deepEqual(f.snapshot().tasks[0].modelRoute, workerRoute)
  assert.equal(f.snapshot().tasks[0].dispatcherModel.source, 'legacy-review')
  assert.equal(f.calls[1].request.agentOptions.model, 'legacy-review-coordinator')
  const saved = await f.engine.readArchive(f.snapshot().archive.id)
  assert.match(saved.markdown, /旧任务缺少分发快照.*首次审查/s)
})

test('queued tasks capture the coordinator when actually dispatched rather than when the plan was created', async () => {
  const f = await fixture({ maxParallel: 1 })
  f.parent.options.model = 'first-coordinator'
  await f.plan([card('a'), card('b')]); await f.execute('delegation_run')
  assert.equal(f.snapshot().tasks[1].dispatcherModel, undefined)
  f.parent.options.model = 'next-coordinator'
  await f.complete(0, { stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot().tasks[1].status === 'running')
  assert.equal(f.snapshot().tasks[0].dispatcherModel.model, 'first-coordinator')
  assert.equal(f.snapshot().tasks[1].dispatcherModel.model, 'next-coordinator')
})

test('a completed plan remains archived but is not injected as the current plan for a new request', async () => {
  const options = { source: { messageId: 'request-old', text: '完成第一项交付' } }
  const f = await fixture(options); await f.plan([card('old-delivery')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'old-delivery', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'old-delivery', verdict: 'accept', findings: [{ criterion: 0, finding: '实际验证完成', evidence: [proof.callId] }] })
  const old = f.snapshot()
  assert.match(f.engine.summary('parent'), /old-delivery/)
  options.source = { messageId: 'request-new', text: '检查另一项代码调用' }
  assert.equal(f.engine.summary('parent'), '')
  const { nextAction: previousAction, ...previousResult } = old
  const { nextAction: currentAction, ...currentResult } = f.snapshot()
  assert.equal(previousAction.type, 'finished')
  assert.notEqual(currentAction.type, 'finished', 'the old receipt must not finish a different current request')
  assert.deepEqual(currentResult, previousResult, 'request selection must not rewrite the old result')
  assert.equal(f.engine.hasPending('parent'), false)
  const archive = await f.engine.readArchive(old.archive.id)
  assert.equal(archive.plan.completion.id, old.completion.id)
  assert.equal(archive.plan.source.messageId, 'request-old')
  assert.equal(f.pending.length, 1)
})

test('a host-stopped receipt is not injected after a later unregistered message, including after reload', async () => {
  const source = { messageId: 'model-sources', text: '接入本地网关和账号登录' }
  const f = await fixture({ source })
  await f.plan([card('gateway')])
  await f.execute('delegation_control', { action: 'stop', taskId: 'gateway', reason: '停止排队的网关任务' })
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  const { completion, archive } = f.snapshot()
  assert.equal(completion.outcome, 'cancelled')
  assert.match(completion.reason, /宿主中断/)
  assert.ok(f.engine.summary(f.parent.id).includes(completion.id), 'the receipt is part of the turn that ended the plan')

  await tick()
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-turn',
    inserted: [{ id: 'startup-repair', source: { kind: 'user' }, content: [{ type: 'text', text: '启动报错了' }] }] } })
  await f.reload()
  assert.equal(f.engine.sourceOf(f.parent.id).messageId, source.messageId)
  assert.equal(f.engine.pendingMessages(f.parent.id).at(-1).messageId, 'startup-repair')
  assert.equal(f.engine.summary(f.parent.id), '')
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.equal(f.snapshot().completion.id, completion.id)
  assert.equal((await f.engine.readArchive(archive.id)).plan.completion.id, completion.id)
})

test('completed unregistered history does not block a new delegated request or reappear after reload', async () => {
  const f = await fixture()
  for (let i = 0; i < 43; i++) {
    f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'old-' + i, source: { kind: 'user' }, content: '以前已答复的聊天 ' + i } })
    f.emit('session/event', f.parent, { type: 'turn/end', data: { turn: i + 1, reason: { kind: 'completed' } } })
  }
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'new-work', source: { kind: 'user' }, content: '现在委派核对指定文件' } })
  const result = await f.execute('delegation_plan', { goal: '核对当前文件', relation: 'new', messageId: 'new-work',
    decisionReason: '独立核对工作由执行者完成，主控验证。', start: true, tasks: [card('check')] })
  assert.equal(result.plan.tasks[0].status, 'running')
  assert.equal(f.calls.length, 1)
  assert.equal(result.context.decisionCurrent, true)
  assert.deepEqual(result.context.pendingMessages, [])
  assert.equal(result.context.historicalMessageCount, 43)
  assert.equal(f.engine.requestContext(f.parent.id).messages.filter(message => !message.resolution).length, 43, 'history is retained without invented decisions')
  await f.reload()
  const restored = await f.execute('delegation_status')
  assert.equal(restored.context.decisionCurrent, true)
  assert.deepEqual(restored.context.pendingMessages, [])
  assert.equal(restored.context.historicalMessageCount, 43)
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 2, 'only the interrupted original task resumes')
})

test('a new request boundary preserves sibling input and later supplements instead of selecting the last message', async () => {
  const f = await fixture()
  const input = id => f.emit('session/event', f.parent, { type: 'user/message', data: { id, source: { kind: 'user' }, content: id } })
  input('old-chat')
  f.emit('session/event', f.parent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  input('first-current'); input('second-current')
  await f.execute('delegation_decide', { relation: 'new', messageId: 'second-current', mode: 'delegate', reason: '本轮核对工作交执行者。' })
  assert.deepEqual(f.engine.pendingMessages(f.parent.id).map(message => message.messageId), ['first-current'])
  assert.equal(f.engine.decisionCurrent(f.parent.id), false)
  await f.execute('delegation_decide', { relation: 'continue', messageId: 'first-current' })
  await f.execute('delegation_plan', { goal: '核对文件', tasks: [card('check')] })
  input('extra-a'); input('extra-b')
  await f.execute('delegation_decide', { relation: 'continue', messageId: 'extra-b' })
  await assert.rejects(f.execute('delegation_run'), /关联/)
  await f.reload()
  assert.deepEqual(f.engine.pendingMessages(f.parent.id).map(message => message.messageId), ['extra-a'])
  await f.execute('delegation_decide', { relation: 'continue', messageId: 'extra-a' })
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 1)
  assert.equal(f.engine.historicalMessages(f.parent.id)[0].messageId, 'old-chat')
})

test('legacy saved decisions recover the input boundary from completed native turns without inventing resolutions', async () => {
  const f = await fixture()
  const emit = (type, data) => { f.parent.session.appended.push({ type, data }); f.emit('session/event', f.parent, { type, data }) }
  for (let i = 0; i < 43; i++) {
    emit('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'legacy-' + i, source: { kind: 'user' }, content: '历史聊天 ' + i }] })
    emit('turn/start', { turn: i + 1 })
    emit('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    emit('turn/end', { turn: i + 1, reason: { kind: 'completed' } })
  }
  emit('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'legacy-current', source: { kind: 'user' }, content: '当前核对需求' }] })
  emit('turn/start', { turn: 44 })
  emit('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  await f.execute('delegation_plan', { goal: '核对当前文件', relation: 'new', messageId: 'legacy-current',
    decisionReason: '执行者核对，主控实际验收。', tasks: [card('legacy-check')] })
  const get = f.ctx.get
  f.ctx.get = name => name === 'agents' ? { get: () => undefined, list: () => [] } : get(name)
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    for (const entry of stored.decisions) { delete entry.requestMessageStartId; delete entry.completedInputMessageId }
    stored.plans[0].decision = null
    await writeFile(file, JSON.stringify(stored))
  })
  f.ctx.get = get
  await f.emit('agent/created', { agent: f.parent })
  const result = await f.execute('delegation_status')
  assert.equal(result.context.historicalMessageCount, 43)
  assert.deepEqual(result.context.pendingMessages, [])
  assert.equal(result.context.decisionCurrent, true)
  await f.execute('delegation_decide', { relation: 'new', messageId: 'legacy-current', mode: 'delegate', reason: '确认原卡片的委派方式。' })
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 1)
  assert.equal(f.engine.requestContext(f.parent.id).messages.filter(message => message.resolution).length, 1)
})

test('a completed turn cannot retire a queued message or an input from an unfinished managed request', async () => {
  const f = await fixture()
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'answered', source: { kind: 'user' }, content: '已答复' } })
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ id: 'queued', source: { kind: 'user' }, content: '还未送达的要求' }] } })
  f.emit('session/event', f.parent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'latest', source: { kind: 'user' }, content: '新的要求' } })
  await f.execute('delegation_decide', { relation: 'new', messageId: 'latest', mode: 'delegate', reason: '当前需求由执行者核对。' })
  assert.deepEqual(f.engine.pendingMessages(f.parent.id).map(message => message.messageId), ['queued'])
  await f.execute('delegation_decide', { relation: 'continue', messageId: 'queued' })
  await f.execute('delegation_plan', { goal: '核对文件', tasks: [card('check')] }); await f.execute('delegation_run')
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'unfinished-extra', source: { kind: 'user' }, content: '原任务增加要求' } })
  f.emit('session/event', f.parent, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'other-request', source: { kind: 'user' }, content: '另外的新任务' } })
  await f.execute('delegation_decide', { relation: 'new', messageId: 'other-request', mode: 'delegate', reason: '新增独立需求。' })
  assert.deepEqual(f.engine.pendingMessages(f.parent.id).map(message => message.messageId), ['unfinished-extra'])
  assert.equal(f.calls.length, 1)
})

test('the coordinator can recover its own pending messages without creating a plan', async () => {
  const f = await fixture()
  for (const [id, text] of [['writing-request', '按评审写出完整文章'], ['writing-continue', '继续']]) {
    f.emit('session/event', f.parent, { type: 'user/message', data: { id, source: { kind: 'user' }, content: text } })
  }
  const result = await f.execute('delegation_status')
  const rendered = JSON.parse(f.render('delegation_status', {}, result))
  assert.equal(rendered.plan, null)
  assert.equal(rendered.context.sessionId, f.parent.id)
  assert.deepEqual(rendered.context.pendingMessages.map(message => [message.messageId, message.text]),
    [['writing-request', '按评审写出完整文章'], ['writing-continue', '继续']])
  assert.equal(rendered.nextAction.type, 'resolve_message')
  assert.equal(f.snapshot(), undefined)
  assert.equal(f.calls.length, 0)
  await assert.rejects(f.execute('delegation_status', { taskId: 'missing', detail: 'full' }), /创建任务计划/)
  await assert.rejects(f.execute('delegation_status', { detail: 'full' }), /taskId|任务/)
  await f.reload()
  assert.deepEqual((await f.execute('delegation_status')).context.pendingMessages, result.context.pendingMessages)
})

test('ambiguous message errors expose real candidates and a recovery action without selecting the latest message', async () => {
  const f = await fixture()
  for (const [id, text] of [['writing-request', '按评审写出完整文章'], ['writing-continue', '继续']]) {
    f.emit('session/event', f.parent, { type: 'user/message', data: { id, source: { kind: 'user' }, content: text } })
  }
  for (const args of [{}, { messageId: 'invented-other-session' }]) {
    await assert.rejects(f.execute('delegation_decide', { relation: 'new', mode: 'delegate', reason: '执行者撰写，主控验收。', ...args }), error => {
      for (const text of ['writing-request', '按评审写出完整文章', 'writing-continue', 'delegation_decide', 'messageId']) assert.ok(error.message.includes(text), text)
      return true
    })
  }
  assert.equal(f.engine.pendingMessages(f.parent.id).length, 2)
  assert.equal(f.engine.decisionFor(f.parent.id), null)
  assert.equal(f.calls.length, 0)
})

test('an accepted historical plan keeps pending message identities through summary rendering and reload', async () => {
  const f = await fixture()
  await f.plan([card('old-review')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'old-review' })
  await f.execute('delegation_review', { taskId: 'old-review', verdict: 'accept', findings: [
    { criterionId: 'C1', finding: '旧评审已核对', evidence: [proof.results[0].ref] }] })
  const completion = f.snapshot().completion, archiveId = f.snapshot().archive.id
  for (const [id, text] of [['new-writing', '按三份评审写发布稿'], ['continue-first', '继续'], ['continue-second', '继续执行']]) {
    f.emit('session/event', f.parent, { type: 'user/message', data: { id, source: { kind: 'user' }, content: text } })
  }
  const status = async () => JSON.parse(f.render('delegation_status', {}, await f.execute('delegation_status')))
  let rendered = await status()
  assert.equal(rendered.plan.status, 'accepted')
  assert.equal(rendered.nextAction.type, 'resolve_message')
  assert.equal(rendered.plan.nextAction.type, 'resolve_message')
  assert.equal(rendered.plan.pendingMessages.length, 3)
  const first = await f.execute('delegation_decide', { relation: 'new', messageId: 'new-writing', mode: 'delegate', reason: '执行者按评审写稿，主控验证验收。' })
  assert.equal(first.nextAction.type, 'resolve_message')
  await f.reload()
  rendered = await status()
  assert.equal(rendered.context.source.messageId, 'new-writing')
  assert.equal(rendered.context.planMatchesRequest, false)
  assert.deepEqual(rendered.context.pendingMessages.map(message => message.messageId), ['continue-first', 'continue-second'])
  assert.deepEqual(rendered.plan.pendingMessages, rendered.context.pendingMessages)
  for (const message of rendered.context.pendingMessages) await f.execute('delegation_decide', { relation: 'continue', messageId: message.messageId })
  rendered = await status()
  assert.equal(rendered.nextAction.type, 'handle_request')
  assert.equal(rendered.nextAction.mode, 'delegate')
  assert.match(rendered.nextAction.message, /delegation_plan/)
  assert.equal(rendered.context.pendingMessages.length, 0)
  assert.deepEqual(f.snapshot().completion, completion)
  assert.equal((await f.engine.readArchive(archiveId)).plan.completion.id, completion.id)
  assert.equal(f.calls.length, 1, 'message recovery must not reopen an agent')
  const next = await f.execute('delegation_plan', { goal: '按评审写发布稿', decisionReason: '执行者写稿，主控验收。', tasks: [card('write-article')] })
  assert.equal(next.context.planMatchesRequest, true)
  assert.equal(next.plan.source.messageId, 'new-writing')
  assert.notEqual(next.plan.archive.id, archiveId)
})

test('pending message recovery does not expose another coordinator session', async () => {
  const f = await fixture(), other = { id: 'other-coordinator', session: { header: {} } }
  const get = f.ctx.get
  f.ctx.get = name => name === 'agents' ? { get: id => id === other.id ? other : get(name).get(id), list: () => [...get(name).list(), other] } : get(name)
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'own-message', source: { kind: 'user' }, content: '当前工程写稿' } })
  f.emit('session/event', other, { type: 'user/message', data: { id: 'foreign-message', source: { kind: 'user' }, content: '另一工程的内容' } })
  for (const [agent, expected, excluded] of [[f.parent, 'own-message', 'foreign-message'], [other, 'foreign-message', 'own-message']]) {
    const result = await f.execute('delegation_status', {}, agent)
    assert.deepEqual(result.context.pendingMessages.map(message => message.messageId), [expected])
    assert.ok(!f.render('delegation_status', {}, result).includes(excluded))
    await assert.rejects(f.execute('delegation_decide', { relation: 'new', mode: 'direct', reason: '核对当前工程。', messageId: excluded }, agent), error => {
      assert.ok(error.message.includes(expected))
      assert.ok(!error.message.includes(excluded))
      return true
    })
  }
})

test('a new delegated request waits for the original plan before creating its own and remains visible in the old receipt output', async () => {
  const f = await fixture()
  await f.plan([card('old')]); await f.execute('delegation_run')
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'next-delegation', source: { kind: 'user' }, content: '接着委派另一项任务' } })
  const decision = await f.execute('delegation_decide', { relation: 'new', messageId: 'next-delegation', mode: 'delegate', reason: '另一项任务仍需执行者核对。' })
  assert.equal(decision.nextAction.type, 'wait', 'the existing plan must settle before starting a second delegated request')
  assert.equal(decision.context.planMatchesRequest, false)
  assert.equal(f.calls.length, 1)
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'old' })
  const accepted = await f.execute('delegation_review', { taskId: 'old', verdict: 'accept', findings: [
    { criterionId: 'C1', finding: '旧任务已核对', evidence: [proof.results[0].ref] }] })
  assert.equal(accepted.nextAction.type, 'handle_request')
  const rendered = f.render('delegation_review', {}, accepted)
  assert.match(rendered, /next-delegation/)
  assert.match(rendered, /handle_request/)
  assert.equal(f.conclusions.includes('parent'), false)
})

test('request and elapsed reminders keep the same worker running without waking the coordinator', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const f = await fixture({ taskTimeoutMinutes: 1 })
  await f.plan([card('continuous')]); await f.execute('delegation_run')
  const childId = f.children[0].id
  for (let i = 0; i < 85; i++) f.emit('llm/stream', { sessionId: childId, provider: 'local', model: 'cheap' }, () => {})
  t.mock.timers.tick(70_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.snapshot().tasks[0].childId, childId)
  assert.equal(f.calls.length, 1)
  assert.equal(f.parent.injected.length, 0)
  assert.equal(f.snapshot().tasks[0].supervision.used, 0)
  assert.equal(f.snapshot().tasks[0].supervision.metrics.requests, 85)
  assert.ok(f.snapshot().tasks[0].supervision.notices.REQUEST_VOLUME)
  assert.ok(f.snapshot().tasks[0].supervision.notices.ELAPSED_TIME)
  t.mock.timers.reset()
  await f.complete(0, { stopReason: 'completed', output: [] })
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('model-facing status omits long reports while scoped details and stored evidence remain complete', async () => {
  const f = await fixture(); await f.plan([card('compact')]); await f.execute('delegation_run')
  const report = '完整交付证据'.repeat(3000)
  await f.complete(0, { stopReason: 'completed', output: [{ type: 'text', text: report }] })
  const status = await f.execute('delegation_status')
  const rendered = f.render('delegation_status', {}, status)
  assert.ok(rendered.length < JSON.stringify(status).length * 0.3)
  assert.ok(!rendered.includes(report))
  const detail = await f.execute('delegation_status', { taskId: 'compact', detail: 'full' })
  assert.equal(detail.task.report, report)
  await assert.rejects(f.execute('delegation_status', { detail: 'full' }), /taskId|任务/)
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).plans[0].tasks[0].report, report)
})

test('request usage includes preparation, both child roles and retries, deduplicates messages and survives reload', async () => {
  const f = await fixture()
  const message = (agent, seq, usage) => f.emit('session/event', agent, { type: 'assistant/message', seq, data: { usage } })
  f.emit('llm/stream', { sessionId: 'parent', provider: 'local', model: 'parent' }, () => {})
  message(f.parent, 1, { inputTokens: 100, cacheReadTokens: 200, outputTokens: 10 })
  assert.equal(f.engine.requestUsage('parent').roles[0].inputTokens, 100)
  await f.plan([card('usage', { complexity: 'complex' })]); await f.execute('delegation_run')
  const child = f.children[0]
  f.emit('llm/stream', { sessionId: child.id, provider: 'local', model: 'cheap' }, () => {})
  message(child, 2, { inputTokens: 300, cacheReadTokens: 400, outputTokens: 20 })
  message(child, 2, { inputTokens: 300, cacheReadTokens: 400, outputTokens: 20 })
  await f.complete(0, { stopReason: 'completed', output: [] })
  const audit = f.children[1]
  f.emit('llm/stream', { sessionId: audit.id, provider: 'local', model: 'parent' }, () => {})
  message(audit, 3, { inputTokens: 500, outputTokens: 30 })
  await f.finishAudit(1, { specVerdict: 'pass', qualityVerdict: 'pass', issues: [] })
  const usage = f.snapshot().usage
  assert.deepEqual(usage.roles.map(row => [row.role, row.inputTokens, row.cacheReadTokens, row.outputTokens]),
    [['coordinator', 100, 200, 10], ['worker', 300, 400, 20], ['reviewer', 500, null, 30]])
  assert.equal(usage.roles[1].responses, 1)
  const markdown = await readFile(f.snapshot().archive.summaryPath, 'utf8')
  assert.match(markdown, /本次需求用量/)
  assert.match(markdown, /缓存读取.*200/)
  await f.reload()
  assert.deepEqual(f.snapshot().usage, usage)
  const reread = f.engine.requestUsage('parent')
  message(f.parent, 1, { inputTokens: 100, cacheReadTokens: 200, outputTokens: 10 })
  assert.deepEqual(f.engine.requestUsage('parent'), reread)
  const proof = await f.execute('delegation_verify', { taskId: 'usage', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'usage', verdict: 'rework', issues: [
    { criterion: 0, severity: 'important', finding: '需要补充原要求', evidence: [proof.callId] },
  ] })
  await f.execute('delegation_run')
  const retry = f.children.at(-1)
  f.emit('llm/stream', { sessionId: retry.id, provider: 'local', model: 'cheap' }, () => {})
  message(retry, 4, { inputTokens: 50, outputTokens: 5 })
  assert.deepEqual(f.snapshot().usage.roles.filter(row => row.role === 'worker').map(row => [row.attempt, row.inputTokens]), [[1, 300], [2, 50]])
})

test('direct usage follows the actual request model across selector changes and reload without creating a plan', async () => {
  const options = { source: { messageId: 'direct-one', text: '小修直接完成' } }
  const f = await fixture(options)
  f.emit('llm/stream', { sessionId: 'parent', provider: 'local', model: 'parent' }, () => {})
  f.parent.options.model = 'new-selection'
  f.emit('session/event', f.parent, { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 12, cacheReadTokens: 8, outputTokens: 3 } } })
  const first = f.engine.requestUsage('parent')
  assert.equal(first.roles[0].model, 'parent')
  assert.equal(first.roles[0].inputTokens, 12)
  assert.equal(f.snapshot(), undefined)
  assert.equal(f.calls.length, 0)
  await f.reload()
  assert.deepEqual(f.engine.requestUsage('parent'), first)
  options.source = { messageId: 'direct-two', text: '另一个小需求' }
  f.emit('llm/stream', { sessionId: 'parent', provider: 'local', model: 'new-selection' }, () => {})
  f.emit('session/event', f.parent, { type: 'assistant/message', seq: 2, data: {} })
  const next = f.engine.requestUsage('parent')
  assert.equal(next.requestId, 'direct-two')
  assert.equal(next.complete, false)
  assert.equal(next.roles[0].inputTokens, null)
  assert.equal(next.roles[0].requests, 1)
  assert.equal(f.calls.length, 0)
})

test('read-only reviewers keep working and may checkpoint their evidence without spending correction allowance', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const f = await fixture({ taskTimeoutMinutes: 1 })
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  t.mock.timers.reset()
  await f.complete(0, { stopReason: 'completed', output: [] })
  const audit = f.children[1]
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  for (let i = 0; i < 7; i++) {
    f.engine.observe({ agent: audit, name: 'read', arguments: { file_path: `part-${i}.js` }, callId: `part-${i}` }, { isError: false, content: [] })
    t.mock.timers.tick(5 * 60_000)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(f.engine.guardChild({ agent: audit, name: 'delegation_checkpoint' }), undefined)
  await f.checkpoint(1, { phase: 'verification', summary: '已核对七份交付物。', nextStep: '提交审查报告。', evidence: ['part-6'] })
  const full = await f.execute('delegation_status', { taskId: 'a', detail: 'full' })
  assert.equal(full.task.audit.supervision.evidenceIndex, undefined, 'review evidence lookup stays internal in worker detail too')
  assert.equal(f.snapshot().tasks[0].audit.status, 'running')
  assert.equal(f.snapshot().tasks[0].audit.supervision.used, 0)
  assert.equal(f.snapshot().tasks[0].audit.supervision.pending, null)
  assert.equal(f.parent.injected.filter(message => message.source.kind === 'delegation-supervision').length, 0)
  assert.equal(f.calls.length, 2)
})

test('default execution limits dispatch four tasks and retain the expanded plan and time budgets', async () => {
  const f = await fixture()
  await f.plan(['a', 'b', 'c', 'd', 'e'].map(id => card(id)))
  await f.execute('delegation_run')
  const plan = f.snapshot()
  assert.equal(f.calls.length, 4)
  assert.equal(plan.tasks[4].status, 'queued')
  assert.equal(plan.activationBudget.limit, 64)
  for (const task of plan.tasks.slice(0, 4)) {
    assert.equal(task.supervision.remindAt - task.supervision.startedAt, 120 * 60_000)
  }
})

test('execution ignores complexity and both independent audit paths use the dispatching coordinator', async () => {
  const f = await fixture({ autoConclude: true, models: {
    worker: { provider: 'local', model: 'low-worker' }, reviewer: { provider: 'local', model: 'high-reviewer' },
  } })
  await f.plan([card('routine'), card('complex', { complexity: 'complex' })])
  await f.execute('delegation_run')
  assert.deepEqual(f.calls.map(call => call.request.agentOptions.model), ['low-worker', 'low-worker'])
  assert.deepEqual(f.snapshot().tasks.map(task => task.modelRoute.role), ['worker', 'worker'])
  await f.report(1, { status: 'DONE', summary: '复杂任务已按方案执行', report: '交付物等待高模型核对' })
  await waitFor(() => f.calls.length === 3)
  assert.equal(f.calls[2].request.agentOptions.model, 'parent')
  assert.equal(f.snapshot().tasks[1].audit.modelRoute.role, 'reviewer')
  await f.report(0, { status: 'DONE', summary: '普通任务已执行', report: '交付物等待核对' })
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
  await f.execute('delegation_audit', { taskId: 'routine' })
  assert.equal(f.calls[3].request.agentOptions.model, 'parent')
  assert.equal(f.parent.options.model, 'parent')
  const saved = await f.engine.readArchive(f.snapshot().archive.id)
  assert.match(saved.markdown, /模型角色：执行模型/)
  assert.match(saved.markdown, /审查模型：local \/ parent/)
})

test('an unset worker never inherits the coordinator and review uses the saved dispatcher route', async () => {
  const f = await fixture({ autoConclude: true, models: { worker: null, reviewer: null } })
  await f.plan([card('a', { complexity: 'complex' })])
  await assert.rejects(f.execute('delegation_run'), /执行模型尚未配置/)
  assert.equal(f.calls.length, 0)
  assert.equal(f.snapshot().tasks[0].attempts, 0)
  assert.equal(f.snapshot().activationBudget.used, 0)
  assert.equal(f.snapshot().tasks[0].issue.role, 'worker')
  f.config.models.worker = { provider: 'local', model: 'low-worker' }
  await f.execute('delegation_run')
  await f.report(0, { status: 'DONE', summary: '已执行', report: '交付物待审查' })
  await waitFor(() => f.calls.length === 2)
  assert.equal(f.calls[0].request.agentOptions.model, 'low-worker')
  assert.equal(f.calls[1].request.agentOptions.model, 'parent')
  assert.equal(f.snapshot().tasks[0].audit.modelRoute.source, 'dispatcher')
  f.parent.options.model = 'changed-parent'
  let sent = 0
  const childId = f.snapshot().tasks[0].audit.childId
  f.emit('llm/stream', { sessionId: childId, provider: 'local', model: 'parent' }, () => { sent++ })
  assert.equal(sent, 1)
  assert.equal(f.snapshot().tasks[0].audit.modelRoute.actual.model, 'parent')
})

test('an unavailable dispatcher service blocks complex work before spending a worker activation', async () => {
  const f = await fixture({ models: { worker: { provider: 'local', model: 'low-worker' }, reviewer: { provider: 'retired', model: 'high-reviewer' } } })
  f.parent.options = { provider: 'retired', model: 'dispatcher-model' }
  await f.plan([card('a', { complexity: 'complex' })])
  await assert.rejects(f.execute('delegation_run'), /审查模型/)
  assert.equal(f.calls.length, 0)
  assert.equal(f.snapshot().tasks[0].issue.role, 'reviewer')
  assert.equal(f.snapshot().activationBudget.used, 0)
})

test('a coordinator cannot use an unexplained stop as successful cleanup', async () => {
  const f = await fixture()
  await f.plan([card('responsive-layout')]); await f.execute('delegation_run')
  await assert.rejects(f.execute('delegation_control', { taskId: 'responsive-layout', action: 'stop' }), /取消原因/)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.pending[0].receipt.disposed, undefined)
  await f.execute('delegation_control', { taskId: 'responsive-layout', action: 'stop', reason: '用户明确取消本次修改' })
  assert.equal(f.snapshot().status, 'cancelled')
  assert.equal(f.snapshot().tasks[0].error, null)
  assert.equal(f.snapshot().tasks[0].stop.reason, '用户明确取消本次修改')
  assert.equal(f.snapshot().tasks[0].review, null)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('an unexplained whole-plan cancel preserves failure and requires an explicit task retry', async () => {
  const f = await fixture({ maxAttempts: 2 })
  await f.plan([card('a')]); await f.execute('delegation_run')
  f.pending[0].reject(new Error('模型服务短暂不可用'))
  await waitFor(() => f.snapshot().tasks[0].status === 'failed')
  const result = await f.execute('delegation_cancel')
  assert.equal(result.status, 'blocked')
  assert.equal(f.snapshot().cancelled, false)
  assert.equal(f.snapshot().tasks[0].status, 'failed')
  assert.equal(f.calls.length, 1)
  await f.execute('delegation_control', { taskId: 'a', action: 'retry', message: '已处理服务错误，只重试失败任务' })
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.snapshot().tasks[0].attempts, 2)
  assert.equal(f.calls.length, 2)
  assert.equal(f.snapshot().completion, null)
})

test('an explicit reason still cancels a failed plan, while exhausted retries stay blocked', async () => {
  const explicit = await fixture({ maxAttempts: 2 })
  await explicit.plan([card('a')]); await explicit.execute('delegation_run')
  explicit.pending[0].reject(new Error('外部服务不可用'))
  await waitFor(() => explicit.snapshot().tasks[0].status === 'failed')
  await explicit.cancel({ reason: '用户明确取消，不再继续尝试' })
  assert.equal(explicit.snapshot().status, 'cancelled')
  assert.equal(explicit.snapshot().completion.outcome, 'cancelled')
  await assert.rejects(explicit.execute('delegation_run'), /计划已明确取消/)

  const exhausted = await fixture({ maxAttempts: 1 })
  await exhausted.plan([card('b')]); await exhausted.execute('delegation_run')
  exhausted.pending[0].reject(new Error('重试额度已用尽'))
  await waitFor(() => exhausted.snapshot().tasks[0].status === 'failed')
  const result = await exhausted.execute('delegation_cancel')
  assert.equal(result.status, 'blocked')
  assert.equal(exhausted.snapshot().cancelled, false)
  assert.equal(exhausted.snapshot().completion.outcome, 'blocked')
  assert.equal(exhausted.calls.length, 1)
})

test('a legacy internal cancellation can resume the original plan after the retry limit is raised', async () => {
  const f = await fixture({ maxAttempts: 2 })
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.cancel()
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    stored.plans[0].cancelledBy = 'implicit'
    stored.plans[0].tasks[0].stop.reason = '主控明确取消整个计划'
    await writeFile(file, JSON.stringify(stored))
  })
  assert.equal(f.snapshot().status, 'cancelled')
  const result = await f.execute('delegation_run')
  assert.equal(result.plan.status, 'running')
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.snapshot().tasks[0].attempts, 2)
  assert.equal(f.calls.length, 2)
})

test('a committed report concludes the original child and a failed tool result cannot become a report', async () => {
  const f = await fixture({ autoConclude: true })
  await f.plan([card('a')]); await f.execute('delegation_run')
  assert.equal(f.calls[0].delivery, 'caller')
  const childId = f.pending[0].receipt.childId
  assert.match(f.engine.guardChild({ agent: { id: childId }, name: 'send_message' }), /报告/)
  await f.report(0, { status: 'DONE', summary: '正式提交', report: '完整产物与验证记录' })
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
  assert.equal(f.snapshot().tasks[0].execution.commitState, 'committed')
  assert.equal(f.conclusions.filter(id => id === childId).length, 1)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  assert.match(f.engine.guardChild({ agent: { id: childId }, name: 'edit' }), /报告已提交/)
  const failed = await fixture({ autoConclude: true, reportResultError: true })
  await failed.plan([card('b')]); await failed.execute('delegation_run')
  await assert.rejects(failed.report(0, { status: 'DONE', summary: '尚未确认', report: '工具输出管线失败' }), /管线/)
  assert.notEqual(failed.snapshot().tasks[0].execution?.commitState, 'committed')
  assert.equal(failed.snapshot().tasks[0].review, null)
})

test('the final accepted tool result creates an authoritative receipt and concludes the coordinator', async () => {
  const f = await fixture({ autoConclude: true })
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.report(0, { status: 'DONE', summary: '等待验收', report: '文件与测试记录' })
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
  assert.equal(f.snapshot().completion, null)
  const evidence = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const result = await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', delivery: { handoff: 'deliver' }, findings: [{ criterion: 0, finding: '实际读取符合要求', evidence: [evidence.callId] }] })
  const receipt = f.snapshot().completion
  assert.equal(receipt.outcome, 'completed')
  assert.equal(receipt.accepted, 1)
  assert.deepEqual(receipt.remaining, [])
  assert.ok(receipt.evidence.includes(evidence.callId))
  assert.deepEqual(receipt.deliverables, [{ taskId: 'a', title: 'a', paths: ['result.txt'] }])
  assert.equal(result.completion.id, receipt.id)
  assert.equal(f.conclusions.filter(id => id === f.parent.id).length, 1)
  await f.execute('delegation_control', { taskId: 'a', action: 'stop' })
  await f.cancel()
  assert.equal(f.snapshot().completion.id, receipt.id)
  assert.equal(f.snapshot().status, 'accepted')
  await f.emit('session/event', { id: f.parent.id }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.equal(f.snapshot().completion.id, receipt.id, 'later host cleanup must preserve an accepted receipt')
  assert.notEqual(f.snapshot().cancelled, true)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  const saved = await f.engine.readArchive(f.snapshot().archive.id)
  assert.ok(saved.markdown.includes(receipt.id))
})

test('turn stopping repairs the same child twice and then blocks without reopening it', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.endTurn(0); await f.endTurn(0)
  assert.equal(f.children[0].injected.length, 2)
  assert.equal(f.snapshot().tasks[0].recovery.used, 2)
  await f.endTurn(0)
  await waitFor(() => f.snapshot().tasks[0].status === 'blocked')
  assert.equal(f.snapshot().tasks[0].issue.code, 'REPORT_REQUIRED')
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  assert.equal(f.calls.length, 1)
  await f.execute('delegation_status'); await f.reload()
  assert.equal(f.snapshot().tasks[0].recovery.used, 2)
  assert.equal(f.calls.length, 1)
})

test('coordinator recovery is bounded, persists and never turns unverified work into success', async () => {
  const f = await fixture({ autoConclude: true })
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.report(0, { status: 'DONE', summary: '已有产物', report: '等待主控验证' })
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
  await f.endTurn(); await f.endTurn()
  assert.equal(f.parent.injected.filter(message => message.source.kind === 'delegation-recovery').length, 2)
  await f.endTurn()
  assert.equal(f.snapshot().recovery.used, 2)
  assert.equal(f.snapshot().completion.outcome, 'blocked')
  assert.equal(f.snapshot().completion.accepted, 0)
  assert.match(f.snapshot().completion.reason, /两次|2/)
  await f.reload()
  assert.equal(f.snapshot().recovery.used, 2)
  assert.equal(f.calls.length, 1)
})

test('coordinator stopping waits on the original child and user cancellation prevents any wakeup', async () => {
  const f = await fixture({ autoConclude: true })
  await f.plan([card('a')]); await f.execute('delegation_run')
  const waiting = f.endTurn()
  await tick()
  assert.equal(f.parent.injected.length, 0)
  await f.report(0, { status: 'DONE', summary: '已返回', report: '等待实际验证' })
  await waiting
  assert.equal(f.calls.length, 1)
  assert.equal(f.parent.injected.filter(message => message.source.kind === 'delegation-result').length, 1)
  assert.equal(f.snapshot().recovery.used, 0)
  const cancelled = await fixture()
  await cancelled.plan([card('b')]); await cancelled.execute('delegation_run')
  const controller = new AbortController(), stop = cancelled.endTurn(undefined, controller.signal)
  controller.abort(new Error('用户停止'))
  await stop
  await cancelled.emit('session/event', { id: cancelled.parent.id }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await waitFor(() => cancelled.pending[0].receipt.disposed)
  assert.equal(cancelled.snapshot().cancelled, false)
  assert.equal(cancelled.snapshot().completion.outcome, 'blocked')
  assert.ok(cancelled.snapshot().interruption)
  assert.equal(cancelled.parent.injected.length, 0)
  assert.equal(cancelled.calls.length, 1)
  assert.equal(cancelled.pending[0].receipt.disposeCount, 1)
})

test('failed work and partial cancellation keep their causes in the generated receipt', async () => {
  const failed = await fixture()
  await failed.plan([card('a')]); await failed.execute('delegation_run')
  failed.pending[0].reject(new Error('模型服务 403，无访问权限'))
  await waitFor(() => failed.snapshot().tasks[0].status === 'failed')
  await failed.endTurn()
  assert.equal(failed.snapshot().completion.outcome, 'blocked')
  assert.match(failed.snapshot().completion.remaining[0].reason, /403/)
  await failed.execute('delegation_control', { taskId: 'a', action: 'stop', reason: '用户选择暂不处理服务权限' })
  assert.match(failed.snapshot().tasks[0].error, /403/)
  const partial = await fixture({ autoConclude: true })
  await partial.plan([card('a'), card('b')]); await partial.execute('delegation_run')
  await partial.report(0, { status: 'DONE', summary: 'a 已返回', report: '交付物 a' })
  await waitFor(() => partial.snapshot().tasks[0].status === 'review')
  const evidence = await partial.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await partial.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '已核对', evidence: [evidence.callId] }] })
  await partial.execute('delegation_control', { taskId: 'b', action: 'stop', reason: '用户取消剩余任务' })
  assert.equal(partial.snapshot().completion.outcome, 'partial')
  assert.equal(partial.snapshot().completion.accepted, 1)
  assert.match(partial.snapshot().completion.remaining[0].reason, /取消剩余/)
  assert.equal(partial.snapshot().status, 'cancelled')
  const saved = await partial.engine.readArchive(partial.snapshot().archive.id)
  assert.match(saved.markdown, /部分完成，其余已停止/)
  assert.match(saved.markdown, /取消来源：主控/)
  assert.match(saved.markdown, /取消剩余任务/)
})

test('a rejected acceptance result cannot commit success and cancellation wins a report race', async () => {
  const options = { autoConclude: true, reviewResultError: true }
  const f = await fixture(options)
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.report(0, { status: 'DONE', summary: '待验收', report: '已返回产物' })
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
  const evidence = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const review = { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '实际核对通过', evidence: [evidence.callId] }] }
  await assert.rejects(f.execute('delegation_review', review), /管线/)
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().tasks[0].pendingAcceptance, undefined)
  assert.equal(f.snapshot().completion, null)
  options.reviewResultError = false
  await f.execute('delegation_review', review)
  assert.equal(f.snapshot().completion.outcome, 'completed')

  const raced = await fixture({ autoConclude: true, async beforeResult(exec) {
    if (exec.name === 'delegation_report') await raced.cancel()
  } })
  await raced.plan([card('b')]); await raced.execute('delegation_run')
  await raced.report(0, { status: 'DONE', summary: '已写文件', report: '报告与取消同时发生时保留本报告' })
  await tick()
  const task = raced.snapshot().tasks[0]
  assert.equal(task.status, 'cancelled')
  assert.equal(task.report, '报告与取消同时发生时保留本报告')
  assert.notEqual(task.execution.commitState, 'committed')
  assert.equal(task.review, null)
  assert.equal(raced.snapshot().completion.outcome, 'cancelled')
  assert.equal(raced.pending[0].receipt.disposeCount, 1)
  assert.equal(raced.parent.injected.length, 0)
  assert.equal(raced.calls.length, 1)
})

test('plugin disposal rolls back an unconfirmed acceptance before saving the reload state', async () => {
  const f = await fixture({ autoConclude: true, async beforeResult(exec) {
    if (exec.name === 'delegation_review') await f.engine.dispose()
  } })
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.report(0, { status: 'DONE', summary: '已返回', report: '实际工具结果尚未确认验收' })
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
  const evidence = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '待工具确认', evidence: [evidence.callId] }] })
  const saved = JSON.parse(await readFile(f.file, 'utf8')).plans[0]
  assert.equal(saved.tasks[0].pendingAcceptance, undefined)
  assert.equal(saved.tasks[0].status, 'review')
  assert.equal(saved.completion, null)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('an explicit retry invalidates the old cancellation receipt and resumes only that task', async () => {
  const f = await fixture({ maxParallel: 1 })
  await f.plan([card('a'), card('b')]); await f.execute('delegation_run')
  await f.cancel()
  const old = f.snapshot().completion
  await f.execute('delegation_control', { taskId: 'a', action: 'retry', message: '用户明确恢复 a，取消 b 的决定保持' })
  assert.equal(f.calls.length, 2)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.snapshot().tasks[0].stop, undefined)
  assert.equal(f.snapshot().tasks[1].status, 'cancelled')
  assert.equal(f.snapshot().completion, null)
  const events = (await readFile(path.join(f.snapshot().archive.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.ok(events.some(event => event.type === 'plan.completion_invalidated' && event.completion.id === old.id))
  assert.ok(events.some(event => event.type === 'task.retry' && event.stop.reason))
})

test('structured worker reports preserve full evidence and isolate missing context without reopening that worker', async () => {
  const f = await fixture({ maxParallel: 1 })
  await f.plan([card('a'), card('b')]); await f.execute('delegation_run')
  const report = '已检查现有接口。\n' + '完整证据\n'.repeat(900) + '尾部证据保留'
  await assert.rejects(f.execute('delegation_report', { status: 'DONE', summary: '伪造报告', report }), /子.*身份|当前执行者/)
  await f.report(0, { status: 'NEEDS_CONTEXT', summary: '缺少接口约定', reason: '需要确认返回字段定义', report })
  f.pending[0].resolve({ stopReason: 'completed', output: [{ type: 'text', text: '短返回' }] }); await tick()
  const task = f.snapshot().tasks[0]
  assert.equal(task.status, 'blocked')
  assert.equal(task.execution.status, 'NEEDS_CONTEXT')
  assert.equal(task.report, report)
  assert.equal(await readFile(task.execution.reportPath, 'utf8'), report)
  assert.match(task.error, /需要确认返回字段定义/)
  await waitFor(() => f.calls.length === 2)
  assert.equal(f.snapshot().autoDispatch, true)
  assert.equal(f.snapshot().tasks[1].status, 'running')
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  await assert.rejects(f.report(0, { status: 'DONE', summary: '过期报告', report: '旧执行者不能覆盖' }), /当前|结束|身份/)
  await f.execute('delegation_status'); await tick()
  assert.equal(f.calls.length, 2)
})

test('complex tasks require one independent read-only reviewer with shared budget, model routing and cleanup', async () => {
  const f = await fixture({ maxParallel: 1, maxActivations: 2 })
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] }); await tick()
  assert.equal(f.calls.length, 2)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  assert.equal(f.snapshot().activationBudget.used, 2)
  const audit = f.snapshot().tasks[0].audit
  assert.equal(audit.status, 'running')
  assert.equal(audit.modelRoute.resolved.model, 'parent')
  assert.notEqual(audit.childId, f.snapshot().tasks[0].childId)
  assert.match(f.calls[1].request.prompt[0].text, /需求.*质量/)
  assert.match(f.calls[1].request.prompt[0].text, /独立|只读/)
  assert.match(f.engine.guardChild({ agent: { id: audit.childId }, name: 'pwsh' }), /只读/)
  assert.match(f.engine.guardChild({ agent: { id: audit.childId }, name: 'subagent' }), /委派/)
  assert.equal(f.engine.guardChild({ agent: { id: audit.childId }, name: 'read' }), undefined)
  const evidence = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const accept = () => f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '实际读取后符合', evidence: [evidence.callId] }] })
  await assert.rejects(accept(), /独立审查/)
  await f.report(1, { status: 'DONE', summary: '需求与质量均通过', report: '逐条核对任务要求及产物，未发现缺陷。', specVerdict: 'pass', qualityVerdict: 'pass', issues: [] })
  f.pending[1].resolve({ stopReason: 'completed', output: [] }); await tick()
  assert.equal(f.snapshot().tasks[0].audit.status, 'completed')
  assert.equal(f.pending[1].receipt.disposeCount, 1)
  await accept()
  assert.equal(f.snapshot().status, 'accepted')
  assert.equal(f.calls.length, 2)
})

async function independentlyReviewedRework() {
  const f = await fixture()
  await f.plan([card('a', { complexity: 'complex', criteria: ['结果正确', '格式正确'] })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.finishAudit(1, { specVerdict: 'fail', qualityVerdict: 'pass', issues: [
    { criterion: 0, severity: 'important', finding: '计算结果不正确', evidence: ['result.txt:1'] },
    { criterion: 1, severity: 'important', finding: '严格格式不正确', evidence: ['result.txt:2'] },
  ] })
  const old = await f.execute('delegation_verify', { taskId: 'a' })
  const ids = f.snapshot().tasks[0].issues.map(issue => issue.id)
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issueIds: ids })
  await f.complete(2, { stopReason: 'completed', output: [] })
  await f.finishAudit(3, { specVerdict: 'pass', qualityVerdict: 'pass', issues: [],
    resolutions: ids.map(id => ({ id, status: 'ADDRESSED', evidence: ['实际文件已核对：' + id] })) })
  const fresh = await f.execute('delegation_verify', { taskId: 'a' })
  const args = { taskId: 'a', verdict: 'accept', findings: ['C1', 'C2'].map(criterionId => ({
    criterionId, finding: '本次实际验证符合要求', evidence: [fresh.results[0].ref] })),
    resolutions: ids.map(id => ({ id, status: 'ADDRESSED', evidence: [fresh.results[0].ref] })) }
  return { f, args, old }
}

test('acceptance permits redundant resolutions already addressed by this independent review without replacing reviewer proof', async () => {
  const { f, args } = await independentlyReviewedRework()
  assert.match(f.definition('delegation_review').parameters.properties.resolutions.description, /独立审查通过后通常省略/)
  const issues = f.snapshot().tasks[0].issues
  assert.ok(issues.every(issue => issue.status === 'addressed' && issue.reviewedAttempt === 2))
  await f.execute('delegation_review', args)
  assert.equal(f.snapshot().completion.outcome, 'completed')
  assert.deepEqual(f.snapshot().tasks[0].issues, issues, 'redundant coordinator confirmation cannot overwrite independent review evidence')
  assert.equal(f.pending.length, 4, 'redundant confirmation does not start another implementation or review')
})

test('redundant independent-review resolutions preserve all acceptance guards', async t => {
  const cases = [
    { name: 'unknown issue', change(args) { args.resolutions[0].id = 'unknown-issue' }, pattern: /未知问题/ },
    { name: 'duplicate issue', change(args) { args.resolutions.push(args.resolutions[0]) }, pattern: /重复/ },
    { name: 'old evidence', change(args, old) { args.resolutions[0].evidence = [old.results[0].ref] }, pattern: /本次主控验证/ },
    { name: 'empty evidence', change(args) { args.resolutions[0].evidence = [] }, pattern: /证据/ },
    { name: 'not addressed', change(args) { args.resolutions[0].status = 'NOT_ADDRESSED' }, pattern: /ADDRESSED|解决/ },
    { name: 'missing criterion', change(args) { args.findings.pop() }, pattern: /逐条/ },
    { name: 'unfinished audit', state(task) { task.audit.status = 'running' }, pattern: /独立审查尚未通过/ },
    { name: 'failed audit', state(task) { task.audit.qualityVerdict = 'fail' }, pattern: /独立审查尚未通过/ },
    { name: 'old audit', state(task) { task.audit.forAttempt = 1 }, pattern: /独立审查尚未通过/ },
    { name: 'unresolved issue', state(task) { task.issues[0].status = 'open' }, pattern: /独立审查|未解决/ },
    { name: 'old issue review', state(task) { task.issues[0].reviewedAttempt = 1 }, pattern: /本次独立审查/ },
    { name: 'missing audit confirmation', state(task) { task.audit.resolutions = [] }, pattern: /本次独立审查/ },
  ]
  for (const item of cases) await t.test(item.name, async () => {
    const { f, args, old } = await independentlyReviewedRework()
    if (item.change) item.change(args, old)
    if (item.state) await f.reload(async file => {
      const stored = JSON.parse(await readFile(file, 'utf8')); item.state(stored.plans[0].tasks[0]); await writeFile(file, JSON.stringify(stored))
    })
    await assert.rejects(f.execute('delegation_review', args), item.pattern)
    assert.equal(f.snapshot().completion, null)
    assert.equal(f.snapshot().tasks[0].status, 'review')
    assert.equal(f.pending.length, 4)
  })
})

test('rework tracks concrete findings and scoped re-review closes them without extending the task', async () => {
  const f = await fixture({ maxParallel: 1, maxAttempts: 2, maxActivations: 4 })
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.finishAudit(1, { specVerdict: 'fail', qualityVerdict: 'pass', issues: [{ criterion: 0, severity: 'important', finding: '返回缺少必要字段', evidence: ['result.txt:2'] }] })
  const oldEvidence = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const issueId = f.snapshot().tasks[0].issues[0].id
  assert.ok(issueId)
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issueIds: [issueId] })
  assert.equal(f.calls.length, 3)
  assert.match(f.calls[2].request.prompt[0].text, new RegExp(issueId))
  await f.complete(2, { stopReason: 'completed', output: [] })
  assert.match(f.calls[3].request.prompt[0].text, /只复查/)
  await assert.rejects(f.report(3, { status: 'DONE', summary: '跳过旧问题', report: '不能跳过', specVerdict: 'pass', qualityVerdict: 'pass', issues: [] }), /逐条|原问题/)
  await assert.rejects(f.report(3, { status: 'DONE', summary: '扩大范围', report: '未指明由本次修复引入', specVerdict: 'fail', qualityVerdict: 'pass',
    resolutions: [{ id: issueId, status: 'ADDRESSED', evidence: ['result.txt:2 已补字段'] }],
    issues: [{ criterion: 0, severity: 'important', finding: '旧模块也可以重构', evidence: ['unrelated.js:8'] }] }), /范围|本次修复/)
  await f.finishAudit(3, { specVerdict: 'pass', qualityVerdict: 'pass', issues: [],
    resolutions: [{ id: issueId, status: 'ADDRESSED', evidence: ['result.txt:2 已补字段'] }] })
  assert.equal(f.snapshot().tasks[0].issues[0].status, 'addressed')
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '旧证据', evidence: [oldEvidence.callId] }] }), /验证|证据/)
  const evidence = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '已重新核对修复', evidence: [evidence.callId] }] })
  assert.equal(f.snapshot().status, 'accepted')
  assert.equal(f.calls.length, 4)
  const saved = await f.engine.readArchive(f.snapshot().archive.id)
  assert.match(saved.markdown, /独立审查/)
  assert.match(saved.markdown, /需求：通过；质量：通过/)
  assert.ok(saved.markdown.includes(issueId + ' · 已解决'))
  assert.ok(saved.markdown.includes('result.txt:2 已补字段'))
  const events = (await readFile(path.join(f.snapshot().archive.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.ok(events.some(event => event.type === 'task.reported' && event.role === 'reviewer' && event.forAttempt === 1 && event.specVerdict === 'fail'))
  await f.reload()
  assert.equal(f.snapshot().tasks[0].issues[0].status, 'addressed')
  assert.equal(f.snapshot().tasks[0].audit.status, 'completed')
  assert.equal(f.calls.length, 4)
})

test('minor suggestions cannot trigger rework and completion concerns need an explicit ruling', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.report(0, { status: 'DONE_WITH_CONCERNS', summary: '完成但存在疑点', report: '完整结果', concerns: ['实际服务尚未联调'] })
  f.pending[0].resolve({ stopReason: 'completed', output: [] }); await waitFor(() => f.snapshot().tasks[0].status === 'review')
  const evidence = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [{ criterion: 0, severity: 'minor', finding: '可优化命名', evidence: [evidence.callId] }] })
  assert.equal(f.calls.length, 1)
  assert.equal(f.snapshot().tasks[0].status, 'review')
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '已核对', evidence: [evidence.callId] }] }), /疑点/)
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', concernsResolution: '本任务只要求隔离验证；真实服务验证明确列为未验证。', findings: [{ criterion: 0, finding: '已核对', evidence: [evidence.callId] }] })
  assert.equal(f.snapshot().tasks[0].issues[0].status, 'deferred')
})

test('reviewer failure stays local and only an explicit bounded audit retry can reopen it', async () => {
  const f = await fixture({ maxParallel: 1, maxAttempts: 2, maxActivations: 3 })
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  f.pending[1].reject(new Error('服务暂时不可用'))
  await waitFor(() => f.snapshot().tasks[0].audit.status === 'failed')
  assert.equal(f.snapshot().autoDispatch, true)
  for (let i = 0; i < 3; i++) await f.execute('delegation_run')
  assert.equal(f.calls.length, 2)
  await assert.rejects(f.execute('delegation_audit', { taskId: 'a' }), /重试依据|原因/)
  await f.execute('delegation_audit', { taskId: 'a', message: '服务恢复，保留原交付物，只重试审查' })
  assert.equal(f.calls.length, 3)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  await f.finishAudit(2, { specVerdict: 'pass', qualityVerdict: 'pass', issues: [] })
  assert.equal(f.snapshot().activationBudget.used, 3)
  assert.equal(f.pending[1].receipt.disposeCount, 1)
  assert.equal(f.pending[2].receipt.disposeCount, 1)
  await f.execute('delegation_audit', { taskId: 'a' })
  assert.equal(f.calls.length, 3, 'completed audit requests are idempotent')
})

test('reviewers cannot escape the activation budget or first-request model guard', async () => {
  const limited = await fixture({ maxActivations: 1 })
  await limited.plan([card('a', { complexity: 'complex' })]); await limited.execute('delegation_run')
  await limited.complete(0, { stopReason: 'completed', output: [] })
  assert.equal(limited.calls.length, 1)
  assert.equal(limited.snapshot().tasks[0].audit.status, 'blocked')
  assert.match(limited.snapshot().tasks[0].audit.error, /预算/)
  let dispatches = 0
  const f = await fixture({ maxParallel: 1, onStart(spec) {
    if (spec.label.startsWith('独立审查')) f.emit('llm/stream', { sessionId: spec.childId, provider: 'local', model: 'cheap' }, () => { dispatches++ })
  } })
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot().tasks[0].audit.status === 'blocked')
  assert.equal(dispatches, 0)
  assert.equal(f.calls.length, 2)
  assert.equal(f.pending[1].receipt.disposeCount, 1)
  assert.equal(f.snapshot().tasks[0].audit.issue.code, 'MODEL_ROUTE_MISMATCH')
})

test('cancelling a live review releases it once and never restarts it', async () => {
  const f = await fixture()
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.cancel(); await tick()
  assert.equal(f.snapshot().status, 'cancelled')
  assert.equal(f.snapshot().tasks[0].audit.status, 'cancelled')
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  assert.equal(f.pending[1].receipt.disposeCount, 1)
  assert.equal(f.calls.length, 2)
})

test('rework clears the previous finish time when the next attempt starts', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const { finishedAt } = f.snapshot().tasks[0]
  assert.ok(Number.isFinite(finishedAt))
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await waitFor(() => Date.now() > finishedAt)
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [
    { criterion: 0, severity: 'important', finding: '交付物缺少字段', evidence: [proof.callId] },
  ] })
  const task = f.snapshot().tasks[0]
  assert.equal(task.status, 'running')
  assert.ok(task.startedAt > finishedAt)
  assert.equal(task.finishedAt, undefined)
})

test('routine rework closes findings only with fresh coordinator evidence', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const first = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [{ criterion: 0, severity: 'important', finding: '缺字段', evidence: [first.callId] }] })
  await f.complete(1, { stopReason: 'completed', output: [] })
  const second = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const id = f.snapshot().tasks[0].reworkIds[0]
  const args = { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '字段已补齐', evidence: [second.callId] }] }
  await assert.rejects(f.execute('delegation_review', { ...args, resolutions: [{ id, status: 'ADDRESSED', evidence: [first.callId] }] }), /本次|证据/)
  await f.execute('delegation_review', { ...args, resolutions: [{ id, status: 'ADDRESSED', evidence: [second.callId] }] })
  assert.equal(f.snapshot().tasks[0].issues[0].status, 'addressed')
  assert.equal(f.calls.length, 2)
})

test('review reminders do not stop reviewers and reload still releases them exactly once', async t => {
  const f = await fixture({ taskTimeoutMinutes: 1 })
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.reload()
  assert.equal(f.snapshot().tasks[0].audit.status, 'blocked')
  assert.equal(f.pending[1].receipt.disposeCount, 1)
  assert.equal(f.calls.length, 2)
  await assert.rejects(f.execute('delegation_audit', { taskId: 'a', message: '不能绕过清理' }), /stop/)
  const timed = await fixture({ taskTimeoutMinutes: 1 })
  await timed.plan([card('b', { complexity: 'complex' })]); await timed.execute('delegation_run')
  await timed.complete(0, { stopReason: 'completed', output: [] })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The active timer was created before mocking; explicitly retry an audit after a simulated transport error.
  timed.pending[1].reject(new Error('transport failed'))
  for (let i = 0; i < 100 && timed.snapshot().tasks[0].audit.status !== 'failed'; i++) await new Promise(resolve => setImmediate(resolve))
  await timed.execute('delegation_audit', { taskId: 'b', message: '链路已恢复' })
  t.mock.timers.tick(60_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(timed.snapshot().tasks[0].audit.status, 'running')
  assert.equal(timed.pending[2].receipt.disposeCount, undefined)
  assert.equal(timed.calls.length, 3)
})

test('concurrent audit requests cannot admit duplicate reviewers while model validation is pending', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const gate = Promise.withResolvers(), resolveModel = f.ctx.llm.resolveCallConfig
  let validations = 0
  f.ctx.llm.resolveCallConfig = async route => {
    if (++validations === 2) await gate.promise
    return resolveModel(route)
  }
  const first = f.execute('delegation_audit', { taskId: 'a' })
  const second = f.execute('delegation_audit', { taskId: 'a' })
  await waitFor(() => f.calls.length === 2)
  gate.resolve()
  await Promise.all([first, second])
  assert.equal(f.calls.length, 2)
  assert.equal(f.snapshot().activationBudget.used, 2)
  await f.cancel()
  assert.equal(f.pending[1].receipt.disposeCount, 1)
})

test('new tasks cannot omit structured reports while legacy complex tasks retain their original acceptance contract', async () => {
  const current = await fixture()
  await current.plan([card('a')]); await current.execute('delegation_run')
  current.pending[0].resolve({ stopReason: 'completed', output: [{ type: 'text', text: '只说完成' }] })
  await waitFor(() => current.snapshot().tasks[0].status === 'blocked')
  assert.match(current.snapshot().tasks[0].error, /没有提交结构化报告/)
  assert.equal(current.calls.length, 1)
  const legacy = await fixture()
  await legacy.plan([card('old', { complexity: 'complex' })])
  await legacy.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    for (const key of ['protocolVersion', 'execution', 'issues', 'reworkIds']) delete stored.plans[0].tasks[0][key]
    await writeFile(file, JSON.stringify(stored))
  })
  await legacy.execute('delegation_run')
  legacy.pending[0].resolve({ stopReason: 'completed', output: [{ type: 'text', text: '历史报告' }] })
  await waitFor(() => legacy.snapshot().tasks[0].status === 'review')
  assert.equal(legacy.snapshot().tasks[0].audit, undefined)
  const evidence = await legacy.execute('delegation_verify', { taskId: 'old', checkIndex: 0 })
  await legacy.execute('delegation_review', { taskId: 'old', verdict: 'accept', findings: [{ criterion: 0, finding: '按原合同实际核对', evidence: [evidence.callId] }] })
  assert.equal(legacy.snapshot().status, 'accepted')
  assert.equal(legacy.calls.length, 1)
})

test('read-only inspection treats a quoted directory as data and stays in the session workspace', async () => {
  const f = await fixture()
  const workspace = path.join(f.directory, 'workspace')
  const quoted = path.join(workspace, "用户‘的’目录'")
  const outside = path.join(f.directory, 'outside')
  await mkdir(quoted, { recursive: true })
  await mkdir(outside)
  await symlink(outside, path.join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  f.parent.session.header.cwd = workspace
  const calls = []
  f.ctx.tools.execute = async exec => {
    calls.push(exec)
    return { isError: false, value: { exitCode: 0 }, content: [] }
  }
  const result = await f.execute('delegation_inspect', { operation: 'list', directory: quoted })
  assert.equal(result.passed, true)
  assert.equal(result.directory, quoted)
  assert.doesNotMatch(calls[0].arguments.command, /[‘’]/u)
  for (const directory of [outside, 'linked']) {
    await assert.rejects(f.execute('delegation_inspect', { operation: 'list', directory }), /会话.*范围|工作区/)
  }
  assert.equal(calls.length, 1)
})

test('preparation tools use exact native permits and keep notes in the current request directory', async () => {
  const source = { messageId: 'request-1', text: '检查业务代码' }
  const f = await fixture({ source })
  f.parent.session.header.cwd = f.directory
  const calls = []
  f.ctx.tools.execute = async exec => {
    calls.push(exec)
    assert.equal(f.engine.allowsVerification(exec), true)
    assert.equal(f.engine.allowsVerification({ ...exec, arguments: { ...exec.arguments, command: 'Remove-Item business.txt' } }), false)
    assert.equal(f.engine.allowsVerification({ ...exec, agent: { id: 'other' } }), false)
    return { isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: 'baseline' }] }
  }
  await f.execute('delegation_inspect', { operation: 'list', directory: f.directory })
  const notes = []
  for (const kind of ['task_plan', 'findings', 'progress']) {
    const note = await f.execute('delegation_note', { kind, content: kind + ' 内容' })
    assert.equal(await readFile(note.path, 'utf8'), kind + ' 内容')
    assert.ok(note.path.startsWith(f.directory + path.sep))
    notes.push(note.path)
  }
  await f.execute('delegation_inspect', { operation: 'git_status', directory: f.directory })
  assert.equal(calls.length, 2)
  assert.match(calls[1].arguments.command, /--no-optional-locks.*core\.fsmonitor=false.*status/)
  assert.equal(f.engine.allowsVerification(calls[0]), false, 'permit expires when the nested execution completes')
  source.messageId = 'request-2'
  const next = await f.execute('delegation_note', { kind: 'task_plan', content: '新需求' })
  assert.notEqual(next.path, notes[0])
  assert.equal(await readFile(notes[0], 'utf8'), 'task_plan 内容')
  await assert.rejects(f.execute('delegation_note', { kind: '../business', content: 'bad' }), /记录|文件|kind/)
  await assert.rejects(f.execute('delegation_note', { kind: 'task_plan', content: 'bad', path: 'business.txt' }), /参数|路径/)
  await assert.rejects(f.execute('delegation_inspect', { operation: 'list', command: 'Remove-Item business.txt' }), /参数|命令/)
  const linked = path.dirname(next.path)
  const outside = path.join(f.directory, 'outside-notes')
  await mkdir(outside)
  assert.ok(linked.startsWith(f.directory + path.sep))
  await rm(linked, { recursive: true })
  await symlink(outside, linked, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(f.execute('delegation_note', { kind: 'progress', content: 'bad' }), /链接|目录/)
  assert.deepEqual(await import('node:fs/promises').then(fs => fs.readdir(outside)), [])
})

test('a reserved child route blocks its first mismatched request before any provider dispatch', async () => {
  let dispatches = 0
  const f = await fixture({ maxParallel: 1, onStart(spec, ctx) {
    assert.ok(spec.childId, 'the expected route must be registered before startActivation')
    f.emit('llm/stream', { sessionId: spec.childId, provider: 'local', model: 'parent' }, () => { dispatches++ })
  } })
  await f.plan([card('a'), card('b')]); await f.execute('delegation_run'); await tick()
  assert.equal(dispatches, 0)
  assert.equal(f.calls.length, 1)
  const task = f.snapshot().tasks[0]
  assert.equal(task.issue.code, 'MODEL_ROUTE_MISMATCH')
  assert.equal(f.snapshot().autoDispatch, false)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  await f.execute('delegation_status'); await tick()
  assert.equal(f.calls.length, 1)
})

test('resolved model snapshots stay fixed and actual requests are distinct from child options', async () => {
  const f = await fixture({ defaultReasoning: 'high' })
  await f.plan([card('a', { complexityReason: '普通文件检查' }), card('b', { complexity: 'complex', complexityReason: '涉及设计判断' })])
  await f.execute('delegation_run')
  assert.deepEqual(f.calls.map(call => call.request.agentOptions.model), ['cheap', 'cheap'])
  assert.deepEqual(f.calls.map(call => call.request.agentOptions.reasoningEffort), ['high', 'high'])
  assert.equal(f.snapshot().tasks[0].modelRoute.actual, null)
  f.parent.options.model = 'new-parent'; f.config.models.worker.model = 'new-worker'
  let dispatches = 0
  for (const [i, model] of ['cheap', 'cheap'].entries()) {
    f.emit('llm/stream', { sessionId: f.pending[i].receipt.childId, provider: 'local', model, reasoningEffort: 'high' }, () => { dispatches++ })
  }
  f.emit('llm/stream', { sessionId: 'unrelated', provider: 'other', model: 'unrelated' }, () => { dispatches++ })
  assert.equal(dispatches, 3)
  const route = f.snapshot().tasks[0].modelRoute
  assert.equal(route.requested.model, 'cheap'); assert.equal(route.actual.model, 'cheap')
  assert.equal(route.source, 'configured'); assert.equal(f.snapshot().tasks[0].complexityReason, '普通文件检查')
  await f.cancel()
  const archive = await f.engine.readArchive(f.snapshot().archive.id)
  assert.match(archive.markdown, /普通文件检查/)
  assert.match(archive.markdown, /配置模型.*cheap/)
  assert.match(archive.markdown, /实际请求模型.*cheap/)
})
test('a coordinator reason alone cannot cancel healthy siblings after one service refusal', async () => {
  const f = await fixture({ maxParallel: 2 })
  await f.plan([card('refused'), card('working')]); await f.execute('delegation_run')
  f.emit('session/event', f.children[0], { type: 'turn/end', data: { reason: { kind: 'error', error: {
    message: 'WorkBuddy: Illegal API invocation from an unapproved channel',
  } } } })
  f.pending[0].resolve({ stopReason: 'error', output: [] })
  await waitFor(() => f.snapshot().tasks[0].status === 'blocked')
  await assert.rejects(f.execute('delegation_cancel', { reason: '其他任务同模型必然也失败，取消整个计划' }), /确认弹窗/)
  assert.equal(f.snapshot().cancelled, false)
  assert.equal(f.snapshot().tasks[1].status, 'running')
  assert.equal(f.pending[1].receipt.disposeCount, undefined)
  await assert.rejects(f.execute('delegation_cancel', { reason: '用户取消', messageId: 'invented' }), /确认弹窗/)
  assert.equal(f.calls.length, 2)
})

test('host interruption resumes the original plan without repeating accepted work', async () => {
  const f = await fixture({ maxParallel: 2 })
  await f.plan([card('accepted'), card('interrupted'), card('queued'), card('refused')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'accepted' })
  await f.execute('delegation_review', { taskId: 'accepted', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '原产物已验证', evidence: [proof.results[0].ref] }] })
  const archiveId = f.snapshot().archive.id
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.equal(f.snapshot().cancelled, false)
  assert.equal(f.snapshot().status, 'blocked')
  assert.ok(f.snapshot().interruption)
  assert.equal(f.snapshot().tasks[0].status, 'accepted')
  assert.equal(f.pending[1].receipt.disposeCount, 1)
  const calls = f.calls.length
  await f.reload()
  assert.equal(f.calls.length, calls, 'reload must not restart interrupted tasks')
  await f.execute('delegation_run')
  assert.equal(f.snapshot().archive.id, archiveId)
  assert.equal(f.snapshot().tasks[0].status, 'accepted')
  assert.equal(f.snapshot().tasks[0].checks[0].result.ref, proof.results[0].ref)
  assert.equal(f.snapshot().tasks[1].status, 'running')
  assert.equal(f.snapshot().tasks[1].attempts, 2)
  assert.equal(f.pending[1].receipt.disposeCount, 1)
  const archived = await f.engine.readArchive(archiveId)
  assert.match(archived.markdown, /执行中断与恢复/)
})

test('continuing a host interruption preserves the separate service failure and only resumes interrupted work', async () => {
  const f = await fixture()
  await f.plan([card('refused'), card('interrupted')]); await f.execute('delegation_run')
  f.emit('session/event', f.children[0], { type: 'turn/end', data: { reason: { kind: 'error', error: {
    code: 'AUTH', message: 'WorkBuddy: Illegal API invocation from an unapproved channel',
  } } } })
  f.pending[0].resolve({ stopReason: 'error', output: [] })
  await waitFor(() => f.snapshot().tasks[0].status === 'blocked')
  const failure = f.snapshot().tasks[0].issue
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 3)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  assert.deepEqual(f.snapshot().tasks[0].issue, failure)
  assert.equal(f.snapshot().tasks[1].attempts, 2)
  assert.equal(f.snapshot().tasks[1].status, 'running')
})

test('a committed report interrupted before native settlement resumes at acceptance without re-execution', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.report(0, { status: 'DONE', summary: '报告已确认', report: '实际交付物已生成，等待验收。' })
  const report = f.snapshot().tasks[0].execution.reportPath
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 1)
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().tasks[0].execution.reportPath, report)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('failed child cleanup cannot be bypassed by retry and successful explicit draining permits recovery', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  let disposals = 0
  f.pending[0].receipt.dispose = async () => { disposals++; throw new Error('dispose failed') }
  f.ctx.subagents.drainChildren = async () => { throw new Error('drain failed') }
  f.pending[0].reject(new Error('child request failed'))
  await waitFor(() => f.snapshot().tasks[0].status === 'failed')
  await tick()
  assert.equal(f.snapshot().tasks[0].release.status, 'failed')
  const checkOldChild = () => {
    const child = f.children[0]
    assert.match(f.engine.guardChild({ agent: child, name: 'edit', arguments: { file_path: 'result.txt' } }), /清理|停止/)
    assert.throws(() => f.emit('llm/stream', { sessionId: child.id, provider: 'local', model: 'other' },
      () => assert.fail('model request from an unreleased child')), /清理|停止/)
  }
  checkOldChild()
  await assert.rejects(f.execute('delegation_control', { taskId: 'a', action: 'retry', message: '服务已恢复。' }), /清理|stop/)
  assert.equal(f.pending.length, 1)
  await f.reload()
  checkOldChild()
  f.ctx.subagents.drainChildren = async () => {}
  await f.execute('delegation_control', { taskId: 'a', action: 'stop', reason: '清理旧执行后恢复原任务。' })
  assert.equal(f.snapshot().tasks[0].release.status, 'drained')
  await f.execute('delegation_control', { taskId: 'a', action: 'retry', message: '服务和旧执行清理已恢复。' })
  assert.equal(f.pending.length, 2)
  assert.equal(disposals, 1, 'failed disposal is not repeated; explicit draining confirms release')
})

test('whole-plan cancellation reaches every worker and reviewer despite cleanup failures and retries after reload', async () => {
  const f = await fixture({ maxParallel: 3 })
  await f.plan([card('a'), card('b', { complexity: 'complex' }), card('c')]); await f.execute('delegation_run')
  await f.complete(1, { stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot().tasks[1].audit?.status === 'running')
  const failedIds = new Set([f.pending[0].receipt.childId, f.pending[3].receipt.childId])
  let disposals = 0
  for (const index of [0, 3]) f.pending[index].receipt.dispose = async () => { disposals++; throw new Error('dispose failed') }
  f.ctx.subagents.drainChildren = async (_parent, ids) => { if (ids.some(id => failedIds.has(id))) throw new Error('drain failed') }
  const result = await f.cancel({ reason: '用户停止所有执行' }).catch(error => ({ error }))
  assert.ok([0, 2, 3].every(index => f.calls[index].signal.aborted), 'all active native activations receive abort even when the first cleanup fails')
  assert.equal(result.error, undefined)
  assert.equal(f.snapshot().tasks[2].release.status, 'released')
  assert.equal(f.snapshot().tasks[1].audit.release.status, 'failed')
  assert.equal(f.snapshot().cancellation.cleanup.status, 'failed')
  assert.deepEqual(f.snapshot().cancellation.cleanup.remaining.map(item => item.role).sort(), ['reviewer', 'worker'])
  assert.notEqual(result.nextAction.type, 'finished')
  assert.match(f.render('delegation_cancel', {}, result), /清理未完成/)
  await assert.rejects(f.plan([card('replacement')]), /清理/)
  const original = f.snapshot().cancellation
  await f.reload()
  assert.equal(f.snapshot().cancellation.cleanup.status, 'failed')
  f.ctx.subagents.drainChildren = async () => {}
  const retried = await f.execute('delegation_cancel')
  assert.equal(retried.completion.cleanup.status, 'completed')
  assert.equal(f.snapshot().cancellation.at, original.at)
  assert.equal(f.snapshot().cancellation.confirmationId, original.confirmationId)
  assert.equal(f.snapshot().tasks[0].release.status, 'drained')
  assert.equal(f.snapshot().tasks[1].audit.release.status, 'drained')
  assert.equal(f.pending[2].receipt.disposeCount, 1)
  assert.equal(disposals, 2, 'failed dispose is not repeated while confirming cleanup')
  assert.equal(f.pending.length, 4, 'cleanup retries never start replacements')
})

test('a cancellation save failure does not prevent aborting siblings and remains retryable', async () => {
  const f = await fixture(); await f.plan([card('a'), card('b')]); await f.execute('delegation_run')
  const saved = await readFile(f.file, 'utf8')
  await unlink(f.file); await mkdir(f.file)
  await assert.rejects(f.cancel({ reason: '用户取消，存储暂时不可写' }))
  assert.ok(f.calls.every(call => call.signal.aborted), 'storage failure cannot skip the second abort')
  await rm(f.file, { recursive: true }); await writeFile(f.file, saved)
  await f.execute('delegation_cancel')
  await f.reload()
  assert.equal(f.snapshot().cancellation.cleanup.status, 'completed')
  assert.ok(f.snapshot().tasks.every(task => task.status === 'cancelled'))
  assert.ok(f.pending.every(item => item.receipt.disposeCount === 1))
})

test('a committed cancellation intent survives loss of its final cleanup save and drains after reload', async () => {
  const f = await fixture(); await f.plan([card('a'), card('b')]); await f.execute('delegation_run')
  let intent
  const dispose = f.pending[0].receipt.dispose
  f.pending[0].receipt.dispose = async () => {
    intent = await readFile(f.file, 'utf8')
    assert.equal(JSON.parse(intent).plans[0].cancellation.cleanup.status, 'pending')
    await unlink(f.file); await mkdir(f.file)
    await dispose()
  }
  await assert.rejects(f.cancel({ reason: '用户取消，最终清理结果保存失败' }))
  assert.ok(f.calls.every(call => call.signal.aborted))
  await rm(f.file, { recursive: true }); await writeFile(f.file, intent)
  await f.reload(async file => writeFile(file, intent))
  assert.equal(f.snapshot().cancellation.cleanup.status, 'pending')
  assert.notEqual((await f.execute('delegation_status')).nextAction.type, 'finished')
  const drained = []
  f.ctx.subagents.drainChildren = async (_parent, ids) => drained.push(...ids)
  await f.execute('delegation_cancel')
  assert.equal(drained.length, 2)
  assert.equal(f.snapshot().cancellation.cleanup.status, 'completed')
  assert.equal(f.pending.length, 2)
})

test('concurrent cancellation calls share cleanup and retain one cancellation source and receipt', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const entered = Promise.withResolvers(), gate = Promise.withResolvers(), dispose = f.pending[0].receipt.dispose
  f.pending[0].receipt.dispose = async () => { entered.resolve(); await gate.promise; await dispose() }
  const first = f.cancel({ reason: '用户取消一次即可' })
  await entered.promise
  const second = f.execute('delegation_cancel')
  gate.resolve()
  const results = await Promise.all([first, second])
  assert.equal(results[0].completion.id, results[1].completion.id)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  assert.equal(f.snapshot().cancellation.cleanup.status, 'completed')
})

test('only the native confirmation for this plan authorizes cancellation', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'progress', source: { kind: 'user' }, content: '现在进度如何？' } })
  const confirmations = []
  let answer = request => ({ answers: [{ id: request.questions[0].id, selected: ['继续当前计划'] }] })
  f.ctx.userQuestions = { async ask(request) { confirmations.push(request); return answer(request) } }
  const refused = await f.execute('delegation_cancel', { reason: '核对是否取消', messageId: 'progress' })
  assert.equal(refused.confirmed, false)
  assert.equal(f.snapshot().cancelled, false)
  assert.equal(confirmations.length, 1)
  answer = () => { throw Object.assign(new Error('User dismissed the question'), { code: 'ASK_CANCELLED' }) }
  const dismissed = await f.execute('delegation_cancel', { reason: '关闭弹窗' })
  assert.equal(dismissed.confirmed, false)
  assert.equal(f.snapshot().cancelled, false)
  answer = () => ({ answers: [{ id: confirmations[0].questions[0].id, selected: ['取消当前计划'] }] })
  await f.execute('delegation_cancel', { reason: '过期确认' })
  assert.equal(f.snapshot().cancelled, false)
  answer = request => ({ answers: [{ id: request.questions[0].id, selected: ['取消当前计划'] }] })
  const done = await f.execute('delegation_cancel', { reason: '明确停止旧计划' })
  assert.equal(done.status, 'cancelled')
  assert.equal(confirmations.length, 4)
  assert.equal(confirmations[3].agent, f.parent)
  assert.match(confirmations[3].questions[0].id, /^dsh-delegation-first:cancel:/)
  assert.equal(f.snapshot().cancellation.source, 'user-confirmation')
  assert.equal(f.snapshot().cancellation.confirmationId, confirmations[3].questions[0].id)
})

test('a previous confirmation cannot authorize a new cancellation after explicit task retry', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run'); await f.cancel()
  await f.execute('delegation_control', { taskId: 'a', action: 'retry', message: '用户明确要求重试原任务' })
  await assert.rejects(f.execute('delegation_cancel', { reason: '不能复用之前的确认' }), /确认弹窗/)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.calls[1].signal.aborted, false)
})

test('cancelling remaining tasks preserves accepted artifacts, review and evidence exactly', async () => {
  const f = await fixture(); await f.plan([card('accepted'), card('running')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'accepted' })
  await f.execute('delegation_review', { taskId: 'accepted', verdict: 'accept', findings: [{
    criterionId: 'C1', finding: '产物已实际核对', evidence: [proof.results[0].ref] }] })
  const accepted = f.snapshot().tasks[0]
  const cancelled = await f.cancel({ reason: '用户仅保留已验收成果，取消剩余任务' })
  assert.equal(cancelled.completion.outcome, 'partial')
  assert.deepEqual(f.snapshot().tasks[0], accepted)
  await f.reload()
  assert.deepEqual(f.snapshot().tasks[0], accepted)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  assert.equal(f.pending[1].receipt.disposeCount, 1)
})

test('failed interruption cleanup cannot start a replacement until the old child is drained', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  f.pending[0].receipt.dispose = async () => { throw new Error('旧执行释放失败') }
  f.ctx.subagents.drainChildren = async () => { throw new Error('旧执行清理失败') }
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await assert.rejects(f.execute('delegation_run'), /清理失败|释放失败/)
  assert.equal(f.calls.length, 1)
  f.ctx.subagents.drainChildren = async () => {}
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 2)
})

test('verified user cancellation retains its reason through host shutdown and never auto-resumes', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.cancel({ reason: '用户取消原任务' })
  const receipt = f.snapshot().completion.id, cancellation = f.snapshot().cancellation
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await f.reload()
  assert.equal(f.snapshot().completion.id, receipt)
  assert.deepEqual(f.snapshot().cancellation, cancellation)
  await assert.rejects(f.execute('delegation_run'), /计划已明确取消/)
  assert.equal(f.calls.length, 1)
  const archived = await f.engine.readArchive(f.snapshot().archive.id)
  assert.ok(archived.markdown.includes(cancellation.confirmationId))
})

test('legacy host-cancelled work stays stopped on reload and a real continue resumes the same task', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run'); await f.cancel()
  const archiveId = f.snapshot().archive.id
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8')), plan = stored.plans[0]
    plan.cancelledBy = 'host'; delete plan.cancellation
    plan.tasks[0].stop = { source: 'host', previousStatus: 'running', reason: '宿主中断当前执行，尚未完成验收' }
    await writeFile(file, JSON.stringify(stored))
  })
  assert.equal(f.snapshot().cancelled, true)
  assert.equal(f.calls.length, 1)
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'continue-legacy', source: { kind: 'user' }, content: '继续原任务' } })
  await f.execute('delegation_decide', { relation: 'continue', messageId: 'continue-legacy' })
  assert.equal(f.snapshot().archive.id, archiveId)
  assert.equal(f.snapshot().cancelled, false)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.calls.length, 2)
})

test('a real continue message restores returned work for acceptance without a new worker', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const report = f.snapshot().tasks[0].execution.reportPath
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'continue-original', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } })
  await f.execute('delegation_decide', { relation: 'continue', messageId: 'continue-original' })
  assert.equal(f.snapshot().cancelled, false)
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().tasks[0].execution.reportPath, report)
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.snapshot().nextAction.type, 'verify')
  assert.equal(f.calls.length, 1)
})

test('managed model discovery and dispatch share configured routes without a native session allowlist', async () => {
  const f = await fixture()
  const models = await f.execute('delegation_models')
  assert.equal(models.passed, true)
  assert.equal(models.requested.model, 'cheap')
  assert.equal(models.authorization.source, 'agentrix-config')
  assert.equal(models.actual, null)
  await f.plan([card('a')]); await f.execute('delegation_run')
  assert.equal(f.calls[0].request.agentOptions.model, models.resolved.model)
  assert.equal(f.snapshot().tasks[0].modelRoute.authorization.source, models.authorization.source)
  assert.match(f.engine.guardChild({ agent: f.children[0], name: 'list_subagent_models' }), /启动模型/)
  f.config.models.worker.model = 'changed-worker'
  assert.equal((await f.execute('delegation_models')).requested.model, 'changed-worker')
  assert.equal((await f.execute('delegation_models', { taskId: 'a' })).requested.model, 'cheap')
})

test('an explicit native allowlist blocks both discovery and dispatch before spending an activation', async () => {
  const f = await fixture({ allowedModels: [{ provider: 'local', model: 'parent' }] })
  const models = await f.execute('delegation_models')
  assert.equal(models.passed, false)
  assert.equal(models.issue.code, 'MODEL_ROUTE_UNAUTHORIZED')
  assert.equal(models.authorization.source, 'session-policy')
  await f.plan([card('a')])
  await assert.rejects(f.execute('delegation_run'), /当前会话.*授权/)
  assert.equal(f.calls.length, 0)
  assert.equal(f.snapshot().activationBudget.used, 0)
  assert.equal(f.snapshot().tasks[0].issue.code, models.issue.code)
})

test('model discovery uses the latest persisted and live session authorization', async () => {
  const route = [{ provider: 'local', model: 'cheap' }]
  const f = await fixture({ allowedModels: route })
  const changePolicy = (allowedModels, emit = true) => {
    const data = { allowedModels }
    const { seq } = f.parent.session.append('subagent/model-selection-policy', data)
    if (emit) f.emit('session/event', { id: f.parent.id }, { type: 'subagent/model-selection-policy', seq, data })
  }
  changePolicy([{ provider: 'local', model: 'parent' }], false)
  assert.equal((await f.execute('delegation_models')).issue?.code, 'MODEL_ROUTE_UNAUTHORIZED')
  changePolicy(route)
  assert.equal((await f.execute('delegation_models')).passed, true)
  changePolicy([])
  assert.equal((await f.execute('delegation_models')).issue?.code, 'MODEL_ROUTE_UNAUTHORIZED')
})

test('managed discovery preserves model resolution errors and does not claim an actual request', async () => {
  const f = await fixture({ models: { worker: { provider: 'retired', model: 'old' } } })
  const models = await f.execute('delegation_models')
  assert.equal(models.passed, false)
  assert.equal(models.issue.code, 'MODEL_CONFIG_INVALID')
  assert.equal(models.actual, null)
  assert.equal(f.calls.length, 0)
})

test('reviewer authorization is checked before a complex worker is created', async () => {
  const f = await fixture({ allowedModels: [{ provider: 'local', model: 'cheap' }] })
  assert.equal((await f.execute('delegation_models')).passed, true)
  const reviewer = await f.execute('delegation_models', { role: 'reviewer' })
  assert.equal(reviewer.passed, false)
  assert.equal(reviewer.requested.model, 'parent')
  await f.plan([card('a', { complexity: 'complex' })])
  await assert.rejects(f.execute('delegation_run'), /当前会话.*授权/)
  assert.equal(f.calls.length, 0)
  assert.equal(f.snapshot().activationBudget.used, 0)
  assert.equal(f.snapshot().tasks[0].modelRoute.authorization.status, 'allowed', 'reviewer denial must not mislabel worker authorization')
})

test('historical running-model records do not invent a past authorization result', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    delete stored.plans[0].tasks[0].modelRoute.authorization
    await writeFile(file, JSON.stringify(stored))
  })
  const result = await f.execute('delegation_models', { taskId: 'a' })
  assert.equal(result.passed, null)
  assert.equal(result.authorization.status, 'unknown')
  assert.equal(f.calls.length, 1)
})

test('multiple continue messages are acknowledged before resuming the original interrupted plan once', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  const archiveId = f.snapshot().archive.id
  for (const id of ['continue-first', 'continue-last']) f.emit('session/event', f.parent, { type: 'user/message', data: { id, source: { kind: 'user' }, content: '继续原任务' } })
  const first = await f.execute('delegation_decide', { relation: 'continue', messageId: 'continue-first' })
  assert.equal(first.pendingMessages.length, 1)
  assert.equal(f.calls.length, 1)
  await f.execute('delegation_decide', { relation: 'continue', messageId: 'continue-last' })
  assert.equal(f.calls.length, 2)
  assert.equal(f.snapshot().archive.id, archiveId)
  assert.equal(f.snapshot().tasks[0].status, 'running')
})

test('a stale direct decision can be repaired within continue without changing the request or adding requirements', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  const archiveId = f.snapshot().archive.id
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    stored.decisions[0].decision.mode = 'direct'
    stored.plans[0].decision.mode = 'direct'
    await writeFile(file, JSON.stringify(stored))
  })
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'continue-direct', source: { kind: 'user' }, content: '继续' } })
  await f.execute('delegation_decide', { relation: 'continue', messageId: 'continue-direct' })
  assert.equal(f.calls.length, 1, 'the acknowledged message must not cause a failed startup or invent a decision')
  await f.execute('delegation_decide', { relation: 'continue', messageId: 'continue-direct', mode: 'delegate', reason: '继续监督已存在的托管任务，沿用原任务卡与验收要求。' })
  assert.equal(f.calls.length, 2)
  assert.equal(f.snapshot().archive.id, archiveId)
  assert.equal(f.snapshot().inputs, undefined)
  assert.equal(f.snapshot().messageResolution.relation, 'continue')
  assert.equal(f.engine.decisionFor(f.parent.id).mode, 'delegate')
})

test('a continue plan call reuses existing task cards instead of replacing the interrupted archive', async () => {
  const f = await fixture()
  await f.plan([card('original')]); await f.execute('delegation_run')
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  const archiveId = f.snapshot().archive.id
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'continue-plan', source: { kind: 'user' }, content: '继续' } })
  const result = await f.execute('delegation_plan', { relation: 'continue', messageId: 'continue-plan', decisionReason: '继续原计划，由执行者完成、主控验收。', start: true, goal: '继续原需求', tasks: [card('replacement')] })
  assert.equal(result.plan.archive.id, archiveId)
  assert.deepEqual(result.plan.tasks.map(task => task.id), ['original'])
  assert.equal(f.calls.length, 2)
})

async function fixture(options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-orchestrator-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const calls = [], pending = [], tools = new Map(), events = new Map(), children = new Map(), conclusions = [], scopedTools = new Map()
  const parent = { id: 'parent', options: { provider: 'local', model: 'parent' }, session: { header: {}, requestHeader: () => undefined,
    appended: [], append(type, data, intent) { this.appended.push({ type, data, intent }); return { seq: this.appended.length } },
    snapshotEvents: () => [...(options.allowedModels === undefined ? [] : [{ type: 'subagent/model-selection-policy', data: { allowedModels: options.allowedModels } }]),
      ...parent.session.appended.map((event, index) => ({ type: event.type, data: event.data, seq: index + 1 }))] },
    status: 'running', injected: [], inject(message) { this.injected.push(message) }, steer(message) { this.injected.push(message) } }
  let engine, count = 0, exitCode = 0
  const attachScope = agent => {
    if (!options.scopedTools) return
    const definitions = new Map(); scopedTools.set(agent.id, definitions)
    agent.ctx = { tools: {
      register(definition) { definitions.set(definition.name, definition); return () => { if (definitions.get(definition.name) === definition) definitions.delete(definition.name) } },
      restrict() { return () => {} },
    } }
    options.onScope?.(agent)
  }
  attachScope(parent)
  const config = { enabled: true, ...DEFAULT_OPTIONS, models: { worker: { provider: 'local', model: 'cheap' }, reviewer: { provider: 'local', model: 'deep' } }, ...options }
  const ctx = {
    get(name) { return { subagents: ctx.subagents, llm: ctx.llm, jobs: ctx.jobs, userQuestions: ctx.userQuestions,
      agents: { get: id => id === parent.id ? parent : children.get(id), list: () => [parent, ...children.values()] } }[name] },
    on(name, fn) { events.set(name, fn); return () => events.delete(name) },
    llm: { async resolveCallConfig(route) {
      if (route.provider === 'retired') throw Object.assign(new Error('no adapter registered for provider "retired"'), { code: 'NO_ADAPTER' })
      if (route.model === 'missing') throw new Error('model unavailable')
      return { config: { ...route, ...(options.defaultReasoning ? { reasoningEffort: options.defaultReasoning } : {}) }, modelInfo: { id: route.model } }
    } },
    subagents: {
      resolveMaxDepth: () => 1,
      async startActivation(spec) {
        calls.push(spec)
        if (options.startError) throw new Error('capacity full')
        const deferred = Promise.withResolvers()
        children.set(spec.childId, { id: spec.childId, session: { header: { origin: 'subagent', parentSession: spec.request.parent.id } },
          injected: [], inject(message) { this.injected.push(message) } })
        attachScope(children.get(spec.childId))
        await events.get('agent/created')?.({ agent: children.get(spec.childId) })
        const receipt = { childId: spec.childId ?? `child-${calls.length}`, result: deferred.promise, async dispose() { receipt.disposed = true; receipt.disposeCount = (receipt.disposeCount ?? 0) + 1; deferred.resolve({ stopReason: 'aborted', output: [] }) } }
        pending.push({ ...deferred, receipt })
        try { options.onStart?.(spec, ctx) } catch (error) { deferred.reject(error) }
        return receipt
      },
      async sendMessage(...args) { calls.push(args); return 'message' },
      async drainChildren() {},
    },
    tools: {
      get: () => ({}),
      view: () => ({ restrictableNames: [...tools.keys()] }),
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
      async execute(exec) {
        assert.equal(engine.allowsVerification(exec), true)
        const result = { isError: false, value: exec.name === 'pwsh' ? { exitCode } : 'file content', content: [{ type: 'text', text: 'actual output' }] }
        engine.observe(exec, result)
        return result
      },
    },
  }
  const file = path.join(directory, 'runs.json')
  const build = () => createOrchestrator({ ctx, file, getConfig: () => config, getSource: () => options.source ?? { messageId: 'request-1', text: '当前需求' }, getRoute: () => options.route ?? null, onDelegated: () => count++ })
  engine = build(); await engine.ready
  cleanup.push(() => engine.dispose())
  const invoke = async (name, args, agent) => {
    let concluded = false
    const exec = { name, arguments: args, agent, callId: `outer-${++count}`, token: {}, signal: options.signal ?? new AbortController().signal,
      concludeTurn() { concluded = true; conclusions.push(agent.id) } }
    try {
      const value = await (scopedTools.get(agent.id)?.get(name) ?? tools.get(name)).execute(args, exec)
      await options.beforeResult?.(exec, value)
      const isError = name === 'delegation_report' && options.reportResultError || name === 'delegation_review' && options.reviewResultError
      await events.get('tools/result')?.(exec, { isError: Boolean(isError), value })
      if (isError) throw new Error('模拟工具输出管线失败')
      if (concluded && options.autoConclude && agent !== parent) pending.find(item => item.receipt.childId === agent.id)?.resolve({ stopReason: 'completed', output: [] })
      return value
    } catch (error) {
      await events.get('tools/result')?.(exec, { isError: true, content: [{ type: 'text', text: error.message }] })
      throw error
    }
  }
  const execute = (name, args = {}, agent = parent) => invoke(name, args, agent)
  const plan = (tasks, agent = parent) => execute('delegation_plan', { goal: '完成任务并由主控验收', decisionReason: '执行者核对隔离文件，主控保留独立上下文验证和验收。', tasks }, agent)
  const snapshot = (sessionId = parent.id) => engine.snapshot().find(plan => plan.sessionId === sessionId)
  return { get engine() { return engine }, ctx, calls, pending, config, execute, plan, snapshot, directory, file, parent, conclusions,
    async cancel(args = {}, agent = parent) {
      const previous = ctx.userQuestions
      ctx.userQuestions = { ask: async ({ questions }) => ({ answers: [{ id: questions[0].id, selected: ['取消当前计划'] }] }) }
      try { return await execute('delegation_cancel', { ...args, reason: args.reason ?? '用户明确取消' }, agent) }
      finally { ctx.userQuestions = previous }
    },
    definition: (name, index) => scopedTools.get(index === undefined ? parent.id : pending[index].receipt.childId)?.get(name) ?? tools.get(name),
    render: (name, args, value) => tools.get(name).output.render(args, value).map(block => block.text).join('\n'),
    get children() { return [...children.values()] },
    endTurn: (index, signal = new AbortController().signal) => events.get('agent/turn-stopping')?.({ agent: index === undefined ? parent : children.get(pending[index].receipt.childId), signal }),
    report: (index, args) => invoke('delegation_report', args, children.get(pending[index].receipt.childId)),
    checkpoint: (index, args) => invoke('delegation_checkpoint', args, children.get(pending[index].receipt.childId)),
    async complete(index, result) {
      await this.report(index, { status: 'DONE', summary: '已完成隔离任务', report: result.output?.filter(item => item.type === 'text').map(item => item.text).join('\n') || '已检查隔离产物。' })
      pending[index].resolve(result)
      await waitFor(() => {
        const task = snapshot().tasks.find(item => item.childId === pending[index].receipt.childId)
        return task && !['starting', 'running'].includes(task.status) && !['queued', 'starting'].includes(task.audit?.status)
      })
    },
    async finishAudit(index, values) {
      await this.report(index, { status: 'DONE', summary: '独立审查结论', report: '按任务要求读取实际文件，逐条记录核对结果。', ...values })
      pending[index].resolve({ stopReason: 'completed', output: [] })
      await waitFor(() => snapshot().tasks.some(task => task.audit?.childId === pending[index].receipt.childId && task.audit.status === 'completed'))
    },
    emit: (name, ...args) => events.get(name)?.(...args),
    setExit: value => { exitCode = value }, async reload(transform) {
      await engine.dispose()
      if (transform) await transform(file)
      engine = build(); await engine.ready; return engine
    } }
}

test('optional archive failures do not prevent dispatch or lose persisted acceptance evidence', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  const archive = f.snapshot().archive
  await rm(archive.directory, { recursive: true })
  await writeFile(archive.directory, 'simulate an unavailable document directory')
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 1)
  assert.equal(f.engine.storageError, null)
  assert.match(f.engine.archiveWarning, /档案|记录/)
  await f.complete(0, { stopReason: 'completed', output: [{ type: 'text', text: '已交付' }] })
  await tick()
  const evidence = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept',
    findings: [{ criterion: 0, finding: '已核对文件', evidence: [evidence.callId] }] })
  const stored = JSON.parse(await readFile(f.file, 'utf8')).plans[0]
  assert.equal(stored.tasks[0].status, 'accepted')
  assert.ok(stored.tasks[0].review.findings[0].evidence.length)
  await f.reload()
  await unlink(archive.directory)
  await f.reload()
  const readEvents = async () => (await readFile(path.join(archive.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const events = await readEvents()
  for (const type of ['task.dispatched', 'task.verified', 'task.accepted']) assert.equal(events.filter(event => event.type === type).length, 1)
  await f.reload()
  assert.deepEqual(await readEvents(), events, 'reload does not append the same archived event twice')
})

test('acceptance can retry after its preparation save fails, without a stale confirmation lock', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot().tasks[0].resultNotification?.status === 'delivered')
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const args = { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '核对实际产物', evidence: [proof.callId] }] }
  const saved = await readFile(f.file, 'utf8')
  await unlink(f.file); await mkdir(f.file)
  await assert.rejects(f.execute('delegation_review', args))
  await rm(f.file, { recursive: true }); await writeFile(f.file, saved)
  assert.equal(f.snapshot().tasks[0].pendingAcceptance, undefined)
  assert.equal(f.snapshot().tasks[0].status, 'review')
  await f.execute('delegation_review', args)
  assert.equal(f.snapshot().completion.outcome, 'completed')
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('large legacy runtime state migrates without losing messages and reloads from a bounded manifest', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    stored.decisions[0].messages = Array.from({ length: 1500 }, (_, index) => ({ messageId: 'history-' + index,
      text: '界'.repeat(4000) + '-tail-' + index, at: index, resolution: { relation: 'continue', requestId: 'request-1' } }))
    const content = JSON.stringify(stored)
    assert.ok(Buffer.byteLength(content) > 16 * 1024 * 1024)
    await writeFile(file, content)
  })
  assert.equal(f.engine.storageError, null)
  assert.equal(f.engine.requestContext('parent').messages.length, 1500)
  assert.ok(f.engine.requestContext('parent').messages.at(-1).text.endsWith('-tail-1499'))
  assert.ok((await stat(f.file)).size < 1024 * 1024, 'the active manifest must not contain the full history')
  await f.reload()
  assert.equal(f.engine.storageError, null)
  assert.ok(f.engine.requestContext('parent').messages.at(-1).text.endsWith('-tail-1499'))
})

test('runtime reload preserves recorded messages for more than one hundred sessions', async () => {
  const f = await fixture(); await f.plan([card('a')])
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    stored.decisions.unshift(...Array.from({ length: 101 }, (_, index) => ({ sessionId: 'history-' + index,
      messages: [{ messageId: 'message-' + index, text: '保留会话原文 ' + index }] })))
    await writeFile(file, JSON.stringify(stored))
  })
  assert.equal(f.engine.requestContext('history-0')?.messages[0]?.text, '保留会话原文 0')
  await f.reload()
  assert.equal(f.engine.requestContext('history-100')?.messages[0]?.text, '保留会话原文 100')
})

test('failure to persist required runtime state still prevents child startup', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  await unlink(f.file)
  await mkdir(f.file)
  await assert.rejects(f.execute('delegation_run'))
  assert.equal(f.calls.length, 0)
  assert.ok(f.engine.storageError)
  await rm(f.file, { recursive: true })
})

test('current DSH batch execution produces the exact verification evidence under the normal guard', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
  await tick()
  const executeOne = f.ctx.tools.execute
  f.ctx.tools.selectExecutor = () => ({})
  f.ctx.tools.execute = async input => {
    assert.equal(input.calls.length, 1)
    const call = input.calls[0]
    const result = await executeOne({ ...input, name: call.name, callId: call.id, arguments: JSON.parse(call.arguments) })
    return { results: [{ callId: call.id, result }] }
  }
  const evidence = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(evidence.passed, true)
  assert.equal(f.snapshot().tasks[0].checks[0].result.callId, evidence.callId)
})

test('legacy project archives keep their original paths and missing request provenance stays explicit', async () => {
  const f = await fixture()
  f.parent.session.header.cwd = path.join(f.directory, 'project')
  await f.plan([card('a')])
  const id = f.snapshot().archive.id
  const oldDirectory = path.join(f.parent.session.header.cwd, '.agent-tasks', id)
  const engine = await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    const plan = stored.plans[0]
    delete plan.source
    plan.archive = { id, directory: oldDirectory, summaryPath: path.join(oldDirectory, 'task.md') }
    await writeFile(file, JSON.stringify(stored))
  })
  assert.equal(engine.snapshot()[0].archive.directory, oldDirectory)
  assert.equal(engine.snapshot()[0].source, undefined)
  const saved = await engine.readArchive(id)
  assert.match(saved.markdown, /历史记录未保存原始需求/)
  assert.equal(f.calls.length, 0)
})

test('a new plan preserves the previous task archive and its cancellation history', async () => {
  const f = await fixture()
  f.parent.session.header.cwd = f.directory
  await f.plan([card('first')])
  const first = f.snapshot()
  assert.ok(first.archive?.id, 'each plan needs an independent archive')
  await f.cancel()
  await f.plan([card('second')])
  assert.notEqual(f.snapshot().archive.id, first.archive.id)
  const old = await f.engine.readArchive(first.archive.id)
  assert.equal(old.plan.status, 'cancelled')
  assert.match(old.markdown, /first/)
  assert.match(old.markdown, /已停止/)
  const events = (await readFile(path.join(first.archive.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.ok(events.some(event => event.type === 'plan.created'))
  assert.ok(events.some(event => event.type === 'plan.cancelled'))
  assert.equal((await f.engine.history()).items.length, 2)
})

test('the archive retains results and validation evidence across rework and restart', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [{ type: 'text', text: 'first attempt result' }] }); await tick()
  const firstCheck = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [{ criterion: 0, severity: 'important', finding: '补上缺失结果', evidence: [firstCheck.callId] }] })
  await f.complete(1, { stopReason: 'completed', output: [{ type: 'text', text: 'second attempt result' }] }); await tick()
  const secondCheck = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', resolutions: [{ id: f.snapshot().tasks[0].reworkIds[0], status: 'ADDRESSED', evidence: [secondCheck.callId] }], findings: [{ criterion: 0, finding: '已核对第二次结果', evidence: [secondCheck.callId] }] })
  const archive = f.snapshot().archive
  const engine = await f.reload()
  const saved = await engine.readArchive(archive.id)
  assert.equal(saved.plan.status, 'accepted')
  assert.match(saved.markdown, /second attempt result/)
  assert.match(saved.markdown, /已核对第二次结果/)
  assert.ok(saved.markdown.includes(secondCheck.callId))
  const events = await readFile(path.join(archive.directory, 'events.jsonl'), 'utf8')
  assert.ok(events.includes(firstCheck.callId))
  assert.ok(events.includes('first attempt result'))
  assert.ok(events.includes('补上缺失结果'))
  assert.equal(f.calls.length, 2, 'reading archives and restarting cannot dispatch more work')
})

test('restart records an interrupted task and keeps the archive available without automatic execution', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  const archive = f.snapshot().archive
  const engine = await f.reload()
  const saved = await engine.readArchive(archive.id)
  assert.equal(saved.plan.tasks[0].status, 'blocked')
  assert.match(saved.markdown, /清理.*重试/)
  assert.ok(saved.plan.recentEvents.some(event => event.type === 'task.interrupted'))
  assert.equal(f.calls.length, 1)
})

test('legacy snapshots gain an archive without inventing execution history or launching work', async () => {
  const f = await fixture()
  await f.plan([card('legacy')]); await f.cancel()
  const engine = await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    delete stored.plans[0].archive; delete stored.plans[0].recentEvents
    await writeFile(file, JSON.stringify(stored))
  })
  const plan = engine.snapshot()[0]
  const saved = await engine.readArchive(plan.archive.id)
  assert.match(saved.markdown, /从已有任务快照首次建档/)
  assert.match(saved.markdown, /更早的执行过程未记录/)
  assert.equal(saved.plan.tasks[0].status, 'cancelled')
  assert.equal(f.calls.length, 0)
})

test('archives survive cache eviction and history is paginated without duplicate tasks', async () => {
  const f = await fixture()
  let first
  for (let i = 0; i < 23; i++) {
    f.parent.id = 'parent-' + i
    await f.plan([card('task-' + i)])
    first ||= f.engine.snapshot()[0].archive.id
    await f.cancel()
  }
  assert.equal(f.engine.snapshot().length, 12)
  assert.ok(f.engine.snapshot().every(plan => plan.archive.id !== first))
  assert.equal((await f.engine.readArchive(first)).plan.status, 'cancelled')
  const page = await f.engine.history()
  assert.equal(page.items.length, 20)
  const older = await f.engine.history(page.next)
  assert.equal(older.items.length, 3)
  assert.equal(older.next, null)
  assert.equal(new Set([...page.items, ...older.items].map(item => item.id)).size, 23)
})

test('ordinary tool activity is coalesced and does not rewrite the Markdown archive', async t => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  const summary = f.snapshot().archive.summaryPath
  const before = (await stat(summary, { bigint: true })).mtimeNs
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (let i = 0; i < 100; i++) f.engine.observe({ agent: { id: f.pending[0].receipt.childId }, name: 'read-' + i }, { isError: false })
  t.mock.timers.tick(1000)
  await f.engine.history()
  assert.equal((await stat(summary, { bigint: true })).mtimeNs, before)
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).plans[0].tasks[0].progress.tool, 'read-99')
  assert.equal(f.calls.length, 1)
})

test('new records stay in profile storage even when the project archive location is unwritable', async () => {
  const f = await fixture()
  f.parent.session.header.cwd = f.directory
  const obstruction = path.join(f.directory, '.agent-tasks')
  await writeFile(obstruction, 'occupied by a file')
  await f.plan([card('a')])
  assert.equal(f.snapshot().archive.storage, 'profile')
  assert.ok(f.snapshot().archive.directory.startsWith(f.file.replace(/\.json$/, '.archive')))
  assert.equal(f.engine.storageError, null)
  assert.equal(f.calls.length, 0)
  await unlink(obstruction)
  const engine = await f.reload()
  assert.equal(engine.storageError, null)
  assert.ok((await engine.readArchive(engine.snapshot()[0].archive.id)).markdown)
  assert.equal(f.calls.length, 0)
})

test('routes by task, limits concurrency, and waits for dependency acceptance', async () => {
  const f = await fixture({ maxParallel: 2 })
  await f.plan([card('a'), card('b', { complexity: 'complex' }), card('c', { dependsOn: ['a'] })])
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.calls.map(call => call.request.agentOptions.model), ['cheap', 'cheap'])
  assert.equal(f.calls[0].request.parent.id, 'parent')
  await f.complete(0, { stopReason: 'completed', output: [{ type: 'text', text: 'done result.txt' }] }); await tick()
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.calls.length, 2)
  const check = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, evidence: [check.callId], finding: '已读取交付文件，结果符合要求' }] })
  assert.equal(f.calls.length, 3)
})

test('queued tasks expose the concurrency wait instead of looking stuck', async () => {
  const f = await fixture({ maxParallel: 1 })
  await f.plan([card('a'), card('b')])
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 1)
  assert.equal(f.snapshot().tasks[1].status, 'queued')
  assert.equal(f.snapshot().dispatchWait.reason, 'parallel')
  assert.match(f.snapshot().dispatchWait.message, /并发名额/)
  assert.match(f.engine.summary('parent'), /正在等待：.*并发名额/)
  await f.complete(0, { stopReason: 'completed', output: [] })
  for (let i = 0; i < 50 && f.calls.length < 2; i++) await tick()
  assert.equal(f.calls.length, 2, 'the queue should continue automatically after the slot is released')
  assert.equal(f.snapshot().dispatchWait, null)
})

test('a plan activation budget blocks queued work and prevents endless reopening', async () => {
  const f = await fixture({ maxParallel: 2, maxActivations: 1 })
  await f.plan([card('a'), card('b')])
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.snapshot().activationBudget, { limit: 1, used: 1, remaining: 0 })
  assert.equal(f.snapshot().tasks[1].status, 'blocked')
  assert.equal(f.snapshot().autoDispatch, false)
  assert.equal(f.snapshot().dispatchWait.reason, 'activation-limit')
  await f.complete(0, { stopReason: 'completed', output: [] }); await tick()
  assert.equal(f.snapshot().tasks[0].status, 'review')
  await assert.rejects(f.execute('delegation_control', { taskId: 'b', action: 'retry', message: '预算已用尽，确认不再自动开新子任务' }), /预算已用尽/)
  assert.equal(f.calls.length, 1)
})

test('the plan records a warning when the task card disagrees with the route', async () => {
  const f = await fixture({ route: { route: 'delegate_parallel', reasons: ['high_complexity'], estimatedSteps: 4, parallelTasks: 2, confidence: 0.9 } })
  await f.plan([card('a')])
  assert.match(f.snapshot().routingWarnings[0], /并行.*1 个任务/)
})

test('failed startup is visible and does not count or auto retry', async () => {
  const f = await fixture({ startError: true })
  await f.plan([card('a')]); await f.execute('delegation_run')
  assert.equal(f.snapshot().tasks[0].status, 'failed')
  assert.match(f.snapshot().tasks[0].error, /capacity full/)
  assert.equal(f.calls.length, 1)
})

test('native child errors retain the actual provider failure in state, summary and saved tasks', async () => {
  const f = await fixture({ models: { routine: { provider: 'local', model: 'cheap' }, complex: null } })
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  const message = '403 Forbidden: This account only allows Codex official clients'
  f.emit('session/event', { id: f.pending[0].receipt.childId }, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'AUTH', message } } } })
  f.pending[0].resolve({ stopReason: 'error', output: [] }); await tick()
  assert.equal(f.snapshot().tasks[0].status, 'failed')
  assert.match(f.snapshot().tasks[0].error, /403.*only allows Codex official clients/)
  assert.match(f.engine.summary('parent'), /403.*only allows Codex official clients/)
  await f.reload()
  assert.match(f.snapshot().tasks[0].error, /403.*only allows Codex official clients/)
  assert.equal(f.calls.length, 1, 'authentication failures must not trigger fallback or automatic retry')
  assert.equal(f.calls[0].request.agentOptions.model, 'cheap')
})

test('a coordinator quota error preserves returned work and requires service recovery rather than automatic redispatch', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [{ type: 'text', text: '已保存的交付结果' }] })
  await f.emit('session/event', f.parent, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'QUOTA', message: '429: exceed quota limit' } } } })
  const stopped = f.snapshot()
  assert.equal(stopped.coordinatorIssue.code, 'MODEL_SERVICE_QUOTA')
  assert.equal(stopped.coordinatorIssue.model, 'parent')
  assert.equal(stopped.tasks[0].status, 'review')
  assert.match(stopped.tasks[0].report, /已保存的交付结果/)
  assert.equal(stopped.completion.outcome, 'blocked')
  const cancel = await f.execute('delegation_cancel')
  assert.equal(cancel.status, 'blocked')
  assert.equal(f.snapshot().cancelled, false)
  assert.equal(f.pending.length, 1)
  assert.match(f.engine.summary('parent'), /额度不足.*恢复/s)
  await f.reload()
  assert.equal(f.snapshot().coordinatorIssue.details, '429: exceed quota limit')
  f.emit('session/event', f.parent, { type: 'assistant/message', seq: 51, data: { usage: { outputTokens: 1 } } })
  assert.ok(f.snapshot().coordinatorIssue.resolvedAt)
  assert.equal(f.snapshot().completion, null)
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '恢复后核对原交付物', evidence: [proof.callId] }] })
  assert.equal(f.snapshot().completion.outcome, 'completed')
  assert.equal(f.pending.length, 1)
})

test('native child rate limits cannot be retried by an unexplained cancel but allow explicit recovery', async () => {
  const f = await fixture({ maxParallel: 1 }); await f.plan([card('a'), card('b')]); await f.execute('delegation_run')
  f.emit('session/event', f.children[0], { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: 'HTTP 429 Too Many Requests' } } } })
  f.pending[0].resolve({ stopReason: 'error', output: [] })
  await waitFor(() => !['starting', 'running'].includes(f.snapshot().tasks[0].status))
  assert.equal(f.snapshot().tasks[0].issue.code, 'MODEL_SERVICE_RATE_LIMIT')
  assert.match(f.snapshot().tasks[0].error, /HTTP 429/)
  const result = await f.execute('delegation_cancel')
  assert.equal(result.status, 'blocked')
  assert.equal(f.snapshot().cancelled, false)
  await waitFor(() => f.pending.length === 2)
  await f.execute('delegation_run')
  assert.equal(f.pending.length, 2)
  await f.execute('delegation_control', { taskId: 'a', action: 'retry', message: '已等待服务商解除限流，明确重试' })
  assert.equal(f.pending.length, 2, 'the independent task still holds the only slot')
  await f.complete(1, { stopReason: 'completed', output: [] })
  await waitFor(() => f.pending.length === 3)
  assert.equal(f.snapshot().tasks[0].attempts, 2)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('a refused request preserves its cause while another task on the same model continues and recovery stays explicit', async () => {
  const f = await fixture({ maxParallel: 2 })
  await f.plan([card('refused'), card('working')]); await f.execute('delegation_run')
  const message = 'WorkBuddy: Illegal API invocation from an unapproved channel — WorkBuddy refused words in this client prompt'
  f.emit('session/event', f.children[0], { type: 'turn/end', data: { reason: {
    kind: 'error', error: { code: '11128', message },
  } } })
  f.pending[0].resolve({ stopReason: 'error', output: [] })
  await waitFor(() => !['starting', 'running'].includes(f.snapshot().tasks[0].status))
  const refused = f.snapshot().tasks[0], working = f.snapshot().tasks[1]
  assert.equal(refused.issue?.code, 'MODEL_SERVICE_REQUEST_REFUSED')
  assert.equal(refused.status, 'blocked')
  assert.equal(refused.issue.role, 'worker')
  assert.equal(refused.issue.provider, 'local')
  assert.equal(refused.issue.model, 'cheap')
  assert.equal(refused.issue.originalCode, '11128')
  assert.equal(refused.issue.details, message)
  assert.match(refused.issue.message, /执行者.*本次请求.*拒绝/)
  assert.match(refused.issue.action, /服务商.*支持.*调用方式|服务商.*限制/)
  assert.match(refused.issue.action, /明确重试.*失败任务/)
  assert.equal(refused.error, message)
  assert.equal(working.status, 'running')
  assert.equal(working.model.model, 'cheap')
  assert.equal(f.snapshot().status, 'running')
  assert.equal(f.calls.length, 2)
  const cancel = await f.execute('delegation_cancel')
  assert.equal(cancel.issue.code, 'MODEL_SERVICE_REQUEST_REFUSED')
  assert.equal(f.snapshot().tasks[1].status, 'running', 'handling refusal must not stop the other live task')
  assert.equal(f.snapshot().cancelled, false)
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.pending[1].receipt.disposeCount, undefined)
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 2, 'an unexplained cancel or repeated run must not reopen the refused task')
  await f.complete(1, { stopReason: 'completed', output: [] })
  await f.reload()
  assert.equal(f.snapshot().tasks[0].issue.details, message)
  assert.equal(f.snapshot().tasks[0].issue.code, 'MODEL_SERVICE_REQUEST_REFUSED')
  assert.equal(f.snapshot().tasks[1].status, 'review')
  await f.execute('delegation_control', { taskId: 'refused', action: 'retry', message: '已核对服务商支持的调用方式并处理限制，明确重试失败任务' })
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls[2].request.agentOptions.model, 'cheap')
  assert.equal(f.snapshot().tasks[0].attempts, 2)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  assert.equal(f.pending[1].receipt.disposeCount, 1)
})

test('refused worker and review requests retain readable causes and raw service errors in the Markdown summary', async t => {
  for (const role of ['worker', 'reviewer']) await t.test(role, async () => {
    const f = await fixture()
    await f.plan([card('a', { complexity: role === 'reviewer' ? 'complex' : 'routine' })]); await f.execute('delegation_run')
    if (role === 'reviewer') await f.complete(0, { stopReason: 'completed', output: [] })
    const index = role === 'reviewer' ? 1 : 0
    const message = 'WorkBuddy: Illegal API invocation from an unapproved channel — this request was refused'
    f.emit('session/event', f.children[index], { type: 'turn/end', data: { reason: { kind: 'error', error: { code: '11128', message } } } })
    f.pending[index].resolve({ stopReason: 'error', output: [] })
    await waitFor(() => (role === 'reviewer' ? f.snapshot().tasks[0].audit : f.snapshot().tasks[0]).status === 'blocked')
    const archive = await f.engine.readArchive(f.snapshot().archive.id)
    assert.match(archive.markdown, role === 'reviewer' ? /独立审查模型的本次请求被服务商拒绝/ : /执行者模型的本次请求被服务商拒绝/)
    assert.ok(archive.markdown.includes('- 原始错误：' + message))
    assert.match(archive.markdown, /下一步：.*核对服务商支持的调用方式/)
  })
})

test('other model errors do not become service request refusals from their code or HTTP status alone', async t => {
  for (const error of [
    { code: '11128', message: 'WorkBuddy: other error (11128)' },
    { code: 'AUTH', status: 403, message: 'HTTP 403 Forbidden: access denied' },
    { code: 'EACCES', message: 'permission denied, open result.txt' },
    { code: 'MODEL_ERROR', message: 'The model context window was exceeded' },
  ]) await t.test(error.code, async () => {
    const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
    f.emit('session/event', f.children[0], { type: 'turn/end', data: { reason: { kind: 'error', error } } })
    f.pending[0].resolve({ stopReason: 'error', output: [] })
    await waitFor(() => f.snapshot().tasks[0].status === 'failed')
    assert.equal(f.snapshot().tasks[0].issue, null)
    assert.equal(f.snapshot().tasks[0].error, error.message)
    assert.equal(f.calls.length, 1)
  })
})

test('a child failure isolates dependent work while unrelated queued work continues', async () => {
  const f = await fixture({ maxParallel: 1 })
  await f.plan([card('a'), card('dependent', { dependsOn: ['a'] }), card('b')])
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 1)
  f.pending[0].resolve({ stopReason: 'error', output: [] })
  await tick()
  await waitFor(() => f.calls.length === 2)
  assert.equal(f.snapshot().tasks[0].status, 'failed')
  assert.equal(f.snapshot().tasks[1].status, 'queued')
  assert.equal(f.snapshot().tasks[2].status, 'running')
  assert.equal(f.snapshot().autoDispatch, true)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 2, 'run must not retry the failed task or start its dependent')
})

test('completed children are released while their session history remains inspectable', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  for (let i = 0; i < 50 && f.snapshot().tasks[0].status !== 'review'; i++) await tick()
  assert.equal(f.pending[0].receipt.disposed, true)
  assert.equal(f.snapshot().tasks[0].release.status, 'released')
})

test('an unrelated child failure cannot contaminate a managed task', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  f.emit('session/event', { id: 'unrelated-child' }, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'unrelated failure' } } } })
  await f.complete(0, { stopReason: 'completed', output: [] }); await tick()
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().tasks[0].error, null)
})
test('failed validation and invented evidence cannot pass acceptance', async () => {
  const f = await fixture(); await f.plan([card('a', { checks: [{ tool: 'pwsh', arguments: { command: 'node --test', description: 'Run tests' } }] })])
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] }); await tick()
  f.setExit(1); const result = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(result.passed, false)
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, evidence: [result.callId], finding: 'done' }] }), /验证/)
  f.setExit(0); await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, evidence: ['invented'], finding: 'done' }] }), /证据/)
})
test('rework is bounded and invalidates old validation evidence', async () => {
  const f = await fixture({ maxAttempts: 2 }); await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] }); await tick()
  const first = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issues: [{ criterion: 0, severity: 'important', finding: '结果缺少要求的字段', evidence: [first.callId] }] })
  assert.equal(f.calls.length, 2); assert.equal(f.snapshot().tasks[0].checks[0].result, null)
  await f.complete(1, { stopReason: 'completed', output: [] }); await tick()
  await assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'rework', issueIds: f.snapshot().tasks[0].reworkIds }), /次数/)
})
test('invalid models never silently fall back', async () => {
  const f = await fixture({ models: { routine: { provider: 'local', model: 'missing' }, complex: null } })
  await f.plan([card('a')]); await assert.rejects(f.execute('delegation_run'), /model unavailable/)
  assert.equal(f.calls.length, 0); assert.match(f.snapshot().tasks[0].error, /model unavailable/)
})

test('a retired provider blocks the whole dispatch with an actionable error and no spent attempts', async () => {
  const f = await fixture({ models: { routine: { provider: 'retired', model: 'cheap' }, complex: { provider: 'local', model: 'deep' } } })
  await f.plan([card('valid-first', { complexity: 'complex' }), card('stale-route')])
  for (let i = 0; i < 3; i++) {
    await assert.rejects(f.execute('delegation_run'), /执行模型.*失效.*DSH Agentrix.*配置未更新前不要重试/)
    assert.equal(f.calls.length, 0)
    assert.equal(f.snapshot().tasks[1].attempts, 0)
  }
  const task = f.snapshot().tasks[1]
  assert.equal(task.status, 'blocked')
  assert.equal(task.childId, null)
  assert.equal(task.model.provider, 'retired')
  assert.equal(task.issue.code, 'MODEL_CONFIG_INVALID')
  assert.equal(task.issue.retryable, false)
  assert.match(task.issue.details, /no adapter registered/)
  assert.match(f.engine.summary('parent'), /配置未更新前不要重试/)
  f.config.models.routine = { provider: 'local', model: 'cheap' }
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 2)
  assert.equal(f.snapshot().tasks[1].attempts, 1)
  assert.equal(f.snapshot().tasks[1].issue, null)
})

test('retrying a configuration block rechecks the model before starting anything', async () => {
  const f = await fixture({ models: { routine: { provider: 'retired', model: 'cheap' }, complex: null } })
  await f.plan([card('a')])
  await assert.rejects(f.execute('delegation_run'), /模型.*失效/)
  await assert.rejects(f.execute('delegation_control', { taskId: 'a', action: 'retry', message: '再次确认' }), /配置未更新前不要重试/)
  assert.equal(f.snapshot().tasks[0].attempts, 0)
  assert.equal(f.calls.length, 0)
  f.config.models.routine = { provider: 'local', model: 'cheap' }
  await f.execute('delegation_control', { taskId: 'a', action: 'retry', message: '已重新选择当前可用的服务和模型' })
  assert.equal(f.calls.length, 1)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
})
test('rejects cyclic dependency plans and serializes overlapping writes', async () => {
  const f = await fixture()
  await assert.rejects(f.plan([card('a', { dependsOn: ['b'] }), card('b', { dependsOn: ['a'] })]), /循环/)
  await f.plan([card('a', { writes: ['src'] }), card('b', { writes: ['src/file.js'] })]); await f.execute('delegation_run')
  assert.equal(f.calls.length, 1)
})
test('wildcard write scopes reserve their own directory instead of unrelated projects', async () => {
  const f = await fixture()
  await f.plan([card('unrelated', { writes: ['C:/Users/Demo/Coopanion'] }),
    card('workbench', { writes: ['D:/projects/workbench/**'] }),
    card('overlap', { writes: ['D:/projects/workbench/src/main.go'] })])
  await f.execute('delegation_run')
  assert.equal(f.calls.length, 2)
  assert.equal(f.snapshot().tasks[1].status, 'running')
  assert.equal(f.snapshot().tasks[2].status, 'queued')
  assert.equal(f.snapshot().dispatchWait.taskId, 'workbench')
})
test('an unrelated historical session awaiting review does not block a wildcard writer', async () => {
  const f = await fixture()
  f.parent.id = 'previous-session'
  await f.plan([card('old-cleanup', { writes: ['C:/Users/Demo/Coopanion'] })])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  f.parent.id = 'current-session'
  await f.plan([card('build', { writes: ['D:/projects/workbench/**'] })])
  await f.execute('delegation_run')
  const plans = f.engine.snapshot()
  assert.equal(plans.find(plan => plan.sessionId === 'previous-session').status, 'review')
  assert.equal(plans.find(plan => plan.sessionId === 'current-session').tasks[0].status, 'running')
  assert.equal(plans.find(plan => plan.sessionId === 'current-session').dispatchWait, null)
  assert.equal(f.calls.length, 2)
})
test('historical review and interrupted sessions do not reserve write paths across sessions', async () => {
  const f = await fixture()
  const historicalReview = { ...f.parent, id: 'historical-review', injected: [] }
  const interrupted = { ...f.parent, id: 'historical-interrupted', injected: [] }
  const extra = new Map([[historicalReview.id, historicalReview], [interrupted.id, interrupted]])
  const service = f.ctx.get.bind(f.ctx)
  f.ctx.get = name => name === 'agents'
    ? { get: id => extra.get(id) ?? service(name).get(id), list: () => [...service(name).list(), ...extra.values()] }
    : service(name)

  await f.plan([card('review-holder', { writes: ['shared.txt'] })], historicalReview)
  await f.execute('delegation_run', {}, historicalReview)
  await f.report(0, { status: 'DONE', summary: '历史任务已返回', report: '交付物等待历史会话验收。' })
  f.pending[0].resolve({ stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot(historicalReview.id)?.tasks[0].status === 'review')
  await f.plan([card('interrupted-holder', { writes: ['interrupted.txt'] })], interrupted)
  await f.execute('delegation_run', {}, interrupted)
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    const reviewPlan = stored.plans.find(plan => plan.sessionId === historicalReview.id)
    const interruptedPlan = stored.plans.find(plan => plan.sessionId === interrupted.id)
    reviewPlan.completion = { id: 'historical-blocked-receipt', outcome: 'blocked', reason: '宿主中断后未继续', scope: 'plan', at: Date.now() }
    reviewPlan.dispatchWait = { reason: 'write-conflict', message: '旧宿主残留的写入等待', taskId: 'component',
      ownerSessionId: 'dead-session', planStatus: 'running', conflictPaths: ['shared.txt'] }
    interruptedPlan.tasks[0].writes = ['shared.txt']
    await writeFile(file, JSON.stringify(stored))
  })

  assert.equal(f.snapshot(historicalReview.id).tasks[0].status, 'review')
  assert.equal(f.snapshot(historicalReview.id).completion.outcome, 'blocked')
  assert.equal(f.snapshot(historicalReview.id).dispatchWait, null)
  assert.equal(f.snapshot(interrupted.id).tasks[0].status, 'blocked')
  await f.plan([card('current-writer', { writes: ['shared.txt'] })], f.parent)
  await f.execute('delegation_run', {}, f.parent)
  const current = f.snapshot(f.parent.id)
  assert.equal(current.tasks[0].status, 'running')
  assert.equal(current.dispatchWait, null)
  assert.equal(f.calls.length, 3)
})
test('active write conflicts expose their owner and remain inspectable from the waiting session', async () => {
  const f = await fixture()
  const other = { ...f.parent, id: 'write-waiter', injected: [] }
  const service = f.ctx.get.bind(f.ctx)
  f.ctx.get = name => name === 'agents'
    ? { get: id => id === other.id ? other : service(name).get(id), list: () => [...service(name).list(), other] }
    : service(name)

  await f.plan([card('holder', { writes: ['shared.txt'] })])
  await f.execute('delegation_run')
  await f.plan([card('queued', { writes: ['shared.txt'] })], other)
  await f.execute('delegation_run', {}, other)

  const wait = f.snapshot(other.id).dispatchWait
  assert.equal(wait.reason, 'write-conflict')
  assert.equal(wait.taskId, 'holder')
  assert.equal(wait.taskTitle, 'holder')
  assert.equal(wait.ownerSessionId, f.parent.id)
  assert.equal(wait.planStatus, 'running')
  assert.deepEqual(wait.conflictPaths, ['shared.txt'])
  assert.match(wait.message, /holder.*parent.*running.*shared\.txt/)
  const inspected = await f.execute('delegation_status', { taskId: 'holder' }, other)
  assert.deepEqual(inspected.writeConflict, {
    ownerSessionId: f.parent.id,
    taskId: 'holder',
    planStatus: 'running',
    conflictPaths: ['shared.txt'],
    crossSession: true,
  })
  assert.equal(inspected.task, undefined)
  assert.equal(inspected.plan, undefined)
  assert.doesNotMatch(JSON.stringify(inspected), /检查指定文件|实际交付物/)
})
test('explicit cancellation clears write waits and historical cancelled waits stay hidden after reload', async () => {
  const f = await fixture()
  await f.plan([card('a', { writes: ['src'] }), card('b', { writes: ['src/file.js'] })])
  await f.execute('delegation_run')
  assert.equal(f.snapshot().dispatchWait.reason, 'write-conflict')
  await f.cancel({ reason: '用户明确结束本计划' })
  assert.equal(f.snapshot().dispatchWait, null)
  const launches = f.calls.length
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    stored.plans[0].dispatchWait = { reason: 'write-conflict', message: '旧版本残留的等待信息', taskId: 'a' }
    await writeFile(file, JSON.stringify(stored))
  })
  assert.equal(f.snapshot().status, 'cancelled')
  assert.equal(f.snapshot().dispatchWait, null)
  assert.equal(f.calls.length, launches)
})
test('restart marks unfinished tasks blocked and does not spawn again', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const engine = await f.reload()
  assert.equal(engine.snapshot()[0].tasks[0].status, 'blocked')
  assert.equal(f.calls.length, 1)
})
test('a task awaiting review keeps its write paths reserved', async () => {
  const f = await fixture(); await f.plan([card('a', { writes: ['src/file.js'] }), card('b', { writes: ['src/file.js'] })])
  await f.execute('delegation_run'); assert.equal(f.calls.length, 1)
  await f.complete(0, { stopReason: 'completed', output: [] }); await tick()
  assert.equal(f.calls.length, 1, 'validation must not race another writer')
})
test('validation remains usable after reload and repeated cleanup preserves accepted tasks', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] }); await tick()
  const result = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.reload()
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '内容已核对', evidence: [result.callId] }] })
  const unchanged = await f.execute('delegation_control', { taskId: 'a', action: 'stop' })
  assert.equal(unchanged.task.status, 'accepted')
  assert.equal(f.snapshot().status, 'accepted')
})
test('supervision messages and cancellation use the exact native child and release it', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  await f.execute('delegation_control', { taskId: 'a', action: 'steer', message: '先核对第一条验收要求' })
  assert.equal(f.calls[1][1], f.pending[0].receipt.childId)
  await f.cancel()
  assert.equal(f.snapshot().status, 'cancelled')
  assert.equal(f.pending[0].receipt.disposed, true)
})
test('repeated child errors wake the waiting original coordinator without reopening a child or spending completion recovery', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const stopping = f.endTurn()
  await tick()
  const child = f.children[0]
  for (let i = 0; i < 3; i++) f.engine.observe({ agent: child, name: 'cordis_inspect_query', callId: 'invalid-' + i,
    arguments: { input: '{}' } }, { isError: true, content: [{ type: 'text', text: 'input must be an object' }] })
  await waitFor(() => f.parent.injected.some(message => message.source.kind === 'delegation-supervision'))
  await stopping
  assert.equal(f.snapshot().recovery.used, 0)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.pending.length, 1)
  assert.equal(f.pending[0].receipt.disposed, undefined)
  const alert = f.snapshot().tasks[0].supervision.pending
  assert.equal(alert.code, 'REPEATED_TOOL_ERROR')
  assert.match(alert.reason, /input must be an object/)
  await f.execute('delegation_control', { taskId: 'a', action: 'steer', message: 'input 传对象，按已公开 schema 重试一次。' })
  assert.equal(f.calls[1][1], child.id)
  assert.equal(f.snapshot().tasks[0].supervision.used, 1)
  assert.equal(f.snapshot().tasks[0].supervision.pending, null)
})

test('a human supplement wakes the waiting coordinator and survives retargeting without replacing the worker', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const stopping = f.endTurn(); await tick()
  const message = { id: 'supplement-1', source: { kind: 'user' }, content: [{ type: 'text', text: '交付人员不懂技术，需要操作引导。' }] }
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [message] } })
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } })
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [message] } })
  const woke = await Promise.race([stopping.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 100))])
  assert.equal(woke, true, 'queued human input must release the stopping hook before the child finishes')
  assert.equal(f.engine.pendingMessages('parent').length, 1)
  assert.equal(f.snapshot().inputs?.length ?? 0, 0, 'receiving a message does not assign it to the plan')
  assert.equal(f.snapshot().recovery.used, 0)
  assert.equal(f.pending.length, 1)
  assert.equal(f.pending[0].receipt.disposed, undefined)
  assert.equal(f.parent.injected.length, 0, 'the original queued message is consumed by the host, not injected twice')
})

test('a supplement without new criteria gives exact acknowledgement guidance without sending or changing the worker', async () => {
  const f = await fixture(); await f.plan([card('backend')]); await f.execute('delegation_run')
  const original = f.snapshot().tasks[0], message = { id: 'frontend-only-update', source: { kind: 'user' }, content: '角色头像已更新，后端无需改动。' }
  f.emit('session/event', f.parent, { type: 'user/message', data: message })
  await f.execute('delegation_decide', { relation: 'update', messageId: message.id, mode: 'direct', reason: '前端更新由主控处理，后端任务范围不变。' })
  await assert.rejects(f.execute('delegation_control', { taskId: 'backend', action: 'steer', inputIds: [message.id], message: '此次前端更新与后端无关，无需改代码。' }), /additionalCriteria/)
  const issue = f.snapshot().coordinationIssue
  assert.match(issue.nextAction, /additionalCriteria/)
  assert.match(issue.nextAction, /acknowledge/)
  assert.ok(issue.nextAction.includes(JSON.stringify([message.id])), 'the recovery uses the actual selected input ids')
  assert.doesNotMatch(issue.nextAction, /等待原执行者.*正式报告/)
  assert.equal(f.calls.length, 1, 'no message reaches the native sender before criteria or acknowledgement are supplied')
  assert.equal(f.snapshot().inputs[0].status, 'received')
  assert.deepEqual(f.snapshot().tasks[0].criteria, original.criteria)
  await f.execute('delegation_control', { action: 'acknowledge', inputIds: [message.id], message: '前端已由主控处理，不改变后端要求。' })
  assert.equal(f.snapshot().inputs[0].status, 'resolved')
  assert.deepEqual(f.snapshot().tasks[0].criteria, original.criteria)
  assert.equal(f.snapshot().tasks[0].childId, original.childId)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  assert.equal(f.pending.length, 1)
  assert.equal(f.calls.length, 1)
  const definition = f.definition('delegation_control')
  assert.match(definition.parameters.properties.additionalCriteria.description, /steer.*inputIds.*必填/)
  assert.match(definition.parameters.properties.action.description, /acknowledge/)
})

test('supplements are explicitly forwarded with acceptance criteria or acknowledged before acceptance', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const message = { id: 'new-requirement', source: { kind: 'user' }, content: [{ type: 'text', text: '操作人员不懂技术，请提供引导。' }] }
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [message] } })
  f.emit('session/event', f.parent, { type: 'user/message', data: message })
  await f.execute('delegation_decide', { relation: 'update', mode: 'delegate', reason: '将操作引导补充进原任务，执行者继续处理。' })
  await assert.rejects(f.execute('delegation_control', { taskId: 'a', action: 'steer', message: '完善交付体验', inputIds: [message.id] }), /验收标准|additionalCriteria/)
  await f.execute('delegation_control', { taskId: 'a', action: 'steer', message: '增加面向交付人员的操作引导',
    inputIds: [message.id], additionalCriteria: ['页面提供无需技术背景的操作引导'] })
  assert.equal(f.calls[1][1], f.children[0].id)
  assert.match(f.calls[1][2][0].text, /操作人员不懂技术/)
  assert.equal(f.snapshot().inputs[0].status, 'forwarded')
  assert.equal(f.snapshot().tasks[0].criteria.length, 2)
  assert.equal(f.pending.length, 1)
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const question = { ...message, id: 'progress-question', content: [{ type: 'text', text: '进度怎么样？' }] }
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [question] } })
  const accept = () => f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [0, 1].map(criterion => ({ criterion, finding: '按本次要求实际核对通过', evidence: [proof.callId] })) })
  await assert.rejects(accept(), /补充|消息/)
  await f.execute('delegation_decide', { relation: 'question' })
  assert.equal(f.snapshot().inputs.some(input => input.id === question.id), false)
  await accept()
  assert.equal(f.snapshot().status, 'accepted')
})

test('a continued message can be explicitly forwarded after inbox retargeting without replacing its worker', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const childId = f.children[0].id
  const message = { id: 'continued-design', source: { kind: 'user' }, content: [{ type: 'text', text: '设计稿要素已补在文件夹，请继续原任务。' }] }
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [message] } })
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } })
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [message] } })
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } })
  f.emit('session/event', f.parent, { type: 'user/message', data: message })
  const continued = await f.execute('delegation_decide', { relation: 'continue', messageId: message.id })
  assert.equal(f.snapshot().inputs?.length ?? 0, 0, 'a plain continuation does not force extra handling')
  assert.equal(continued.nextAction.type, 'wait')
  const result = await f.execute('delegation_control', { action: 'steer', taskId: 'a', inputIds: [message.id],
    message: '继续原任务并核对新增设计材料。', additionalCriteria: ['新增设计材料已作为规格来源交叉核对'] })
  assert.equal(result.messageId, 'message')
  assert.equal(f.calls[1][1], childId)
  assert.match(f.calls[1][2][0].text, /设计稿要素已补在文件夹/)
  assert.equal(f.snapshot().inputs[0].status, 'forwarded')
  assert.equal(f.snapshot().tasks[0].criteria.length, 2)
  assert.equal(f.snapshot().tasks[0].childId, childId)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  assert.equal(f.pending.length, 1)
  await assert.rejects(f.execute('delegation_control', { action: 'steer', taskId: 'a', inputIds: [message.id],
    message: '再次发送', additionalCriteria: ['不应重复'] }), /已转交.*不要重复/)
  assert.match(f.snapshot().coordinationIssue.nextAction, /已转交.*不要重复/)
  assert.doesNotMatch(f.snapshot().coordinationIssue.nextAction, /等待原执行者/)
})

test('a failed handoff of a continued message remains pending and can retry the same worker', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const message = { id: 'continue-send-failure', source: { kind: 'user' }, content: [{ type: 'text', text: '补充资料已到，请一并核对。' }] }
  f.emit('session/event', f.parent, { type: 'user/message', data: message })
  await f.execute('delegation_decide', { relation: 'continue', messageId: message.id })
  const send = f.ctx.subagents.sendMessage
  f.ctx.subagents.sendMessage = async () => { throw new Error('temporary inbox failure') }
  const args = { action: 'steer', taskId: 'a', inputIds: [message.id], message: '核对补充资料。', additionalCriteria: ['补充资料已核对'] }
  await assert.rejects(f.execute('delegation_control', args), /temporary inbox failure/)
  assert.equal(f.snapshot().inputs[0].status, 'received')
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).plans[0].inputs[0].status, 'received')
  assert.doesNotMatch(f.snapshot().coordinationIssue.nextAction, /等待原执行者/)
  f.ctx.subagents.sendMessage = send
  await f.execute('delegation_control', args)
  assert.equal(f.snapshot().inputs[0].status, 'forwarded')
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  assert.equal(f.pending.length, 1)
})

test('explicit handoff rejects withdrawn, question and other-request message ids with actionable feedback', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const steer = id => f.execute('delegation_control', { action: 'steer', taskId: 'a', inputIds: [id], message: '尝试转交', additionalCriteria: ['新增要求'] })
  await assert.rejects(steer('not-in-this-session'), /不存在于本会话/)
  const question = { id: 'just-a-question', source: { kind: 'user' }, content: [{ type: 'text', text: '进度怎么样？' }] }
  f.emit('session/event', f.parent, { type: 'user/message', data: question })
  await f.execute('delegation_decide', { relation: 'question', messageId: question.id })
  await assert.rejects(steer(question.id), /question.*update/)
  const removed = { id: 'removed-supplement', source: { kind: 'user' }, content: [{ type: 'text', text: '这条先不发' }] }
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [removed] } })
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } })
  await assert.rejects(steer(removed.id), /已撤回.*不能转交/)
  const other = { id: 'unrelated-demand', source: { kind: 'user' }, content: [{ type: 'text', text: '另一个需求修改便签' }] }
  f.emit('session/event', f.parent, { type: 'user/message', data: other })
  await f.execute('delegation_decide', { relation: 'new', messageId: other.id, mode: 'direct', reason: '独立的新需求直接处理。' })
  await assert.rejects(steer(other.id), /其他需求.*不能转交/)
  assert.equal(f.snapshot().inputs?.length ?? 0, 0)
  assert.equal(f.calls.length, 1)
})

test('a supplement arriving during acceptance defers the receipt and reaches bounded rework after reload', async () => {
  const message = { id: 'delivery-guidance', source: { kind: 'user' }, content: [{ type: 'text', text: '交付操作员不懂技术，需要页面引导。' }] }
  let inserted = false
  const f = await fixture({ beforeResult(exec) {
    if (exec.name === 'delegation_review' && !inserted) {
      inserted = true
      f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [message] } })
    }
  } })
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '原标准已验证', evidence: [proof.callId] }] })
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.snapshot().tasks[0].pendingAcceptance, undefined)
  await f.reload()
  assert.equal(f.engine.pendingMessages('parent')[0].text, message.content[0].text)
  await f.execute('delegation_decide', { relation: 'update', mode: 'delegate', reason: '补充交付操作引导，在原任务中返工完成。' })
  assert.match(f.engine.summary('parent'), /delivery-guidance.*交付操作员/)
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework', inputIds: [message.id],
    additionalCriteria: ['页面提供面向操作员的引导'], feedback: '落实新增交付要求' })
  await f.execute('delegation_run')
  const task = f.snapshot().tasks[0]
  assert.equal(task.attempts, 2)
  assert.equal(task.checks[0].result, null)
  assert.equal(task.evidence.length, 0)
  assert.equal(f.pending.length, 2)
  assert.match(JSON.stringify(f.calls.filter(call => !Array.isArray(call)).at(-1)), /交付操作员不懂技术/)
  const saved = await f.engine.readArchive(f.snapshot().archive.id)
  assert.match(saved.markdown, /用户补充.*delivery-guidance/s)
  assert.match(saved.markdown, /新增验收标准.*页面提供面向操作员的引导/s)
})

test('withdrawn input does not prevent acceptance and cancellation ignores later supplements', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const message = { id: 'withdrawn-input', source: { kind: 'user' }, content: [{ type: 'text', text: '暂时不要增加此功能' }] }
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [message] } })
  f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } })
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterion: 0, finding: '已验证', evidence: [proof.callId] }] })
  assert.equal(f.snapshot().completion.outcome, 'completed')
  const cancelled = await fixture(); await cancelled.plan([card('b')]); await cancelled.execute('delegation_run')
  const stopping = cancelled.endTurn(); await tick()
  await cancelled.cancel({ reason: '用户明确取消' }); await stopping
  cancelled.emit('session/event', cancelled.parent, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [message] } })
  assert.equal(cancelled.snapshot().inputs, undefined)
  assert.equal(cancelled.pending.length, 1)
  assert.equal(cancelled.pending[0].receipt.disposeCount, 1)
  assert.equal(cancelled.parent.injected.length, 0)
})

test('stage checkpoints keep current-task evidence and unfinished work without claiming acceptance or extending the deadline', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const deadline = f.snapshot().tasks[0].supervision.deadlineAt
  const args = { phase: 'investigation', summary: '已核对原生工具参数，尚未修改。', nextStep: '按确认的接口实现修复。', evidence: ['read-current'] }
  await assert.rejects(f.checkpoint(0, args), /证据/)
  f.engine.observe({ agent: f.children[0], name: 'read', callId: 'read-current' }, { isError: false, content: [] })
  await f.checkpoint(0, args)
  const task = f.snapshot().tasks[0]
  assert.equal(task.supervision.checkpoint.summary, args.summary)
  assert.equal(task.supervision.checkpoint.verified, false)
  assert.equal(task.supervision.deadlineAt, deadline)
  assert.equal(task.status, 'running')
  assert.equal(f.snapshot().completion, null)
  await assert.rejects(f.execute('delegation_checkpoint', args), /托管子/)
  await f.reload()
  assert.equal(f.snapshot().tasks[0].supervision.checkpoint.nextStep, args.nextStep)
})

test('continuous model output without new evidence requests one progress review without stopping the worker', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const f = await fixture(); await f.plan([card('draft')]); await f.execute('delegation_run')
  const child = f.children[0]
  const stream = await f.emit('llm/stream', { sessionId: child.id, provider: 'local', model: 'cheap', messages: [],
    signal: new AbortController().signal }, async function* () {
    for (let i = 0; i < 12; i++) {
      t.mock.timers.tick(60_000)
      yield { type: 'block-delta', delta: { type: 'reasoning-delta', text: 'ongoing output' } }
      await new Promise(resolve => setImmediate(resolve))
    }
  })
  for await (const _chunk of stream) {}
  await f.engine.history()
  await new Promise(resolve => setImmediate(resolve))
  const task = f.snapshot().tasks[0]
  assert.equal(task.supervision.pending?.code, 'NO_NEW_EVIDENCE')
  assert.equal(task.supervision.pending.advisory, true)
  assert.equal(task.supervision.activity.kind, 'model')
  assert.equal(task.supervision.used, 0)
  assert.equal(task.status, 'running')
  assert.equal(f.pending.length, 1)
  assert.equal(f.pending[0].receipt.disposeCount, undefined)
  assert.equal(f.parent.injected.filter(message => message.source.kind === 'delegation-supervision').length, 1)
})

function observedStream(f, source, signal = new AbortController().signal) {
  return f.emit('llm/stream', { sessionId: f.children[0].id, provider: 'local', model: 'cheap', messages: [], signal }, source)
}

function queueTestSteer(f) {
  f.ctx.subagents.sendMessage = async (_parent, childId, content) => {
    f.emit('session/event', { id: childId }, { type: 'agent/inbox/spliced', data: {
      target: 'next-step', inserted: [{ id: 'queued-steer', source: { kind: 'agent' }, content }],
    } })
    return 'queued-steer'
  }
}

test('stream supervision shows live reasoning and output counts and clears them on finish', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const startedAt = Date.now()
  const stream = observedStream(f, async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'block-delta', index: 0, delta: { text: 'abc' } }
    yield { type: 'block-delta', index: 1, delta: { type: 'reasoning-delta', text: 'defg' } }
    yield { type: 'reasoning-delta', index: 1, text: 'hi' }
    yield { type: 'block-delta', index: 2, delta: { type: 'text-delta', text: 'xyz' } }
    yield { type: 'block-delta', index: 3, delta: { arguments: '{}', input: 'arg' } }
    yield { type: 'tool-call-delta', index: 3, argumentsDelta: '{}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })[Symbol.asyncIterator]()
  for (let i = 0; i < 7; i++) await stream.next()
  t.mock.timers.tick(250)
  const summary = JSON.parse(f.render('delegation_status', {}, await f.execute('delegation_status')))
  assert.deepEqual(summary.plan.tasks[0].supervision.currentRequest,
    { startedAt, elapsedMs: 250, reasoningChars: 9, outputChars: 10 })
  const detail = (await f.execute('delegation_status', { taskId: 'a', detail: 'full' })).task.supervision
  assert.deepEqual(detail.currentRequest, summary.plan.tasks[0].supervision.currentRequest)
  const archived = await f.engine.readArchive(f.snapshot().archive.id)
  assert.equal(archived.plan.tasks[0].supervision.currentRequest, undefined)
  assert.equal((await stream.next()).value.type, 'finish')
  assert.equal((await f.execute('delegation_status', { taskId: 'a' })).task.supervision.currentRequest, undefined)
  await stream.next()
})

for (const scenario of [
  { name: 'long finish error wakes the coordinator', durationMs: 180_000, wake: true },
  { name: 'short finish error is recorded quietly', durationMs: 1000, wake: false },
  { name: 'short rejected stream with queued steer wakes the coordinator', durationMs: 1000, queued: true, wake: true },
]) {
  test('stream supervision: ' + scenario.name, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
    const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
    const message = 'Stream ended without finish_reason'
    const stream = observedStream(f, async function* () {
      yield { type: 'reasoning-delta', index: 0, text: 'thinking' }
      t.mock.timers.tick(scenario.durationMs)
      if (scenario.queued) throw Object.assign(new Error(message), { code: 'TRANSPORT' })
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message } } }
    })[Symbol.asyncIterator]()
    await stream.next()
    if (scenario.queued) {
      queueTestSteer(f)
      const result = await f.execute('delegation_control', { taskId: 'a', action: 'steer', message: '缩小当前步骤' })
      assert.equal(result.queuedForNextStep, true)
      await assert.rejects(stream.next(), { code: 'TRANSPORT' })
    } else {
      assert.equal((await stream.next()).value.type, 'finish')
      await stream.next()
    }
    await f.engine.history()
    await new Promise(resolve => setImmediate(resolve))
    const summary = JSON.parse(f.render('delegation_status', {}, await f.execute('delegation_status')))
    const state = summary.plan.tasks[0].supervision
    assert.equal(state.currentRequest, undefined)
    assert.deepEqual(state.lastStreamError, { at: Date.now(), code: 'TRANSPORT', message,
      durationMs: scenario.durationMs, reasoningChars: 8, outputChars: 0 })
    const events = (await readFile(path.join(f.snapshot().archive.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(events.filter(event => event.type === 'task.stream_error').map(event => event.streamError), [state.lastStreamError])
    assert.equal(state.pending?.code, scenario.wake ? 'STREAM_ERROR_RETRY' : undefined)
    const alerts = f.parent.injected.filter(item => item.source.kind === 'delegation-supervision')
    assert.equal(alerts.length, Number(scenario.wake))
    if (scenario.wake) assert.match(JSON.stringify(alerts[0].content), /TRANSPORT.*next-step.*stop/)
  })
}

test('queued steer after no new evidence wakes the coordinator once more and allows stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  queueTestSteer(f)
  const stream = observedStream(f, async function* () {
    for (;;) yield { type: 'reasoning-delta', index: 0, text: 'more' }
  })[Symbol.asyncIterator]()
  for (let i = 0; i < 10; i++) {
    await stream.next()
    t.mock.timers.tick(60_000)
  }
  await f.engine.history()
  assert.equal(f.snapshot().tasks[0].supervision.pending?.code, 'NO_NEW_EVIDENCE')
  const result = await f.execute('delegation_control', { taskId: 'a', action: 'steer', message: '先完成最小可验证步骤' })
  assert.equal(result.messageId, 'queued-steer')
  assert.equal(result.queuedForNextStep, true)
  assert.match(result.note, /stop/)
  const summary = JSON.parse(f.render('delegation_status', {}, await f.execute('delegation_status')))
  assert.equal(summary.plan.tasks[0].supervision.steerPending, true)
  t.mock.timers.tick(9 * 60_000)
  assert.equal(f.snapshot().tasks[0].supervision.pending, null)
  t.mock.timers.tick(60_000)
  const pending = f.snapshot().tasks[0].supervision.pending
  assert.equal(pending?.code, 'STEER_STALLED')
  assert.match(pending.reason, /next-step.*20\.0 分钟.*40 字.*stop/)
  await f.engine.history()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.parent.injected.filter(item => item.source.kind === 'delegation-supervision').length, 2)
  f.emit('session/event', f.children[0], { type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, removedCount: 1 } })
  assert.equal((await f.execute('delegation_status', { taskId: 'a' })).task.supervision.steerPending, false)
  await stream.return()
  await f.execute('delegation_control', { taskId: 'a', action: 'stop', reason: '先停下当前步骤，缩小范围再重试' })
  assert.equal(f.snapshot().tasks[0].status, 'cancelled')
})


test('new tool evidence prevents a stalled-steer reminder even while steer remains queued', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  queueTestSteer(f)
  const result = await f.execute('delegation_control', { taskId: 'a', action: 'steer', message: '先检查当前文件' })
  assert.equal(result.queuedForNextStep, true)
  assert.equal(f.snapshot().tasks[0].supervision.lastCorrection.alert, null)
  t.mock.timers.tick(60_000)
  f.engine.observe({ agent: f.children[0], name: 'read', callId: 'read-after-steer', arguments: { file_path: 'result.txt' } },
    { isError: false, content: [{ type: 'text', text: 'new evidence' }] })
  t.mock.timers.tick(9 * 60_000)
  assert.equal((await f.execute('delegation_status', { taskId: 'a' })).task.supervision.steerPending, true)
  assert.equal(f.snapshot().tasks[0].supervision.notices.STEER_STALLED, undefined)
  assert.equal(f.parent.injected.length, 0)
})

test('an active tool and new read evidence do not trigger a no-new-evidence inquiry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const f = await fixture(); await f.plan([card('a', { writes: ['result.txt'] })]); await f.execute('delegation_run')
  const child = f.children[0]
  t.mock.timers.tick(9 * 60_000)
  assert.equal(f.engine.guardChild({ agent: child, name: 'pwsh', callId: 'long-tool' }), undefined)
  t.mock.timers.tick(2 * 60_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.snapshot().tasks[0].supervision.pending, null)
  f.engine.observe({ agent: child, name: 'pwsh', callId: 'long-tool', arguments: { command: 'long check' } },
    { isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: 'completed check' }] })
  for (let i = 0; i < 14; i++) {
    t.mock.timers.tick(60_000)
    f.engine.observe({ agent: child, name: 'read', callId: 'new-read-' + i,
      arguments: { file_path: 'reference.md', offset: i * 100 } }, { isError: false, content: [{ type: 'text', text: 'new slice ' + i }] })
  }
  await f.engine.history()
  assert.equal(f.snapshot().tasks[0].supervision.notices.NO_NEW_EVIDENCE, undefined)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.parent.injected.length, 0)
})

test('no activity is an advisory once, does not consume correction allowance and never becomes a timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const f = await fixture({ taskTimeoutMinutes: 1 }); await f.plan([card('a')]); await f.execute('delegation_run')
  t.mock.timers.tick(10 * 60_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.snapshot().tasks[0].supervision.pending?.code, 'NO_ACTIVITY')
  await f.engine.history()
  await f.execute('delegation_control', { taskId: 'a', action: 'steer', message: '工具仍在执行，继续等待结果。' })
  t.mock.timers.tick(30 * 60_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.snapshot().tasks[0].supervision.used, 0)
  assert.equal(f.parent.injected.length, 1)
  assert.equal(f.pending[0].receipt.disposeCount, undefined)
})


test('token usage is observed without imposing generation or cumulative token limits', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  assert.equal(f.calls[0].request.agentOptions.maxTokens, undefined)
  assert.doesNotMatch(f.calls[0].request.prompt[0].text, /40000|8192|32000/)
  const child = f.children[0]
  let sent = 0
  f.emit('llm/stream', { sessionId: child.id, provider: 'local', model: 'cheap' }, () => { sent++ })
  const event = { type: 'assistant/message', seq: 11, data: { usage: { inputTokens: 1000, cacheReadTokens: 99000, outputTokens: 50000 } } }
  f.emit('session/event', { id: child.id }, event)
  f.emit('session/event', { id: child.id }, event)
  await tick()
  const task = f.snapshot().tasks[0]
  assert.equal(task.supervision.metrics.requests, 1)
  assert.equal(task.supervision.metrics.contextTokens, 100000)
  assert.equal(task.supervision.metrics.outputTokens, 50000)
  assert.equal(task.supervision.pending, null)
  f.emit('llm/stream', { sessionId: child.id, provider: 'local', model: 'cheap' }, () => { sent++ })
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.pending[0].receipt.disposeCount, undefined)
  assert.equal(f.calls.length, 1)
  assert.equal(sent, 2)
  assert.equal(task.modelRoute.actual.model, 'cheap')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const archive = await f.engine.readArchive(f.snapshot().archive.id)
  assert.match(archive.markdown, /输出 Token：50000（仅统计，不设插件上限）/)
  assert.doesNotMatch(archive.markdown, /50000\/(?:null|undefined|40000)/)
})
test('a provider configured output allowance is preserved rather than reduced to 8192', async () => {
  const f = await fixture()
  f.ctx.llm.resolveCallConfig = async route => ({ config: { ...route, maxTokens: 32768 } })
  await f.plan([card('a')]); await f.execute('delegation_run')
  assert.equal(f.calls[0].request.agentOptions.maxTokens, 32768)
})
test('native output truncations continue the same child without using report recovery or starting a replacement', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  const child = f.children[0]
  for (let i = 0; i < 3; i++) {
    const stream = f.emit('llm/stream', { sessionId: child.id, provider: 'local', model: 'cheap' }, () => (async function* () {
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    })())
    for await (const chunk of stream) {}
    await f.endTurn(0)
  }
  assert.equal(f.snapshot().tasks[0].recovery.used, 0)
  assert.equal(child.injected.length, 3)
  assert.equal(f.calls.length, 1)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.pending[0].receipt.disposeCount, undefined)
  await f.cancel({ reason: '用户取消优先于输出续接' })
  const notices = child.injected.length
  await f.endTurn(0)
  assert.equal(child.injected.length, notices)
})
test('a committed report survives the native sticky max-tokens stop reason and remains subject to acceptance', async () => {
  const f = await fixture()
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'max-tokens', output: [] })
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})
test('the original coordinator can continue truncated output without consuming acceptance recovery', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  for (let i = 0; i < 3; i++) {
    const stream = f.emit('llm/stream', { sessionId: f.parent.id, provider: 'local', model: 'parent' }, () => (async function* () {
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    })())
    for await (const chunk of stream) {}
    await f.endTurn()
  }
  assert.equal(f.snapshot().recovery.used, 0)
  assert.equal(f.parent.injected.length, 3)
  assert.equal(f.calls.length, 0)
})

test('an unspecified reasoning effort accepts only the native recorded default and pins it for subsequent requests', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const child = f.children[0]
  child.session.requestHeader = () => ({ config: { provider: 'local', model: 'cheap', reasoningEffort: 'max' }, adapterDefaults: { reasoningEffort: true } })
  let sent = 0
  const request = { sessionId: child.id, provider: 'local', model: 'cheap', reasoningEffort: 'max' }
  f.emit('llm/stream', request, () => { sent++ })
  assert.equal(sent, 1)
  assert.equal(f.snapshot().tasks[0].modelRoute.resolved.reasoningEffort, 'max')
  assert.equal(f.snapshot().tasks[0].modelRoute.defaultSource, 'native-request-header')
  assert.throws(() => f.emit('llm/stream', { ...request, reasoningEffort: 'high' }, () => { sent++ }), /模型请求与任务配置不一致/)
  assert.equal(sent, 1)
  const explicit = await fixture({ models: { worker: { provider: 'local', model: 'cheap', reasoningEffort: 'high' }, reviewer: null } })
  await explicit.plan([card('b')]); await explicit.execute('delegation_run')
  explicit.children[0].session.requestHeader = child.session.requestHeader
  assert.throws(() => explicit.emit('llm/stream', { ...request, sessionId: explicit.children[0].id }, () => { sent++ }), /模型请求与任务配置不一致/)
  assert.equal(sent, 1)
})

test('a native default recorded without adapterDefaults does not block the first reviewer request', async () => {
  const f = await fixture(); await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const child = f.children[1]
  child.session.requestHeader = () => ({ config: { provider: 'local', model: 'parent', reasoningEffort: 'max' }, tools: [] })
  let sent = 0
  f.emit('llm/stream', { sessionId: child.id, provider: 'local', model: 'parent', reasoningEffort: 'max' }, () => { sent++ })
  assert.equal(sent, 1)
  assert.equal(f.snapshot().tasks[0].audit.modelRoute.defaultSource, 'native-request-header')
  assert.throws(() => f.emit('llm/stream', { sessionId: child.id, provider: 'local', model: 'wrong', reasoningEffort: 'max' }, () => { sent++ }), /模型请求与任务配置不一致/)
  assert.equal(sent, 1)
})

test('task cards reject missing live-tool required arguments before any worker is started', async () => {
  const f = await fixture()
  f.ctx.tools.schemas = () => [
    { name: 'read', parameters: { type: 'object', required: ['file_path'], properties: { file_path: { type: 'string' } } } },
    { name: 'glob', parameters: { type: 'object', required: ['pattern'], properties: { path: { type: 'string' }, pattern: { type: 'string' } } } },
  ]
  await assert.rejects(f.plan([card('a')]), /read.*file_path/)
  await assert.rejects(f.plan([card('a', { checks: [{ tool: 'glob', arguments: { path: '.' } }] })]), /glob.*pattern/)
  assert.equal(f.pending.length, 0)
  await f.plan([card('a', { checks: [{ tool: 'read', arguments: { file_path: 'result.txt' } }] })])
  await f.execute('delegation_run')
  assert.equal(f.pending.length, 1)
})

test('one plan validation response lists every independently fixable task and requirement error', async () => {
  const f = await fixture()
  const tooManyOutputs = Array.from({ length: 21 }, (_, index) => `output-${index}.txt`)
  const tasks = [
    card('outputs', { outputs: tooManyOutputs }),
    card('requirements', { criteria: ['资料检索', '真实改写'], requirementIds: ['R1'] }),
    card('evidence', {
      criteria: ['真实改写'], requirementIds: ['R2'],
      acceptance: [{ criterionId: 'C1', evidence: 'execution', checks: [0] }],
      checks: [{ tool: 'read', arguments: { path: 'result.txt' } }],
    }),
  ]
  await assert.rejects(f.execute('delegation_plan', {
    goal: '一次修正全部计划校验问题', decisionReason: '执行者实现，主控逐项验证。',
    requirements: [
      { id: 'R1', text: '资料检索', evidence: 'static' },
      { id: 'R2', text: '真实改写', evidence: 'static' },
    ],
    tasks,
  }), error => {
    const lines = error.message.match(/^\d+\. /gm) ?? []
    assert.ok(lines.length >= 3, error.message)
    assert.match(error.message, /tasks\[0\].*outputs.*最多 20 项/s)
    assert.match(error.message, /tasks\[1\].*requirementIds/s)
    assert.match(error.message, /tasks\[2\].*execution 实际执行证据/s)
    return true
  })
  assert.equal(f.snapshot(), undefined)
  assert.equal(f.pending.length, 0)
})

test('one invalid plan reports decision and all live check parameter errors without saving or dispatching', async () => {
  const f = await fixture()
  f.ctx.tools.schemas = () => [
    { name: 'read', parameters: { required: ['file_path'], properties: { file_path: { type: 'string' }, limit: { type: 'integer' } }, additionalProperties: false } },
    { name: 'pwsh', parameters: { required: ['description', 'command'], properties: { description: { type: 'string' }, command: { type: 'string' } } } },
  ]
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'implement', source: { kind: 'user' }, content: [{ type: 'text', text: '按讨论结果实施' }] } })
  const tasks = [card('research', { checks: [{ tool: 'read', arguments: { limit: 400 } }, { tool: 'pwsh', arguments: { command: 'node --version' } }] })]
  await assert.rejects(f.execute('delegation_plan', { goal: '按方案实施', relation: 'new', start: true, tasks }), error => {
    for (const field of ['decisionReason', 'file_path', 'description']) assert.ok(error.message.includes(field), error.message)
    return true
  })
  assert.equal(f.snapshot(), undefined)
  assert.equal(f.engine.decisionFor(f.parent.id), null)
  assert.equal(f.calls.length, 0)
  assert.equal(f.pending.length, 0)
  const fixed = await f.execute('delegation_plan', { goal: '按方案实施', relation: 'new', start: true,
    decisionReason: '研究任务独立执行，主控保留核对。', tasks: [card('research', { checks: [
      { tool: 'read', arguments: { file_path: 'result.txt', limit: 400 } },
      { tool: 'pwsh', arguments: { description: '查询 Node 版本', command: 'node --version' } },
    ] })] })
  assert.equal(fixed.plan.tasks[0].status, 'running')
  assert.equal(f.pending.length, 1)
})

test('managed runtime version inspection uses a fixed command and an expiring exact permit', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await f.plan([card('a', { writes: ['result.txt'] })]); await f.execute('delegation_run')
  const calls = []
  f.ctx.tools.execute = async exec => {
    calls.push(exec)
    assert.equal(f.engine.allowsVerification(exec), true)
    assert.equal(f.engine.allowsVerification({ ...exec, arguments: { ...exec.arguments, command: 'Remove-Item result.txt' } }), false)
    return { isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: 'node: v22' }] }
  }
  assert.match(f.engine.coordinatorWriteBlock({ agent: f.parent, name: 'pwsh', arguments: { command: 'node --version' } }), /runtime_versions/)
  const result = await f.execute('delegation_inspect', { operation: 'runtime_versions' })
  assert.equal(result.passed, true)
  assert.equal(calls.length, 1)
  assert.match(calls[0].arguments.command, /'node'.*'python'.*'docker'/)
  assert.match(calls[0].arguments.command, /Get-Command.*-CommandType Application/)
  assert.match(calls[0].arguments.command, /--version/)
  assert.doesNotMatch(calls[0].arguments.command, /docker ps|Invoke-Expression/)
  assert.equal(f.engine.allowsVerification(calls[0]), false)
  await assert.rejects(f.execute('delegation_inspect', { operation: 'runtime_versions', command: 'Remove-Item result.txt' }), /参数|命令/)
  await assert.rejects(f.execute('delegation_inspect', { operation: 'runtime_versions', runtime: 'custom-script' }), /参数|命令/)
  assert.equal(calls.length, 1)
})

test('supervision deduplicates errors, persists its correction cap and never restarts or releases a child twice', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  let call = 0
  const fail = () => f.engine.observe({ agent: f.children[0], name: 'grep', callId: 'missing-path-' + ++call },
    { isError: true, content: [{ type: 'text', text: 'search failed: packaged path is not a directory' }] })
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 8; i++) fail()
    await waitFor(() => f.parent.injected.filter(message => message.source.kind === 'delegation-supervision').length === round + 1)
    await f.execute('delegation_control', { taskId: 'a', action: 'steer', message: '使用已确认可用的读取入口，第 ' + (round + 1) + ' 次纠正。' })
    assert.equal(f.snapshot().tasks[0].supervision.used, round + 1)
  }
  for (let i = 0; i < 3; i++) fail()
  await waitFor(() => f.snapshot().tasks[0].status === 'blocked')
  assert.equal(f.snapshot().tasks[0].issue.code, 'SUPERVISION_EXHAUSTED')
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  assert.equal(f.pending.length, 1)
  await f.reload()
  assert.equal(f.snapshot().tasks[0].supervision.used, 2)
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('changed files break a repeated-failure streak and cancellation suppresses pending supervision', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const child = f.children[0], failure = { isError: false, value: { exitCode: 1 }, content: [{ type: 'text', text: 'one assertion failed' }] }
  let call = 0
  const fail = () => f.engine.observe({ agent: child, name: 'pwsh', callId: 'test-failed-' + ++call }, failure)
  fail(); fail()
  f.engine.observe({ agent: child, name: 'edit', callId: 'fix-applied' }, { isError: false, content: [] })
  fail(); fail()
  assert.equal(f.snapshot().tasks[0].supervision.pending, null)
  fail()
  await f.cancel()
  await tick()
  const notices = f.parent.injected.length
  fail(); await tick()
  assert.equal(f.parent.injected.length, notices)
  assert.equal(f.snapshot().tasks[0].status, 'cancelled')
  assert.equal(f.pending[0].receipt.disposeCount, 1)
})

test('crossing the request reminder keeps checkpoints, context and the same activation', async () => {
  const f = await fixture(); await f.plan([card('a')]); await f.execute('delegation_run')
  const child = f.children[0]
  f.engine.observe({ agent: child, name: 'read', callId: 'read-proof' }, { isError: false, content: [] })
  await f.checkpoint(0, { phase: 'investigation', summary: '已有调查结论，尚未实现。', nextStep: '按原方案继续。', evidence: ['read-proof'] })
  let sent = 0
  for (let i = 0; i < 81; i++) f.emit('llm/stream', { sessionId: child.id, provider: 'local', model: 'cheap' }, () => { sent++ })
  assert.equal(sent, 81)
  assert.equal(f.snapshot().tasks[0].supervision.checkpoint.summary, '已有调查结论，尚未实现。')
  assert.equal(f.pending[0].receipt.disposeCount, undefined)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  assert.equal(f.snapshot().activationBudget.used, 1)
  await f.complete(0, { stopReason: 'completed', output: [] })
  assert.equal(f.snapshot().tasks[0].status, 'review')
})


test('request counts never interrupt an admitted worker even when no activation slot remains', async () => {
  for (const maxActivations of [1, 3]) {
    const f = await fixture({ maxActivations })
    await f.plan([card('a')]); await f.execute('delegation_run')
    for (let i = 0; i < 100; i++) f.emit('llm/stream', { sessionId: f.children[0].id, provider: 'local', model: 'cheap' }, () => {})
    assert.equal(f.snapshot().tasks[0].status, 'running')
    assert.equal(f.calls.length, 1)
    assert.equal(f.snapshot().activationBudget.used, 1)
    assert.equal(f.parent.injected.length, 0)
  }
})


test('a historical budget block stays recorded and is not automatically relaunched', async () => {
  const f = await fixture({ maxActivations: 3 })
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    const task = stored.plans[0].tasks[0]
    task.status = 'blocked'
    delete task.recovered
    task.issue = { code: 'EXECUTION_BUDGET_EXHAUSTED', retryable: false, message: '旧版本达到模型预算' }
    task.error = task.issue.message
    delete task.continuation
    task.supervision.lastProgressAt = task.supervision.startedAt + 1
    task.supervision.metrics = { requests: 80, inputTokens: 1000, outputTokens: 40000, contextTokens: 1000 }
    await writeFile(file, JSON.stringify(stored))
  })
  const result = await f.execute('delegation_run')
  assert.equal(result.plan.status, 'blocked')
  assert.equal(f.calls.length, 1)
  assert.equal(f.snapshot().tasks[0].attempts, 1)
  assert.equal(f.snapshot().tasks[0].issue.code, 'EXECUTION_BUDGET_EXHAUSTED')
})

test('elapsed reminders never interrupt a report being confirmed in the real result pipeline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await fixture({ taskTimeoutMinutes: 1, autoConclude: true, beforeResult: async exec => {
    if (exec.name === 'delegation_report') { entered.resolve(); await release.promise }
  } })
  await f.plan([card('a')]); await f.execute('delegation_run')
  const reporting = f.report(0, { status: 'DONE', summary: '实际测试已有结果', report: '原始产物与测试结果均已记录，等待主控验收。' })
  await entered.promise
  t.mock.timers.tick(60_000)
  assert.equal(f.pending[0].receipt.disposed, undefined)
  release.resolve(); await reporting
  for (let i = 0; i < 100 && f.snapshot().tasks[0].status === 'running'; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().tasks[0].execution.commitState, 'committed')
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  assert.equal(f.snapshot().completion, null)
})

test('elapsed reminders preserve the worker until explicit cancellation cleans it once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const f = await fixture({ taskTimeoutMinutes: 1 })
  await f.plan([card('a')]); await f.execute('delegation_run')
  t.mock.timers.tick(60_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.pending[0].receipt.disposed, undefined)
  await f.cancel({ reason: '用户明确取消' })
  assert.equal(f.pending[0].receipt.disposeCount, 1)
  assert.equal(f.calls.length, 1)
})

test('managed workers hide ordinary messaging while retaining checkpoint and report tools', async () => {
  const f = await fixture({ scopedTools: true, autoConclude: true })
  await f.plan([card('a')]); await f.execute('delegation_run')
  const child = f.children[0], restrictions = []
  child.ctx.tools.restrict = ({ deny }) => { restrictions.push([...deny]); return () => {} }
  f.ctx.tools.view = () => ({ restrictableNames: ['read', 'send_message', 'delegation_checkpoint', 'delegation_report', 'delegation_plan'] })
  f.engine.refreshCoordinationTools(child)
  assert.equal(restrictions.length, 1)
  assert.ok(restrictions[0].includes('send_message'), 'a messaging tool that is always rejected must not be offered to a managed worker')
  assert.ok(!restrictions[0].includes('delegation_checkpoint'))
  assert.ok(!restrictions[0].includes('delegation_report'))
  f.engine.observe({ agent: child, name: 'read', callId: 'worker-current-proof' }, { isError: false, content: [] })
  await f.checkpoint(0, { phase: 'investigation', summary: '已确认补充要求，沿原范围继续。', nextStep: '完成指定产物并提交报告。', evidence: ['worker-current-proof'] })
  assert.equal(f.snapshot().tasks[0].supervision.checkpoint.summary, '已确认补充要求，沿原范围继续。')
  await f.report(0, { status: 'DONE', summary: '已完成指定任务', report: '产物与实际检查结果已记录，等待主控验收。' })
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
})

test('unmanaged child messaging remains visible and is not blocked by managed reporting rules', async () => {
  const f = await fixture({ scopedTools: true }), restrictions = []
  const child = { id: 'native-unmanaged-child', session: { header: { origin: 'subagent', parentSession: f.parent.id } },
    ctx: { tools: { restrict({ deny }) { restrictions.push([...deny]); return () => {} } } } }
  f.ctx.tools.view = () => ({ restrictableNames: ['read', 'send_message', 'delegation_checkpoint', 'delegation_report'] })
  f.engine.refreshCoordinationTools(child)
  assert.deepEqual(restrictions, [])
  assert.equal(f.engine.guardChild({ agent: child, name: 'send_message' }), undefined)
})

test('coordinator executes declared independent writes with a single expiring native permit', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await f.plan([card('docs', { writes: ['docs/result.md'] })]); await f.execute('delegation_run')
  const calls = []
  f.ctx.tools.execute = async exec => { calls.push(exec); assert.equal(f.engine.allowsVerification(exec), true)
    return { isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: 'app created' }] } }
  const args = { tool: 'pwsh', arguments: { command: 'create app', description: '搭建独立应用', workdir: f.directory }, writes: ['app'] }
  const result = await f.execute('delegation_execute', args)
  assert.equal(result.passed, true)
  assert.deepEqual(result.writes, [path.join(f.directory, 'app')])
  assert.equal(calls.length, 1)
  assert.equal(f.engine.allowsVerification(calls[0]), false)
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.pending.length, 1)
  assert.match(f.engine.coordinatorWriteBlock({ agent: f.parent, name: 'pwsh', arguments: args.arguments }), /未执行/)
  for (const writes of [['docs'], ['docs/result.md'], ['.']]) await assert.rejects(f.execute('delegation_execute', { ...args, writes }), /重叠/)
  await assert.rejects(f.execute('delegation_execute', { ...args, writes: [] }), /范围|路径/)
  await assert.rejects(f.execute('delegation_execute', args, f.children[0]), /子 Agent|主控/)
  assert.equal(calls.length, 1)
})

test('coordinator and worker file tools enforce protected paths for every edit target', async () => {
  const f = await fixture()
  f.parent.session.header.cwd = f.directory
  const protectedDir = path.join(f.directory, 'task files')
  await mkdir(protectedDir)
  await symlink(protectedDir, path.join(f.directory, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  await f.plan([card('editing', { writes: ['task files/{result,summary}.md'] }), card('reading')])
  await f.execute('delegation_run')
  const check = (name, args) => f.engine.coordinatorWriteBlock({ agent: f.parent, name, arguments: args })
  assert.match(check('edit', { file_path: 'alias/result.md' }), /重叠/)
  if (process.platform === 'win32') {
    assert.match(check('edit', { file_path: path.toNamespacedPath(path.join(protectedDir, 'result.md')) }), /重叠/)
  }
  assert.match(check('apply_patch', { patch: '*** Begin Patch\n*** Update File: unrelated.txt\n*** Move to: alias/result.md\n*** End Patch' }), /重叠/)
  assert.match(check('multi_edit', { edits: [{ file_path: 'unrelated.txt' }, { file_path: 'alias/summary.md' }] }), /重叠/)
  assert.match(check('apply_patch', {}), /确认.*路径/)
  assert.equal(check('edit', { file_path: 'unrelated.txt' }), undefined)
  const child = (index, name, args) => f.engine.guardChild({ agent: f.children[index], name, arguments: args })
  assert.equal(child(0, 'write', { file_path: 'alias/result.md' }), undefined)
  assert.match(child(0, 'write', { file_path: 'task files/unrelated.md' }), /写入范围/)
  assert.match(child(1, 'write', { file_path: 'unrelated.txt' }), /写入范围/)
  assert.match(child(1, 'pwsh', { command: 'Get-Location' }), /只读/)
  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'independent-input', source: { kind: 'user' },
    content: [{ type: 'text', text: '处理另一项需求' }] } })
  await f.execute('delegation_decide', { relation: 'new', messageId: 'independent-input', mode: 'direct', reason: '另一个独立需求。' })
  assert.match(check('pwsh', { command: 'Get-Location' }), /原计划|普通 Shell/)
})

test('coordinator declared writes reject junction aliases of protected files', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  const docs = path.join(f.directory, 'docs'), alias = path.join(f.directory, 'app')
  await mkdir(docs); await symlink(docs, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await f.plan([card('docs', { writes: ['docs/result.md'] })])
  await assert.rejects(f.execute('delegation_execute', { tool: 'pwsh', writes: ['app'], arguments: { command: 'create app', workdir: f.directory } }), /重叠/)
})

test('strict rejects coordinator commands after delegation and classification while fixed preserves independent work', async () => {
  for (const mode of ['strict', 'fixed']) {
    const f = await fixture({ mode }); f.parent.session.header.cwd = f.directory
    await f.plan([card('docs', { writes: ['docs/result.md'] })])
    let calls = 0
    f.ctx.tools.execute = async () => { calls++; return { isError: false, value: { exitCode: 0 }, content: [] } }
    const args = { tool: 'pwsh', writes: ['app'], arguments: { command: 'create app', workdir: f.directory } }
    if (mode === 'strict') await assert.rejects(f.execute('delegation_execute', args), /严格模式/)
    else assert.equal((await f.execute('delegation_execute', args)).passed, true, 'fixed permits disjoint coordinator work')
    const message = { id: 'pending-local-' + mode, source: { kind: 'user' }, content: [{ type: 'text', text: '请把新增设计材料一并考虑。' }] }
    f.emit('session/event', f.parent, { type: 'user/message', data: message })
    assert.equal(f.engine.decisionCurrent(f.parent.id), false)
    await assert.rejects(f.execute('delegation_execute', args), /严格模式|关联|判断/)
    assert.equal(calls, mode === 'strict' ? 0 : 1, 'unclassified messages must not reach the native shell')
    await f.execute('delegation_decide', { relation: 'continue', messageId: message.id })
    if (mode === 'strict') await assert.rejects(f.execute('delegation_execute', args), /严格模式/)
    else assert.equal((await f.execute('delegation_execute', args)).passed, true, 'fixed restores independent work after classification')
    assert.equal(calls, mode === 'strict' ? 0 : 2)
  }
})

test('coordinator local commands serialize and cancellation aborts the native invocation', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await f.plan([card('docs', { writes: ['docs/result.md'] })]); await f.execute('delegation_run')
  const entered = Promise.withResolvers()
  f.ctx.tools.execute = async exec => { entered.resolve(exec); await new Promise(resolve => exec.signal.addEventListener('abort', resolve, { once: true }))
    return { isError: false, value: { exitCode: 0 }, content: [] } }
  const args = { tool: 'pwsh', writes: ['app'], arguments: { command: 'create app', workdir: f.directory } }
  const operation = f.execute('delegation_execute', args)
  const failed = assert.rejects(operation, /取消|中止/)
  const invocation = await entered.promise
  await assert.rejects(f.execute('delegation_execute', args), /正在执行/)
  await f.cancel()
  await failed
  assert.equal(invocation.signal.aborted, true)
  assert.equal(f.engine.allowsVerification(invocation), false)
})

test('coordinator local commands prevent acceptance from finishing before the command settles', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await f.plan([card('docs', { writes: ['docs/result.md'] })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'docs' })
  const gate = Promise.withResolvers(), entered = Promise.withResolvers()
  f.ctx.tools.execute = async () => { entered.resolve(); await gate.promise; return { isError: false, value: { exitCode: 0 }, content: [] } }
  const operation = f.execute('delegation_execute', { tool: 'pwsh', writes: ['app'], arguments: { command: 'create app', workdir: f.directory } })
  await entered.promise
  await assert.rejects(f.execute('delegation_review', { taskId: 'docs', verdict: 'accept', findings: [{ criterion: 0, finding: '符合要求', evidence: [proof.results[0].ref] }] }), /主控.*命令|命令.*执行/)
  assert.equal(f.snapshot().completion, null)
  gate.resolve(); assert.equal((await operation).passed, true)
})

test('legacy managed workers retain their original native messaging contract', async () => {
  const f = await fixture({ scopedTools: true })
  await f.plan([card('legacy')])
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    stored.plans[0].protocolVersion = 1
    stored.plans[0].tasks[0].protocolVersion = 1
    await writeFile(file, JSON.stringify(stored))
  })
  await f.execute('delegation_run')
  const child = f.children[0], restrictions = []
  child.ctx.tools.restrict = ({ deny }) => { restrictions.push([...deny]); return () => {} }
  f.ctx.tools.view = () => ({ restrictableNames: ['read', 'send_message', 'delegation_checkpoint', 'delegation_report'] })
  f.engine.refreshCoordinationTools(child)
  assert.ok(restrictions.every(names => !names.includes('send_message')))
  assert.equal(f.engine.guardCoordination({ agent: child, name: 'send_message', arguments: { target: 'parent' } }), undefined)
  assert.equal(f.engine.guardChild({ agent: child, name: 'send_message' }), undefined)
})

test('partial criterion findings cannot become accepted even with successful tool evidence', async () => {
  const f = await fixture(); await f.plan([card('partial')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'partial' })
  await assert.rejects(f.execute('delegation_review', { taskId: 'partial', verdict: 'accept', findings: [{
    criterionId: 'C1', status: 'partial', finding: '仅完成部分要求，实际业务仍未验证', evidence: [proof.results[0].ref],
  }] }), /status|未通过|部分|验收结论/)
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().completion, null)
})

test('verification evidence identifies static reads and actual command execution separately', async () => {
  const f = await fixture(); await f.plan([card('typed', { checks: [
    { tool: 'read', arguments: { path: 'result.txt' } },
    { tool: 'pwsh', arguments: { command: 'node --test' } },
  ] })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'typed' })
  assert.equal(proof.results[0].evidenceKind, 'static')
  assert.equal(proof.results[1].evidenceKind, 'execution')
})

test('a promoted build stays in progress, then settles the original check without another launch', async () => {
  const f = await fixture()
  f.parent.session.header.cwd = f.directory
  await writeFile(path.join(f.directory, 'result.txt'), 'deliverable')
  await f.plan([card('build', { checks: [
    { tool: 'pwsh', arguments: { command: 'mock build' } },
    { tool: 'read', arguments: { path: 'result.txt' } },
  ] })])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const execute = f.ctx.tools.execute
  let launches = 0, registration
  f.ctx.tools.execute = async exec => {
    if (exec.name !== 'pwsh') return execute(exec)
    assert.ok(f.engine.allowsVerification(exec))
    launches++
    registration = { jobId: 'pwsh-build', owner: f.parent.id, kind: 'pwsh', toolCall: { callId: exec.callId } }
    f.emit('session/event', f.parent, { type: 'job/registered', data: registration })
    return { isError: false, value: { kind: 'promoted', jobId: registration.jobId, output: 'building' } }
  }
  const pending = await f.execute('delegation_verify', { taskId: 'build', checkIndex: 0 })
  assert.equal(pending.passed, null)
  assert.equal(pending.status, 'running')
  assert.equal(f.snapshot().nextAction.type, 'wait')
  assert.equal((await f.execute('delegation_verify', { taskId: 'build' })).results[0].callId, pending.callId)
  const waiting = f.execute('delegation_wait')
  await tick()
  const terminal = { ...registration, status: 'completed', detail: 'exit code: 0', producerReported: true, finishedAt: Date.now() }
  await f.emit('session/event', f.parent, { type: 'job/settled', data: { ...terminal, toolCall: { callId: 'unrelated' } } })
  assert.equal(f.snapshot().tasks[0].checks[0].result, null)
  await f.emit('session/event', f.parent, { type: 'job/settled', data: terminal })
  await f.emit('session/event', f.parent, { type: 'job/settled', data: terminal })
  assert.equal((await waiting).notifications.length, 1)
  assert.equal(f.snapshot().tasks[0].checks[0].result.callId, pending.callId)
  assert.equal(f.snapshot().tasks[0].checks[0].result.passed, true)
  const resumed = await f.execute('delegation_verify', { taskId: 'build' })
  assert.deepEqual(resumed.results.map(result => result.checkIndex), [1])
  assert.equal(launches, 1)
})

test('reload recovers a known background command and keeps a missing terminal result interrupted', async () => {
  for (const exitCode of [0, 3, null]) {
    const f = await fixture()
    f.parent.session.header.cwd = f.directory
    await writeFile(path.join(f.directory, 'result.txt'), 'declared deliverable')
    await f.plan([card('build', { checks: [{ tool: 'pwsh', arguments: { command: 'mock build' } }] })])
    await f.execute('delegation_run')
    await f.complete(0, { stopReason: 'completed', output: [] })
    const jobId = 'reload-proof'
    let calls = 0
    f.ctx.tools.execute = async () => { calls++; return { isError: false, value: { kind: 'background', jobId } } }
    const pending = await f.execute('delegation_verify', { taskId: 'build', checkIndex: 0 })
    const data = { jobId, owner: f.parent.id, kind: 'pwsh', toolCall: { callId: pending.callId } }
    if (exitCode !== null) f.parent.session.append('job/settled', { ...data, status: 'completed', detail: `exit code: ${exitCode}`, producerReported: true })
    await f.reload()
    const result = f.snapshot().tasks[0].checks[0].result
    assert.equal(result.callId, pending.callId)
    assert.equal(result.status, exitCode === null ? 'interrupted' : exitCode === 0 ? 'passed' : 'failed')
    assert.equal(result.exitCode, exitCode)
    assert.equal(result.passed, exitCode === 0)
    assert.equal(calls, 1)
    assert.equal(f.pending.length, 1)
    if (exitCode === null) {
      assert.equal(f.snapshot().nextAction.type, 'handle_failure')
      await assert.rejects(f.execute('delegation_verify', { taskId: 'build' }), /checkIndex/)
      assert.equal(calls, 1, 'the interrupted check requires an explicit retry')
    }
  }
})

test('a job still running after reload cannot verify a changed deliverable on settlement', async () => {
  const f = await fixture()
  f.parent.session.header.cwd = f.directory
  const output = path.join(f.directory, 'result.txt')
  await writeFile(output, 'before the build')
  await f.plan([card('build', { checks: [{ tool: 'pwsh', arguments: { command: 'mock build' } }] })])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const jobId = 'running-on-reload'
  f.ctx.tools.execute = async () => ({ isError: false, value: { kind: 'background', jobId } })
  const pending = await f.execute('delegation_verify', { taskId: 'build', checkIndex: 0 })
  const data = { jobId, owner: f.parent.id, kind: 'pwsh', toolCall: { callId: pending.callId } }
  f.ctx.jobs = { get: () => ({ ...data, status: 'running' }) }
  await f.reload()
  assert.equal(f.snapshot().tasks[0].checks[0].command.jobId, jobId)
  await writeFile(output, 'changed after reload')
  await f.emit('session/event', f.parent, { type: 'job/settled', data: { ...data, status: 'completed', detail: 'exit code: 0', producerReported: true } })
  const result = f.snapshot().tasks[0].checks[0].result
  assert.equal(result.status, 'interrupted')
  assert.equal(result.passed, false)
  assert.equal(result.exitCode, 0)
  assert.equal(f.snapshot().nextAction.type, 'handle_failure')
  assert.equal(await readFile(output, 'utf8'), 'changed after reload')
})

test('a background coordinator command holds its slot until the confirmed cancellation settles', async t => {
  for (const producerReported of [true, false]) await t.test(producerReported ? 'process exited' : 'exit unconfirmed', async () => {
    const f = await fixture()
    f.parent.session.header.cwd = f.directory
    await f.plan([card('a')])
    const calls = []
    let data, status = 'running'
    f.ctx.jobs = {
      get(jobId, owner) { assert.equal(jobId, data.jobId); assert.equal(owner, f.parent.id); return { ...data, status } },
      kill(jobId, owner) { calls.push([jobId, owner]); status = 'stopping'; return 'requested' },
    }
    f.ctx.tools.execute = async exec => {
      assert.equal(exec.arguments.run_in_background, true)
      data = { jobId: 'coordinator-job', owner: f.parent.id, kind: 'pwsh', toolCall: { callId: exec.callId } }
      return { isError: false, value: { kind: 'background', jobId: data.jobId } }
    }
    const args = { tool: 'pwsh', writes: ['app'], arguments: { command: 'mock build', workdir: f.directory, run_in_background: true } }
    const pending = await f.execute('delegation_execute', args)
    assert.equal(pending.status, 'running')
    await assert.rejects(f.execute('delegation_execute', args), /主控命令正在执行/)
    const stopped = await f.cancel()
    assert.deepEqual(calls, [[data.jobId, f.parent.id]])
    assert.equal(stopped.completion.cleanup.status, 'pending')
    assert.equal(f.snapshot().coordinatorCommand.status, 'stopping')
    await f.emit('session/event', f.parent, { type: 'job/settled', data: { ...data, status: producerReported ? 'killed' : 'failed', producerReported } })
    const cleanup = producerReported ? 'completed' : 'failed'
    assert.equal(f.snapshot().cancellation.cleanup.status, cleanup)
    assert.equal(f.snapshot().completion.cleanup.status, cleanup)
    assert.equal(f.snapshot().coordinatorCommand.status, producerReported ? 'cancelled' : 'stopping')
  })
})

test('changing a verified output invalidates acceptance without restarting the worker', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await writeFile(path.join(f.directory, 'result.txt'), 'verified version')
  await f.plan([card('changed')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'changed' })
  await writeFile(path.join(f.directory, 'result.txt'), 'changed after verification')
  await assert.rejects(f.execute('delegation_review', { taskId: 'changed', verdict: 'accept', findings: [{
    criterionId: 'C1', finding: '旧验证不再覆盖当前产物', evidence: [proof.results[0].ref],
  }] }), /产物.*变化|变化.*产物|重新验证/)
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().completion, null)
  const fresh = await f.execute('delegation_verify', { taskId: 'changed' })
  await f.execute('delegation_review', { taskId: 'changed', verdict: 'accept', findings: [{
    criterionId: 'C1', finding: '当前产物已重新核对', evidence: [fresh.results[0].ref],
  }] })
  assert.equal(f.snapshot().tasks[0].status, 'accepted')
  assert.equal(f.pending.length, 1)
})

test('criterion acceptance requires every bound check and actual execution evidence', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await writeFile(path.join(f.directory, 'result.txt'), 'verified output')
  await f.plan([card('bound', { checks: [
    { tool: 'read', arguments: { path: 'result.txt' } },
    { tool: 'pwsh', arguments: { command: 'node --test' } },
  ], acceptance: [{ criterionId: 'C1', evidence: 'execution', checks: [0, 1] }] })])
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'bound' })
  const finding = { criterionId: 'C1', status: 'pass', finding: '按约定验证', evidence: [proof.results[0].ref] }
  await assert.rejects(f.execute('delegation_review', { taskId: 'bound', verdict: 'accept', findings: [finding] }), /绑定|execution|实际执行/)
  await f.execute('delegation_review', { taskId: 'bound', verdict: 'accept', findings: [{
    ...finding, evidence: proof.results.map(item => item.ref),
  }] })
  assert.equal(f.snapshot().tasks[0].status, 'accepted')
})

test('artifact freshness checks keep concurrent acceptance from replacing the same pending review', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  const output = path.join(f.directory, 'result.txt')
  await writeFile(output, 'verified output')
  await f.plan([card('locked')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'locked' })
  const args = { taskId: 'locked', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '当前版本符合要求', evidence: [proof.results[0].ref] }] }
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), original = fs.promises.open
  fs.promises.open = async (file, ...rest) => {
    if (String(file) === output && rest[0] === 'r') { entered.resolve(); await release.promise }
    return original(file, ...rest)
  }
  syncBuiltinESMExports()
  try {
    const first = f.execute('delegation_review', args)
    await entered.promise
    const duplicate = assert.rejects(f.execute('delegation_review', args), /正在|重复|等待/)
    release.resolve()
    await first; await duplicate
    assert.equal(f.snapshot().tasks[0].status, 'accepted')
  } finally { release.resolve(); fs.promises.open = original; syncBuiltinESMExports() }
})

test('another task cannot assume an unconfirmed acceptance has passed', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await fixture({ async beforeResult(exec) {
    if (exec.name === 'delegation_review' && exec.arguments.taskId === 'first') {
      entered.resolve()
      await release.promise
    }
  } })
  f.parent.session.header.cwd = f.directory
  const output = path.join(f.directory, 'result.txt')
  await writeFile(output, 'verified')
  await f.plan([card('first'), card('second')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.complete(1, { stopReason: 'completed', output: [] })
  const args = async taskId => ({ taskId, verdict: 'accept', findings: [{ criterionId: 'C1', finding: '验证通过',
    evidence: [(await f.execute('delegation_verify', { taskId })).results[0].ref] }] })
  const firstArgs = await args('first'), secondArgs = await args('second')
  const first = f.execute('delegation_review', firstArgs)
  await entered.promise
  try {
    await assert.rejects(f.execute('delegation_review', secondArgs), /验收.*确认/)
    await writeFile(output, 'modified')
  } finally { release.resolve(); await first }
  assert.equal(f.snapshot().completion, null)
  assert.deepEqual(f.snapshot().tasks.map(task => task.status), ['review', 'review'])
})

test('a blocked acceptance write in one session does not hold unrelated tool calls', async () => {
  const f = await fixture()
  const other = { ...f.parent, id: 'other-coordinator', injected: [] }
  const get = f.ctx.get.bind(f.ctx)
  f.ctx.get = name => name === 'agents' ? { get: id => id === other.id ? other : get(name).get(id), list: () => [...get(name).list(), other] } : get(name)
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  await waitFor(() => f.snapshot().tasks[0].resultNotification?.status === 'delivered')
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), original = fs.promises.writeFile
  fs.promises.writeFile = async (file, content, ...rest) => {
    if (file.startsWith(f.file + '.') && JSON.parse(content).plans[0]?.tasks[0].status === 'accepted') {
      entered.resolve()
      await release.promise
      throw new Error('isolated acceptance write failure')
    }
    return original(file, content, ...rest)
  }
  syncBuiltinESMExports()
  const accepting = assert.rejects(f.execute('delegation_review', { taskId: 'a', verdict: 'accept',
    findings: [{ criterionId: 'C1', finding: '实际结果已核对', evidence: [proof.results[0].ref] }] }), /isolated acceptance write failure/)
  let timer
  try {
    await entered.promise
    const result = await Promise.race([f.execute('delegation_models', {}, other),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('unrelated tool waited for another session')), 1000) })])
    assert.equal(result.passed, true)
  } finally {
    release.resolve(); clearTimeout(timer)
    try { await accepting } finally { fs.promises.writeFile = original; syncBuiltinESMExports() }
  }
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().completion, null)
})

test('an output changed during acceptance confirmation cannot publish a completed receipt', async () => {
  let changed = false
  const f = await fixture({ async beforeResult(exec) {
    if (exec.name === 'delegation_review' && !changed) {
      changed = true
      await writeFile(path.join(f.directory, 'result.txt'), 'changed before commit')
    }
  } })
  f.parent.session.header.cwd = f.directory
  await writeFile(path.join(f.directory, 'result.txt'), 'verified output')
  await f.plan([card('late-change')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'late-change' })
  await f.execute('delegation_review', { taskId: 'late-change', verdict: 'accept', findings: [{
    criterionId: 'C1', finding: '核对验证时的产物', evidence: [proof.results[0].ref],
  }] })
  assert.equal(f.snapshot().tasks[0].status, 'review')
  assert.equal(f.snapshot().tasks[0].pendingAcceptance, undefined)
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.engine.storageError, null)
})

test('final requirement coverage cannot verify an earlier accepted output that has since changed', async () => {
  const f = await fixture()
  await writeFile(path.join(f.directory, 'article.txt'), 'verified article')
  await writeFile(path.join(f.directory, 'guide.txt'), 'verified guide')
  await f.execute('delegation_plan', { directory: f.directory, goal: '交付正文和说明', decisionReason: '两份文件分别核对并验收。',
    requirements: [{ id: 'R1', text: '正文内容正确', evidence: 'static' }, { id: 'R2', text: '使用说明正确', evidence: 'static' }],
    tasks: [card('article', { outputs: ['article.txt'], criteria: ['正文内容正确'], requirementIds: ['R1'],
      checks: [{ tool: 'read', arguments: { path: 'article.txt' } }] }),
    card('guide', { outputs: ['guide.txt'], criteria: ['使用说明正确'], requirementIds: ['R2'],
      checks: [{ tool: 'read', arguments: { path: 'guide.txt' } }] })],
  })
  await f.execute('delegation_run'); await f.complete(0, { stopReason: 'completed', output: [] })
  const first = await f.execute('delegation_verify', { taskId: 'article' })
  await f.execute('delegation_review', { taskId: 'article', verdict: 'accept', findings: [{
    criterionId: 'C1', status: 'pass', finding: '正文当前版本已核对', evidence: [first.results[0].ref],
  }] })
  assert.equal(f.snapshot().tasks[0].status, 'accepted')
  await writeFile(path.join(f.directory, 'article.txt'), 'changed after its task was accepted')
  await f.complete(1, { stopReason: 'completed', output: [] })
  const second = await f.execute('delegation_verify', { taskId: 'guide' })
  let acceptanceError
  try {
    await f.execute('delegation_review', { taskId: 'guide', verdict: 'accept', findings: [{
      criterionId: 'C1', status: 'pass', finding: '说明当前版本已核对', evidence: [second.results[0].ref],
    }] })
  } catch (error) { acceptanceError = error }
  if (acceptanceError) assert.match(acceptanceError.message, /产物.*变化|重新验证|证据.*失效/)
  const final = f.snapshot()
  assert.notEqual(final.coverage.status, 'verified', 'earlier accepted evidence must still match the final delivered files')
  assert.notEqual(final.completion?.coverage.status, 'verified')
  assert.equal(final.tasks[0].status, 'review')
  const refreshed = await f.execute('delegation_verify', { taskId: 'article' })
  await f.execute('delegation_review', { taskId: 'article', verdict: 'accept', findings: [{
    criterionId: 'C1', status: 'pass', finding: '已重新核对当前正文', evidence: [refreshed.results[0].ref],
  }] })
  await f.execute('delegation_review', { taskId: 'guide', verdict: 'accept', findings: [{
    criterionId: 'C1', status: 'pass', finding: '说明版本保持有效', evidence: [second.results[0].ref],
  }] })
  assert.equal(f.snapshot().completion.coverage.status, 'verified')
  assert.equal(f.pending.length, 2, 'refreshing evidence must not create another executor')
})

test('default acceptance hands control back to coordinator without concluding turn and anchors delivery to final reply', async () => {
  const f = await fixture({ autoConclude: true, async beforeResult(exec) {
    if (exec.name === 'delegation_review') {
      exec.agent.session.append('assistant/message', { turn: 1, step: 1,
        message: { id: 'review-step', role: 'assistant', source: { kind: 'model', provider: 'local', model: 'parent' },
          content: [{ type: 'text', text: '正在核对取证结果。' }, { type: 'tool-call', id: exec.callId, name: exec.name, arguments: JSON.stringify(exec.arguments) }] } })
      exec.agent.session.append('tool/call', { turn: 1, step: 1, callId: exec.callId, name: exec.name, arguments: JSON.stringify(exec.arguments) })
    }
  } })
  await f.plan([card('research')])
  await f.execute('delegation_run')
  await f.report(0, { status: 'DONE', summary: '调研完成', report: '已产出规则草稿' })
  await waitFor(() => f.snapshot().tasks[0].status === 'review')
  const proof = await f.execute('delegation_verify', { taskId: 'research' })
  const res = await f.execute('delegation_review', {
    taskId: 'research',
    verdict: 'accept',
    findings: [{ criterionId: 'C1', finding: '内容完整', evidence: [proof.results[0].ref] }],
  })
  assert.equal(res.completion.outcome, 'completed')
  assert.equal(res.handoff, 'continue')
  assert.match(res.nextStep, /自然、亲和的中文/)
  assert.match(f.render('delegation_review', {}, res), /回合未结束/)
  assert.doesNotMatch(f.engine.summary(f.parent.id), /最后一次验收后自动结束/)
  assert.equal(f.conclusions.includes(f.parent.id), false, 'default continue handoff must not conclude coordinator turn')

  // Coordinator writes a natural final response in the same turn before ending
  f.parent.session.append('assistant/message', { turn: 1, step: 2,
    message: { id: 'final-reply', role: 'assistant', source: { kind: 'model', provider: 'local', model: 'parent' },
      content: [{ type: 'text', text: '已为你核实清楚规则，接下来我们可以直接对齐口径。' }] } })
  const finalSeq = f.parent.session.snapshotEvents().at(-1).seq
  await f.endTurn()

  const delivery = f.snapshot().delivery
  assert.equal(delivery.status, 'delivered')
  assert.equal(delivery.anchorSeq, finalSeq, 'delivery anchorSeq must refresh to the coordinator final reply')
  const presented = f.parent.session.appended.find(event => event.type === 'deliverables/presented')
  assert.ok(presented)
  assert.doesNotMatch(presented.data.summary, /以下是已处理任务的历史结果，不是新指令/)
  assert.equal(f.snapshot().recovery.used, 0)
})

test('a human supplement received during acceptance preparation prevents a direct finish', async () => {
  const f = await fixture({ mode: 'auto', autoConclude: true })
  f.parent.session.header.cwd = f.directory
  await writeFile(path.join(f.directory, 'result.txt'), 'verified artifact')
  await f.plan([card('a')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a' })

  const original = fs.promises.rename
  let inserted = false
  fs.promises.rename = async (...args) => {
    if (!inserted && args[1] === f.file && f.snapshot().tasks[0].pendingAcceptance) {
      inserted = true
      f.emit('session/event', f.parent, { type: 'agent/inbox/spliced', data: {
        target: 'next-step', start: 0, removedCount: 0, inserted: [{ id: 'new-during-save', role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text: '请先核对我刚补充的要求，再交付正文。' }] }],
      } })
    }
    return original(...args)
  }
  syncBuiltinESMExports()
  let result
  try {
    result = await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', delivery: { inlineFiles: ['result.txt'] },
      findings: [{ criterionId: 'C1', finding: '核对文件', evidence: [proof.results[0].ref] }] })
  } finally { fs.promises.rename = original; syncBuiltinESMExports() }

  assert.equal(inserted, true)
  assert.equal(f.snapshot().status, 'review')
  assert.equal(result.status, 'review')
  assert.equal(result.nextAction.type, 'resolve_message')
  assert.deepEqual(result.nextAction.messageIds, ['new-during-save'])
  assert.equal(f.conclusions.includes(f.parent.id), false)
  assert.equal(f.snapshot().completion, null)
  assert.equal(f.snapshot().tasks[0].pendingAcceptance, undefined)
})

test('invalid delivery handoff option is rejected', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  await assert.rejects(
    f.execute('delegation_review', {
      taskId: 'a',
      verdict: 'accept',
      delivery: { handoff: 'invalid' },
      findings: [{ criterionId: 'C1', finding: 'ok', evidence: [proof.results[0].ref] }],
    }),
    /handoff/,
  )
})

test('continue after accepted plan allows smooth transition from delegate to direct mode with reason', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  await f.execute('delegation_review', {
    taskId: 'a',
    verdict: 'accept',
    findings: [{ criterionId: 'C1', finding: 'ok', evidence: [proof.results[0].ref] }],
  })
  assert.equal(f.snapshot().status, 'accepted')

  f.emit('session/event', f.parent, { type: 'user/message', data: { id: 'follow-continue', source: { kind: 'user' }, content: '没问题，继续' } })
  await f.execute('delegation_decide', {
    messageId: 'follow-continue',
    relation: 'continue',
    mode: 'direct',
    reason: '前序取证已验收，进入主控写 PRD 阶段',
  })
  const ctx = f.engine.requestContext(f.parent.id)
  assert.equal(ctx.decision.mode, 'direct')
  assert.equal(ctx.messageResolution.relation, 'continue')
})

test('modern DSH ToolRegistry without selectExecutor/view/schemas uses batch execute, restricts reviewers without run_code, and preserves error cause', async () => {
  const denied = new Map()
  const attachRestrict = agent => {
    agent.ctx.tools.restrict = ({ deny }) => {
      assert.ok(!deny.includes('run_code'), 'restrict must never include reserved run_code')
      denied.set(agent.id, new Set(deny))
      return () => { denied.delete(agent.id) }
    }
  }
  const f = await fixture({ scopedTools: true, mode: 'strict', onScope: attachRestrict })
  const allTools = [
    { name: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } },
    { name: 'grep', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } },
    { name: 'glob', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } },
    { name: 'pwsh', parameters: { type: 'object', properties: { command: { type: 'string' }, workdir: { type: 'string' } }, required: ['command'] } },
    { name: 'apply_patch', parameters: { type: 'object', properties: { input: { type: 'string' } } } },
    { name: 'send_message', parameters: { type: 'object', properties: {} } },
    { name: 'run_code', parameters: { type: 'object', properties: {} } },
    { name: 'delegation_checkpoint', parameters: { type: 'object', properties: {} } },
    { name: 'delegation_report', parameters: { type: 'object', properties: {} } },
    { name: 'delegation_inspect', parameters: { type: 'object', properties: {} } },
  ]
  attachRestrict(f.parent)
  delete f.ctx.tools.view
  delete f.ctx.tools.schemas
  delete f.ctx.tools.selectExecutor
  f.ctx.tools.selectRoot = () => ({})
  f.ctx.tools.names = () => ({ restrictable: new Set(allTools.map(item => item.name)), known: new Set(allTools.map(item => item.name)) })
  f.ctx.tools.getAll = scope => allTools.filter(item => !denied.get(scope?.id)?.has(item.name))
  f.ctx.tools.get = (name, scope) => f.ctx.tools.getAll(scope).find(item => item.name === name)
  f.ctx.tools.registered = (name, scope) => f.ctx.tools.get(name, scope)
  const batchInputs = []
  f.ctx.tools.execute = async input => {
    assert.ok(Array.isArray(input.calls), 'modern DSH execute must receive ToolBatchInput.calls')
    assert.equal(input.calls[0].type, 'tool-call')
    assert.ok(input.signal && typeof input.signal.aborted === 'boolean')
    batchInputs.push(input)
    const call = input.calls[0]
    assert.ok(!denied.get(input.agent.id)?.has(call.name), 'strict verification must temporarily unmask only the checked tool')
    return { results: [{ callId: call.id, result: { isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: 'batch ok' }] } }] }
  }
  f.engine.refreshCoordinationTools(f.parent)
  assert.ok(denied.get(f.parent.id)?.has('pwsh'), 'strict mode hides pwsh from coordinator')

  await f.plan([card('a', { complexity: 'complex', checks: [{ tool: 'pwsh', arguments: { command: 'echo ok', workdir: f.directory } }] })])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const reviewer = f.children[1]
  assert.ok(denied.get(reviewer.id)?.has('pwsh'), 'reviewer must have pwsh hidden via ctx.tools.names')
  assert.ok(denied.get(reviewer.id)?.has('apply_patch'), 'reviewer must have apply_patch hidden')
  assert.ok(!denied.get(reviewer.id)?.has('read'), 'reviewer retains read')
  assert.ok(!denied.get(reviewer.id)?.has('delegation_report'), 'reviewer retains delegation_report')

  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(proof.passed, true)
  assert.equal(batchInputs.length, 1)
  assert.ok(denied.get(f.parent.id)?.has('pwsh'), 'strict mask is restored after verification')

  f.ctx.tools.execute = async () => { throw new Error('Tool batch execution failed', { cause: new TypeError('missing calls array') }) }
  await assert.rejects(f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 }), /Tool batch execution failed：missing calls array/)
})

test('invokeCommand classifies partial results, confirmed pre-dispatch failures, and uncertain errors safely', async () => {
  const f = await fixture()
  await f.plan([card('a', { checks: [{ tool: 'pwsh', arguments: { command: 'echo 1' } }] })])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const original = f.ctx.tools.execute

  // 1) Confirmed pre-dispatch failure (e.g. TypeError / preDispatch) cleans up check.command and allows retry without interrupted
  f.ctx.tools.execute = async () => { throw new TypeError('invalid command arguments') }
  await assert.rejects(f.execute('delegation_verify', { taskId: 'a' }), /invalid command arguments/)
  assert.equal(f.snapshot().tasks[0].checks[0].result, null, 'confirmed pre-dispatch TypeError must not write interrupted')
  assert.equal(f.snapshot().tasks[0].checks[0].command, undefined)

  // 2) Partial results containing this callId settle the real verification outcome instead of discarding it
  f.ctx.tools.execute = async spec => {
    const callId = spec.calls?.[0]?.id ?? spec.callId
    throw Object.assign(new Error('batch failed on sibling call'), {
      partial: { results: [{ callId, result: { isError: false, value: { exitCode: 0 }, content: [{ type: 'text', text: 'partial ok' }] } }] },
    })
  }
  const settledPartial = await f.execute('delegation_verify', { taskId: 'a' })
  assert.equal(settledPartial.passed, true)
  assert.equal(f.snapshot().tasks[0].checks[0].result.passed, true)

  // 3) Re-verify with uncertain generic Error keeps interrupted state so side-effecting commands cannot silently rerun
  f.ctx.tools.execute = async () => { throw new Error('Host stream disconnected mid-execution') }
  await assert.rejects(f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 }), /Host stream disconnected/)
  assert.equal(f.snapshot().tasks[0].checks[0].result.status, 'interrupted')
  assert.equal(f.snapshot().tasks[0].checks[0].command, undefined)

  // Explicit checkIndex retry succeeds once host recovers
  f.ctx.tools.execute = original
  const verified = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  assert.equal(verified.passed, true)
})

test('delegation_wait avoids infinite instant-return loops when other tasks are still running', async () => {
  const f = await fixture()
  await f.plan([card('a'), card('b')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot().tasks[0].resultNotification?.status === 'delivered')

  // First call returns immediately because task a needs verify, with an explicit note
  const first = await f.execute('delegation_wait')
  assert.equal(first.waited, false)
  assert.match(first.note, /waitFor:"running"/)
  assert.equal(first.nextAction.type, 'verify')

  // Second call in unchanged state auto-upgrades to blocking on running task b instead of spinning 0ms
  let settled = false
  const second = f.execute('delegation_wait').then(res => { settled = true; return res })
  await tick()
  assert.equal(settled, false, 'repeated delegation_wait must block on running children instead of busy-spinning')
  await f.complete(1, { stopReason: 'completed', output: [] })
  const res = await second
  assert.equal(res.notifications.length, 1)
  assert.equal(res.waited, undefined)
})

test('plan recovery enforces a cross-stage total cap and stops auto-recovery on verify infrastructure errors', async () => {
  const f = await fixture()
  await f.plan([card('a', { checks: [{ tool: 'pwsh', arguments: { command: 'echo 1' } }] })])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  f.ctx.tools.execute = async () => { throw new Error('Tool batch execution failed') }
  await assert.rejects(f.execute('delegation_verify', { taskId: 'a' }), /Tool batch execution failed/)
  await f.endTurn()
  assert.equal(f.snapshot().completion.outcome, 'blocked', 'verify infrastructure error stops turn-end recovery immediately')
  assert.equal(f.snapshot().recovery.used, 0)

  // Cross-stage total cap (4) stops recovery even when stage mutates between turns
  const f2 = await fixture()
  await f2.plan([card('a'), card('b'), card('c')]); await f2.execute('delegation_run')
  await f2.complete(0, { stopReason: 'completed', output: [] })
  await f2.endTurn(); await f2.endTurn() // stage 1: used=2, total=2
  await f2.complete(1, { stopReason: 'completed', output: [] })
  await f2.endTurn(); await f2.endTurn() // stage 2: used=2, total=4
  await f2.complete(2, { stopReason: 'completed', output: [] })
  await f2.endTurn() // stage 3: used resets to 0, but totalUsed=4 >= 4 -> stops
  assert.equal(f2.snapshot().completion.outcome, 'blocked')
  assert.match(f2.snapshot().completion.reason, /累计 4 次/)
})

test('reviewer report schema enforces required fields dynamically and trips circuit breaker after 4 invalid attempts while keeping draft', async () => {
  const f = await fixture({ scopedTools: true })
  await f.plan([card('a', { complexity: 'complex' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const firstSchema = f.definition('delegation_report', 1)
  for (const field of ['status', 'summary', 'report', 'specVerdict', 'qualityVerdict', 'issues']) {
    assert.ok(firstSchema.parameters.required.includes(field), 'initial reviewer schema must require ' + field)
  }
  assert.ok(!firstSchema.parameters.required.includes('resolutions'))

  // Fail first audit -> rework -> second audit schema must also require resolutions
  await f.finishAudit(1, { specVerdict: 'fail', qualityVerdict: 'pass', issues: [{ criterion: 0, severity: 'important', finding: '缺字段', evidence: ['a.js:1'] }] })
  await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework' })
  await f.complete(2, { stopReason: 'completed', output: [] })
  const reReviewSchema = f.definition('delegation_report', 3)
  assert.ok(!reReviewSchema.parameters.required.includes('resolutions'), 're-review schema must allow BLOCKED/NEEDS_CONTEXT without fabricating resolutions')

  // Every validation failure preserves non-empty draft report immediately
  for (let i = 0; i < 3; i++) {
    await assert.rejects(f.report(3, { status: 'DONE', summary: '复审通过', report: '第' + i + '次草稿' }), /specVerdict.*正确示例/)
    assert.equal(f.snapshot().tasks[0].audit.status, 'running')
    assert.equal(f.snapshot().tasks[0].audit.report, '第' + i + '次草稿')
  }
  await assert.rejects(f.report(3, { status: 'DONE', summary: '复审通过', report: '完整复审草稿正文' }), /连续 4 次校验失败.*自动熔断/)
  await waitFor(() => f.snapshot().tasks[0].audit.status === 'blocked')
  assert.equal(f.snapshot().tasks[0].audit.issue.code, 'REPORT_SCHEMA_FAILED')
  assert.equal(f.snapshot().tasks[0].audit.report, '完整复审草稿正文')
})

test('delegation_control steer refuses silent delivery to readonly reviewer and labels roles explicitly', async () => {
  const f = await fixture()
  await f.plan([card('a', { reviewPolicy: 'independent', reviewReason: '涉及权限边界' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  assert.equal(f.snapshot().tasks[0].audit.status, 'running')

  // Default steer targets worker and must refuse silent forwarding to readonly reviewer
  await assert.rejects(
    f.execute('delegation_control', { taskId: 'a', action: 'steer', message: '请修改代码修复报错' }),
    /只读独立审查者.*target:"reviewer"/,
  )
  // Explicit target:'reviewer' works for read-only guidance and reports targetRole:'reviewer'
  const steered = await f.execute('delegation_control', { taskId: 'a', action: 'steer', target: 'reviewer', message: '请重点核对第 2 条权限校验' })
  assert.equal(steered.targetRole, 'reviewer')

  // Supervision checkpoint from reviewer labels role as 独立审查者
  f.engine.observe({ agent: f.children[1], name: 'read', callId: 'rev-read' }, { isError: false, content: [] })
  await f.checkpoint(1, { phase: 'investigation', summary: '核查中发现口径歧义', nextStep: '等待确认', evidence: ['rev-read'], requestReview: true })
  await waitFor(() => f.parent.injected.some(msg => msg.source.kind === 'delegation-supervision'))
  const supervisionText = f.parent.injected.findLast(msg => msg.source.kind === 'delegation-supervision').content[0].text
  assert.match(supervisionText, /独立审查者/)
  assert.match(supervisionText, /target:"reviewer"/)
})

test('coordinator can cancel a running audit for immediate rework and downgrade reviewPolicy for deterministic small fixes', async () => {
  const f = await fixture()
  await f.plan([card('a', { reviewPolicy: 'independent', reviewReason: '首版需独立审查' })]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  assert.equal(f.snapshot().tasks[0].audit.status, 'running')
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })

  // Without cancelAudit, rework is still rejected while audit runs
  await assert.rejects(f.execute('delegation_review', {
    taskId: 'a', verdict: 'rework',
    issues: [{ criterion: 0, severity: 'important', finding: '构建缺导出', evidence: [proof.ref] }],
  }), /cancelAudit:true/)

  // With cancelAudit:true and reviewPolicy:'coordinator', audit stops cleanly and next attempt skips re-audit
  await f.execute('delegation_review', {
    taskId: 'a', verdict: 'rework', cancelAudit: true,
    reviewPolicy: 'coordinator', reviewReason: '仅 4 行导出修复，由主控构建命令直接实证验收',
    issues: [{ criterion: 0, severity: 'important', finding: '构建缺导出', evidence: [proof.ref] }],
  })
  assert.equal(f.pending[1].receipt.disposeCount, 1, 'running reviewer must be cleanly disposed')
  assert.equal(f.snapshot().tasks[0].status, 'running')
  assert.equal(f.snapshot().tasks[0].reviewPolicy, 'coordinator')

  await f.complete(2, { stopReason: 'completed', output: [] })
  assert.equal(f.snapshot().tasks[0].audit, null, 'downgraded rework must not spawn a second independent reviewer')
  assert.equal(f.calls.length, 3)
  const proof2 = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const issueId = f.snapshot().tasks[0].reworkIds[0]
  await f.execute('delegation_review', {
    taskId: 'a', verdict: 'accept',
    resolutions: [{ id: issueId, status: 'ADDRESSED', evidence: [proof2.ref] }],
    findings: [{ criterionId: 'C1', finding: '构建已通过', evidence: [proof2.ref] }],
  })
  assert.equal(f.snapshot().completion.outcome, 'completed')
})

test('stopped single task can be taken over by coordinator to transition to review for formal verification and acceptance', async () => {
  const f = await fixture()
  await f.plan([card('a'), card('b')]); await f.execute('delegation_run')
  await f.execute('delegation_control', { taskId: 'b', action: 'stop', reason: '执行者越权，主控接管处理' })

  // Calling delegation_plan(continue) with new task cards returns an explicit note instead of silent confusion
  const continued = await f.execute('delegation_plan', { relation: 'continue', goal: '重派 b', tasks: [card('b-new')] })
  assert.match(continued.note ?? '', /未创建或覆盖.*retry.*takeover/)

  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '已核对', evidence: [proof.ref] }] })
  assert.equal(f.snapshot().completion, null)

  // Takeover transfers responsibility into review state (never bypasses verify/review)
  const taken = await f.execute('delegation_control', { taskId: 'b', action: 'takeover', reason: '主控已接管实施，准备核对落库并验收' })
  assert.equal(taken.status, 'review')
  assert.equal(taken.task.status, 'review')
  assert.equal(taken.task.takeover.by, 'coordinator')
  assert.equal(f.snapshot().completion, null)

  const proofB = await f.execute('delegation_verify', { taskId: 'b', checkIndex: 0 })
  const accepted = await f.execute('delegation_review', { taskId: 'b', verdict: 'accept', findings: [{ criterionId: 'C1', finding: '已核对', evidence: [proofB.ref] }] })
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.completion.outcome, 'completed')
  assert.equal(accepted.completion.deliverables.find(item => item.taskId === 'b').takeover, true)
  assert.equal(accepted.completion.deliverables.find(item => item.taskId === 'b').takeoverReason, '主控已接管实施，准备核对落库并验收')
})

test('multi-output tasks skip premature first-write wakeups and coordinator summary hides child-only coordination failures', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await f.plan([card('multi', { outputs: ['src/router.js', 'src/page.vue'], writes: ['src/router.js', 'src/page.vue'] })])
  await f.execute('delegation_run')
  const child = f.children[0]
  f.engine.observe({ agent: child, name: 'write', callId: 'first-file', arguments: { file_path: path.join(f.directory, 'src/router.js') } },
    { isError: false, content: [{ type: 'text', text: 'written' }] })
  await tick()
  assert.equal(f.parent.injected.length, 0, 'first file of a multi-output task must not interrupt coordinator wait')

  // Child checkpoint error must not leak into coordinator discipline summary
  await assert.rejects(f.checkpoint(0, { phase: 'p1', summary: 's', nextStep: 'n', evidence: ['nonexistent-call'] }))
  assert.doesNotMatch(f.engine.summary(f.parent.id), /delegation_checkpoint/)
})

test('delegation_wait waitFor:running never deadlocks on un-dispatchable queued tasks across 4 blocking categories', async () => {
  // 1) Dependency waiting (predecessor in review)
  const f1 = await fixture()
  await f1.plan([card('a'), card('b', { dependsOn: ['a'] })])
  await f1.execute('delegation_run')
  await f1.complete(0, { stopReason: 'completed', output: [] })
  const w1 = await f1.execute('delegation_wait', { waitFor: 'running' })
  assert.equal(w1.waited, false)
  assert.match(w1.note, /阻塞原因.*b.*a=review/)

  // 2) Predecessor failed/blocked
  const f2 = await fixture()
  await f2.plan([card('a'), card('b', { dependsOn: ['a'] })])
  await f2.execute('delegation_run')
  f2.pending[0].reject(new Error('worker crashed'))
  await waitFor(() => f2.snapshot().tasks[0].status === 'failed')
  const w2 = await f2.execute('delegation_wait', { waitFor: 'running' })
  assert.equal(w2.waited, false)
  assert.match(w2.note, /阻塞原因.*b.*a=failed/)

  // 3) Predecessor cancelled (waitFor: 'running' and bare delegation_wait() must both return immediately)
  const f3 = await fixture()
  await f3.plan([card('a'), card('b', { dependsOn: ['a'] })])
  await f3.execute('delegation_run')
  await f3.execute('delegation_control', { taskId: 'a', action: 'stop', reason: '停止前置任务' })
  const w3Running = await f3.execute('delegation_wait', { waitFor: 'running' })
  assert.equal(w3Running.waited, false)
  assert.match(w3Running.note, /阻塞原因.*b.*a=cancelled/)
  const w3Any = await f3.execute('delegation_wait')
  assert.equal(w3Any.waited, false)
  assert.notEqual(w3Any.nextAction.type, 'wait')

  // 4) Same-plan write-conflict with unaccepted review task
  const f4 = await fixture()
  await f4.plan([card('a', { writes: ['shared.txt'] }), card('b', { writes: ['shared.txt'] })])
  await f4.execute('delegation_run')
  await f4.complete(0, { stopReason: 'completed', output: [] })
  const w4 = await f4.execute('delegation_wait', { waitFor: 'running' })
  assert.equal(w4.waited, false)
  assert.match(w4.note, /写域冲突/)
})

test('takeover enforces mode/plan boundaries, protects other writes, supports delegation_execute taskId, and completes via verify/audit/review', async () => {
  // Strict mode and cancelled plans forbid takeover
  const fStrict = await fixture({ mode: 'strict' })
  await fStrict.plan([card('a')]); await fStrict.execute('delegation_run')
  await fStrict.execute('delegation_control', { taskId: 'a', action: 'stop', reason: '停止任务' })
  await assert.rejects(fStrict.execute('delegation_control', { taskId: 'a', action: 'takeover', reason: '尝试接管' }), /严格模式/)

  const fCancelled = await fixture()
  await fCancelled.plan([card('a')]); await fCancelled.execute('delegation_run')
  await fCancelled.cancel({ reason: '取消整计划' })
  await assert.rejects(fCancelled.execute('delegation_control', { taskId: 'a', action: 'takeover', reason: '取消后接管' }), /计划已取消/)

  // Write protection, delegation_execute(taskId), and independent audit on takeover
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  await f.plan([
    card('a', { writes: ['src/a.js'], outputs: ['src/a.js'], reviewPolicy: 'independent', reviewReason: '高风险接口需独审' }),
    card('b', { writes: ['src/b.js'], outputs: ['src/b.js'] }),
  ])
  await f.execute('delegation_run')
  await f.execute('delegation_control', { taskId: 'a', action: 'stop', reason: '子代理受阻' })
  await f.execute('delegation_control', { taskId: 'a', action: 'takeover', reason: '主控亲自修改 src/a.js 并走正规验收' })

  // Takeover unlocks only task a's writes while keeping b protected and normal shell blocked
  assert.equal(f.engine.coordinatorWriteBlock({ agent: f.parent, name: 'edit', arguments: { file_path: 'src/a.js' } }), undefined)
  assert.match(f.engine.coordinatorWriteBlock({ agent: f.parent, name: 'edit', arguments: { file_path: 'src/b.js' } }), /重叠/)
  assert.match(f.engine.coordinatorWriteBlock({ agent: f.parent, name: 'pwsh', arguments: { command: 'echo 1' } }), /普通 Shell/)

  // delegation_execute with taskId allows writes inside takeover task's scope and rejects out-of-scope writes
  await assert.rejects(f.execute('delegation_execute', {
    taskId: 'a', tool: 'pwsh', writes: ['src/b.js'], arguments: { command: 'echo bad', workdir: f.directory },
  }), /落在已接管任务 a 的 writes 范围内/)
  const cmdOk = await f.execute('delegation_execute', {
    taskId: 'a', tool: 'pwsh', writes: ['src/a.js'], arguments: { command: 'echo ok', workdir: f.directory },
  })
  assert.equal(cmdOk.passed, true)

  // Verify -> independent audit (gracefully degrades without worker reportPath) -> review(accept)
  const proofA = await f.execute('delegation_verify', { taskId: 'a' })
  assert.equal(f.execute('delegation_status').then ? (await f.execute('delegation_status')).nextAction.type : null, 'audit')
  await f.execute('delegation_audit', { taskId: 'a' })
  await waitFor(() => f.calls.length === 3)
  const auditPromptText = f.calls[2].request.prompt[0].text
  assert.match(auditPromptText, /主控接管实施（无子代理报告文件）/)
  assert.doesNotMatch(auditPromptText, /undefined/)
  await f.finishAudit(2, { specVerdict: 'pass', qualityVerdict: 'pass', issues: [] })
  await f.execute('delegation_review', {
    taskId: 'a', verdict: 'accept',
    findings: [{ criterionId: 'C1', finding: '核对通过', evidence: [proofA.results[0].ref] }],
  })
  await f.complete(1, { stopReason: 'completed', output: [] })
  const proofB = await f.execute('delegation_verify', { taskId: 'b' })
  const final = await f.execute('delegation_review', {
    taskId: 'b', verdict: 'accept',
    findings: [{ criterionId: 'C1', finding: '核对通过', evidence: [proofB.results[0].ref] }],
  })
  assert.equal(final.completion.outcome, 'completed')
  assert.equal(final.completion.deliverables.find(d => d.taskId === 'a').takeover, true)
  assert.equal(final.completion.deliverables.find(d => d.taskId === 'a').takeoverReason, '主控亲自修改 src/a.js 并走正规验收')
})

test('strictPermittedTools reference counting keeps concurrent same-tool checks unmasked until the last finishes', async () => {
  const denied = new Map()
  const attachRestrict = agent => {
    agent.ctx.tools.restrict = ({ deny }) => {
      denied.set(agent.id, new Set(deny))
      return () => { denied.delete(agent.id) }
    }
  }
  const f = await fixture({ scopedTools: true, mode: 'strict', onScope: attachRestrict })
  attachRestrict(f.parent)
  delete f.ctx.tools.view
  delete f.ctx.tools.schemas
  const toolList = [
    { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    { name: 'delegation_verify', parameters: { type: 'object', properties: {} } },
  ]
  f.ctx.tools.getAll = () => toolList
  f.ctx.tools.names = () => ({ restrictable: toolList.map(t => t.name) })
  f.ctx.tools.get = name => toolList.find(t => t.name === name)
  f.ctx.tools.registered = () => ({})

  const firstGate = Promise.withResolvers(), secondGate = Promise.withResolvers()
  let callNum = 0
  f.ctx.tools.execute = async batch => {
    const id = batch.calls[0].id
    assert.ok(!denied.get(f.parent.id)?.has('read'), 'read must remain unmasked while any permitted check runs')
    const gate = ++callNum === 1 ? firstGate.promise : secondGate.promise
    await gate
    assert.ok(!denied.get(f.parent.id)?.has('read'), 'read must still be unmasked before second check finishes')
    return { results: [{ callId: id, result: { isError: false, value: 'ok', content: [{ type: 'text', text: 'ok' }] } }] }
  }

  await f.plan([card('a'), card('b')]); await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.complete(1, { stopReason: 'completed', output: [] })

  const p1 = f.execute('delegation_verify', { taskId: 'a', checkIndex: 0 })
  const p2 = f.execute('delegation_verify', { taskId: 'b', checkIndex: 0 })
  await tick()
  firstGate.resolve()
  await p1
  assert.ok(!denied.get(f.parent.id)?.has('read'), 'first check finishing must not re-mask read while second is active')
  secondGate.resolve()
  await p2
  assert.ok(denied.get(f.parent.id)?.has('read'), 'read is re-masked once refcount reaches zero')
})

test('blocked audit transitions nextAction to handle_failure and reReview allows BLOCKED/NEEDS_CONTEXT without resolutions', async () => {
  const f = await fixture()
  await f.plan([card('a', { reviewPolicy: 'independent', reviewReason: '高风险须独审' })])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proof = await f.execute('delegation_verify', { taskId: 'a' })

  // Fail first audit -> rework -> second audit (reReview) submits BLOCKED without resolutions
  await f.finishAudit(1, { specVerdict: 'fail', qualityVerdict: 'pass', issues: [{ criterion: 0, severity: 'important', finding: '缺参数校验', evidence: ['a.js:1'] }] })
  await f.execute('delegation_review', { taskId: 'a', verdict: 'rework' })
  await f.complete(2, { stopReason: 'completed', output: [] })
  await f.execute('delegation_verify', { taskId: 'a' })

  await f.report(3, { status: 'BLOCKED', summary: '缺少测试环境凭证', report: '复审草稿正文', reason: '无法读取配置' })
  f.pending[3].resolve({ stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot().tasks[0].audit.status === 'blocked')

  const status = await f.execute('delegation_status')
  assert.equal(status.nextAction.type, 'handle_failure')
  assert.match(status.nextAction.message, /独立审查未通过|delegation_audit/)
  assert.match(status.nextAction.message, /剩余可重试/)
})

test('rework validates all parameters before stopping audit or mutating task, and blocks downgrade when open reviewer issues exist', async () => {
  const f = await fixture()
  await f.plan([card('a', { reviewPolicy: 'independent', reviewReason: '高风险须独审' })])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await f.finishAudit(1, { specVerdict: 'fail', qualityVerdict: 'pass', issues: [{ criterion: 0, severity: 'important', finding: '权限漏洞', evidence: ['a.js:10'] }] })

  // Cannot downgrade reviewPolicy to coordinator when an open important/critical reviewer issue exists
  await assert.rejects(f.execute('delegation_review', {
    taskId: 'a', verdict: 'rework', reviewPolicy: 'coordinator', reviewReason: '想省时间跳过独审',
  }), /不能降级为 coordinator/)

  // Invalid rework parameters must have zero side effects on running audit / task fields
  const f2 = await fixture()
  await f2.plan([card('a', { reviewPolicy: 'independent', reviewReason: '高风险须独审' })])
  await f2.execute('delegation_run')
  await f2.complete(0, { stopReason: 'completed', output: [] })
  assert.equal(f2.snapshot().tasks[0].audit.status, 'running')
  await assert.rejects(f2.execute('delegation_review', {
    taskId: 'a', verdict: 'rework', cancelAudit: true, reviewPolicy: 'coordinator',
    issues: [{ criterion: 0, severity: 'important', finding: '缺证据', evidence: ['nonexistent-ref'] }],
  }), /证据/)
  assert.equal(f2.snapshot().tasks[0].audit.status, 'running', 'failed rework validation must not stop running audit')
  assert.equal(f2.snapshot().tasks[0].reviewPolicy, 'independent', 'failed rework validation must not mutate reviewPolicy')
  assert.equal(f2.snapshot().tasks[0].status, 'review')
})

test('ordinary verify parameter/concurrency errors do not trigger VERIFY_INFRA_FAILED', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  await assert.rejects(f.execute('delegation_verify', { taskId: 'a', checkIndex: 99 }), /编号无效/)
  assert.equal(f.snapshot().coordinationIssue.code, 'COORDINATION_OPERATION_FAILED')
  await f.endTurn()
  assert.equal(f.snapshot().completion, null, 'ordinary parameter error must not trip infra circuit breaker')
})

test('legacy persisted plans without reviewPolicy remain loadable and auditPrompt injects contextFiles, notes, and accepted dependencies', async () => {
  const f = await fixture(); f.parent.session.header.cwd = f.directory
  const noteRes = await f.execute('delegation_note', { kind: 'findings', content: '已知前置约束笔记' })
  await f.plan([
    card('dep', { outputs: ['dep.txt'], reviewPolicy: 'coordinator', reviewReason: '前置仅由主控核对' }),
    card('main', {
      dependsOn: ['dep'], contextFiles: ['docs/spec.md'],
      reviewPolicy: 'independent', reviewReason: '主任务需独立审查',
    }),
  ])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  const proofDep = await f.execute('delegation_verify', { taskId: 'dep' })
  await f.execute('delegation_review', {
    taskId: 'dep', verdict: 'accept',
    findings: [{ criterionId: 'C1', finding: '前置完成', evidence: [proofDep.results[0].ref] }],
  })
  await waitFor(() => f.calls.length === 2)
  await f.complete(1, { stopReason: 'completed', output: [] })
  await waitFor(() => f.calls.length === 3)
  const auditText = f.calls[2].request.prompt[0].text
  assert.match(auditText, /docs\/spec\.md/)
  assert.ok(auditText.includes(noteRes.path))
  assert.match(auditText, /已验收前置任务 dep/)

  // Simulate loading a legacy stored plan missing reviewPolicy on a complex task
  await f.reload(async file => {
    const stored = JSON.parse(await readFile(file, 'utf8'))
    delete stored.plans[0].tasks[1].reviewPolicy
    delete stored.plans[0].tasks[1].reviewReason
    stored.plans[0].tasks[1].complexity = 'complex'
    await writeFile(file, JSON.stringify(stored))
  })
  assert.equal(f.snapshot().tasks[1].reviewPolicy, undefined)
})

test('token reduction: wait deduplicates notifications, accepted tasks fold in compactResult, and coverage filters passed items', async () => {
  const f = await fixture()
  await writeFile(path.join(f.directory, 'result.txt'), 'ok')
  await f.execute('delegation_plan', {
    directory: f.directory,
    goal: '降 token 验证',
    decisionReason: '由两个执行者实现，主控核对。',
    requirements: [
      { id: 'R1', text: '要求1', evidence: 'static' },
      { id: 'R2', text: '要求2', evidence: 'static' },
    ],
    tasks: [
      card('a', { criteria: ['要求1'], requirementIds: ['R1'] }),
      card('b', { criteria: ['要求2'], requirementIds: ['R2'] }),
    ],
  })
  await f.execute('delegation_run')
  const waiting = f.execute('delegation_wait')
  await tick()
  await f.complete(0, { stopReason: 'completed', output: [] })
  const waitResult = await waiting
  assert.equal(waitResult.notifications.length, 1)
  assert.doesNotMatch(waitResult.notifications[0], /"nextAction":/, 'wait notification must not embed duplicate JSON')
  assert.match(waitResult.notifications[0], /托管任务 a.*已返回：review/)

  const proofA = await f.execute('delegation_verify', { taskId: 'a' })
  await f.execute('delegation_review', {
    taskId: 'a', verdict: 'accept',
    findings: [{ criterionId: 'C1', status: 'pass', finding: '要求1通过', evidence: [proofA.results[0].ref] }],
  })
  const summaryRendered = JSON.parse(f.render('delegation_status', {}, await f.execute('delegation_status')))
  const foldedA = summaryRendered.plan.tasks.find(t => t.id === 'a')
  assert.equal(foldedA.status, 'accepted')
  assert.equal(foldedA.criteria, undefined, 'accepted task in plan list omits full criteria')
  assert.equal(foldedA.checks, undefined, 'accepted task in plan list omits full checks')
  assert.equal(foldedA.supervision, undefined)
  assert.equal(summaryRendered.plan.coverage.passed, 1)
  assert.equal(summaryRendered.plan.coverage.total, 2)
  assert.deepEqual(summaryRendered.plan.coverage.items.map(i => i.id), ['R2'], 'compactResult filters out passed coverage items')

  // Single-task query and detail:'full' keep full details
  const singleRendered = JSON.parse(f.render('delegation_status', { taskId: 'a' }, await f.execute('delegation_status', { taskId: 'a' })))
  assert.ok(Array.isArray(singleRendered.task.criteria), 'delegation_status({taskId}) keeps full task details')
  const fullRendered = JSON.parse(f.render('delegation_status', { taskId: 'a', detail: 'full' }, await f.execute('delegation_status', { taskId: 'a', detail: 'full' })))
  assert.ok(Array.isArray(fullRendered.task.criteria))
  const fullSnapshot = f.snapshot()
  assert.deepEqual(fullSnapshot.coverage.items.map(i => i.id), ['R1', 'R2'])
})

test('delegation_control target:reviewer is restricted to steer and stop', async () => {
  const f = await fixture()
  await f.plan([card('a', { reviewPolicy: 'independent', reviewReason: '独审' })])
  await f.execute('delegation_run')
  await f.complete(0, { stopReason: 'completed', output: [] })
  for (const action of ['retry', 'takeover', 'acknowledge']) {
    await assert.rejects(f.execute('delegation_control', { taskId: 'a', target: 'reviewer', action, message: 'test', reason: 'test' }), /仅支持 steer 或 stop/)
  }
})

test('takeover normalizes blocked worker execution and clears takeover flag on rework', async () => {
  const f = await fixture()
  await f.plan([card('a')])
  await f.execute('delegation_run')
  await f.report(0, { status: 'BLOCKED', summary: '环境受阻', report: '缺少数据库凭据', reason: '缺少数据库凭据' })
  f.pending[0].resolve({ stopReason: 'completed', output: [] })
  await waitFor(() => f.snapshot().tasks[0].status === 'blocked')
  const taken = await f.execute('delegation_control', { taskId: 'a', action: 'takeover', reason: '主控已补齐权限并亲手处理' })
  assert.equal(taken.task.status, 'review')
  assert.equal(taken.task.execution.status, 'DONE')
  assert.equal(taken.task.execution.takeover, true)
  assert.ok(taken.task.execution.previousReportPath, 'previous worker report path must be preserved')

  const proof = await f.execute('delegation_verify', { taskId: 'a' })
  const reworked = await f.execute('delegation_review', {
    taskId: 'a', verdict: 'rework', feedback: '改为交回执行者统一重构',
    issues: [{ criterionId: 'C1', severity: 'important', finding: '还需补全脚本注释', evidence: [proof.results[0].ref] }],
  })
  assert.equal(reworked.task.takeover, undefined, 'rework must clear coordinator takeover metadata')
})

test('managed worker verify loop supervises at 2, trips circuit breaker at 3, blocks 4th in guardChild, and clears on edit or steer', async () => {
  const f = await fixture()
  await f.plan([card('worker-task', { writes: ['src/app.js'], outputs: ['src/app.js'] })])
  await f.execute('delegation_run')
  const child = f.children[0]
  const payload = (jobId, ts) => ({
    jobId,
    timestamp: ts,
    prd: 'prd.md',
    inputSha256: 'hash-w1',
    build: { status: 'passed' },
    test: { status: 'failed' },
    hygiene: { status: 'passed' },
    acceptance: { pendingIds: ['W1'] },
  })
  const runChildVerify = (callId, jobId, ts) => {
    const exec = { agent: child, name: 'devflow_verify', callId, arguments: { prd: 'prd.md' } }
    assert.equal(f.engine.guardChild(exec), undefined)
    f.engine.observe(exec, { isError: false, value: payload(jobId, ts), content: [{ type: 'text', text: JSON.stringify(payload(jobId, ts)) }] })
  }

  runChildVerify('cv-1', 'job-1', '2026-12-14T11:00:00Z')
  assert.equal(f.snapshot().tasks[0].supervision.pending, null)

  runChildVerify('cv-2', 'job-2', '2026-12-14T11:01:00Z')
  await waitFor(() => f.snapshot().tasks[0].supervision.pending?.code === 'VERIFY_STALLED_NOTICE')

  runChildVerify('cv-3', 'job-3', '2026-12-14T11:02:00Z')
  await waitFor(() => f.snapshot().tasks[0].supervision.pending?.code === 'VERIFY_STALLED')
  assert.match(f.snapshot().tasks[0].supervision.pending.reason, /熔断/)
  assert.match(f.snapshot().tasks[0].supervision.pending.reason, /test=failed/)

  // 4th attempt is blocked directly in guardChild
  assert.match(f.engine.guardChild({ agent: child, name: 'devflow_verify', callId: 'cv-4', arguments: { prd: 'prd.md' } }), /熔断/)

  // Successful edit clears the worker verify block
  const editExec = { agent: child, name: 'edit', callId: 'c-edit', arguments: { file_path: 'src/app.js' } }
  assert.equal(f.engine.guardChild(editExec), undefined)
  f.engine.observe(editExec, { isError: false, content: [{ type: 'text', text: 'edited' }] })
  assert.equal(f.engine.guardChild({ agent: child, name: 'devflow_verify', callId: 'cv-5', arguments: { prd: 'prd.md' } }), undefined)
})
