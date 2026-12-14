import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startSupervision, observeTool, observeUsage, extractVerifyProgress, observeVerifyProgress, verifyBlockReason } from '../supervision.js'

function fixture() {
  const task = { attempts: 1 }
  startSupervision(task, 100, 120 * 60_000)
  let count = 0
  return { task, observe(name, args, text, callId = 'call-' + ++count) {
    return observeTool(task, { name, arguments: args, callId },
      { isError: false, value: name === 'pwsh' ? { exitCode: 0 } : undefined, content: [{ type: 'text', text }] }, 100 + count)
  } }
}

test('identical successful tool observations trigger one advisory with exact evidence', () => {
  const f = fixture()
  assert.equal(f.observe('pwsh', { command: 'count' }, '119'), null)
  const firstProgress = f.task.supervision.lastProgressAt
  assert.equal(f.observe('pwsh', { command: 'count' }, '119'), null)
  const alert = f.observe('pwsh', { command: 'count' }, '119')
  assert.equal(alert.code, 'REPEATED_OBSERVATION')
  assert.equal(alert.advisory, true)
  assert.deepEqual(alert.evidence, ['call-1', 'call-2', 'call-3'])
  assert.equal(f.task.supervision.lastProgressAt, firstProgress, 'a duplicate successful command is activity rather than new evidence')
  for (let i = 0; i < 10; i++) assert.equal(f.observe('pwsh', { command: 'count' }, '119'), null)
  assert.equal(f.task.supervision.used, 0)
})

test('legacy negative shell exits are failed evidence and cached writes count as input', () => {
  const { task } = fixture()
  observeTool(task, { name: 'pwsh', callId: 'negative' }, {
    isError: false, content: [{ type: 'text', text: '[exit code: -1]' }],
  }, 110)
  assert.equal(task.supervision.evidence[0].failed, true)
  observeUsage(task, { seq: 1, data: { usage: { inputTokens: 5, cacheReadTokens: 10, cacheWriteTokens: 12 } } }, 120)
  assert.equal(task.supervision.metrics.inputTokens, 27)
  assert.equal(task.supervision.metrics.contextTokens, 27)
})

test('alternating repeated observations are detected while duplicate delivery is ignored', () => {
  const f = fixture()
  f.observe('read', { file_path: 'a.md' }, 'same a', 'fixed-id')
  f.observe('read', { file_path: 'a.md' }, 'same a', 'fixed-id')
  assert.equal(f.task.supervision.notices.REPEATED_OBSERVATION, undefined)
  for (let i = 0; i < 2; i++) {
    f.observe('read', { file_path: 'b.md' }, 'same b')
    const alert = f.observe('read', { file_path: 'a.md' }, 'same a')
    if (i === 1) assert.equal(alert.code, 'REPEATED_OBSERVATION')
  }
})

test('different files, slices and output changes remain productive read-only work', () => {
  const f = fixture()
  for (let i = 0; i < 20; i++) {
    assert.equal(f.observe('read', { file_path: 'doc.md', offset: i * 100 }, 'similar contents'), null)
    assert.equal(f.observe('read', { file_path: 'file-' + i }, 'same contents'), null)
    assert.equal(f.observe('pwsh', { command: 'test' }, 'progress ' + i), null)
  }
  assert.ok(f.task.supervision.lastProgressAt > 100)
  assert.equal(f.task.supervision.pending, null)
})

test('intervening writes reset duplicate observations so repeated tests after changes do not warn', () => {
  const f = fixture()
  for (let i = 0; i < 8; i++) {
    assert.equal(f.observe('pwsh', { command: 'test' }, 'PASS'), null)
    assert.equal(f.observe('edit', { file_path: 'file.js', old_string: String(i), new_string: String(i + 1) }, 'ok'), null)
  }
  assert.equal(f.task.supervision.notices.REPEATED_OBSERVATION, undefined)
})

test('verify progress ignores volatile fields, warns at 2, trips circuit breaker at 3, and resets on code edits or fingerprint changes', () => {
  const f = fixture()
  const makeVerifyValue = (jobId, ts, pendingIds = ['C2', 'C1'], testStatus = 'failed', sha = 'sha-v1') => ({
    jobId,
    timestamp: ts,
    startedAt: 1000,
    finishedAt: 2000,
    receiptPath: `/tmp/${jobId}.json`,
    prd: 'docs/feature-prd.md',
    inputSha256: sha,
    build: { status: 'passed', durationMs: 420 },
    test: { status: testStatus, durationMs: 910 },
    hygiene: { status: 'passed' },
    acceptance: { pendingIds },
  })
  const observeVerify = (value, args = { prd: 'docs/feature-prd.md' }, callId) => {
    const id = callId ?? 'v-' + Math.random().toString(36).slice(2)
    return observeTool(
      f.task,
      { name: 'devflow_verify', arguments: args, callId: id },
      { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }] },
      Date.now(),
    )
  }

  // Volatile fields (jobId, timestamp, receiptPath, pendingIds order) produce the exact same fingerprint
  const p1 = extractVerifyProgress({ name: 'devflow_verify', arguments: { prd: 'docs/feature-prd.md' } },
    { isError: false, value: makeVerifyValue('job-1', '2026-12-14T10:00:00Z', ['C2', 'C1']), content: [] })
  const p2 = extractVerifyProgress({ name: 'devflow_verify', arguments: { prd: 'docs/feature-prd.md' } },
    { isError: false, value: makeVerifyValue('job-2', '2026-12-14T10:05:00Z', ['C1', 'C2']), content: [] })
  assert.equal(p1.kind, 'verify')
  assert.equal(p1.fingerprint, p2.fingerprint)

  // 1st -> null, 2nd -> notice (suggests code edits/real tests or checkOnly: true), 3rd -> circuit breaker listing blockers
  assert.equal(observeVerify(makeVerifyValue('job-1', '2026-12-14T10:00:00Z', ['C2', 'C1']), { prd: 'docs/feature-prd.md' }, 'v-1'), null)
  const second = observeVerify(makeVerifyValue('job-2', '2026-12-14T10:01:00Z', ['C1', 'C2']), { prd: 'docs/feature-prd.md' }, 'v-2')
  assert.equal(second.code, 'VERIFY_STALLED_NOTICE')
  assert.equal(second.advisory, true)
  assert.match(second.reason, /checkOnly:\s*true/)

  const third = observeVerify(makeVerifyValue('job-3', '2026-12-14T10:02:00Z', ['C2', 'C1']), { prd: 'docs/feature-prd.md' }, 'v-3')
  assert.equal(third.code, 'VERIFY_STALLED')
  assert.equal(third.advisory, false)
  assert.match(third.reason, /熔断/)
  assert.match(third.reason, /test=failed/)
  assert.match(third.reason, /C1, C2/)

  // 4th identical verify is blocked at guard level, while checkOnly: true or jobId polling remain allowed
  assert.match(verifyBlockReason(f.task.supervision, { name: 'devflow_verify', arguments: { prd: 'docs/feature-prd.md' } }), /熔断/)
  assert.equal(verifyBlockReason(f.task.supervision, { name: 'devflow_verify', arguments: { prd: 'docs/feature-prd.md', checkOnly: true } }), undefined)
  assert.equal(verifyBlockReason(f.task.supervision, { name: 'devflow_verify', arguments: { jobId: 'job-3' } }), undefined)

  // Failed mutation does NOT reset verify counter; successful edit DOES reset it
  observeTool(f.task, { name: 'edit', arguments: { file_path: 'a.js' }, callId: 'edit-fail' },
    { isError: true, content: [{ type: 'text', text: 'edit failed' }] }, 200)
  assert.ok(verifyBlockReason(f.task.supervision, { name: 'devflow_verify', arguments: { prd: 'docs/feature-prd.md' } }))

  observeTool(f.task, { name: 'edit', arguments: { file_path: 'a.js' }, callId: 'edit-ok' },
    { isError: false, content: [{ type: 'text', text: 'ok' }] }, 201)
  assert.equal(verifyBlockReason(f.task.supervision, { name: 'devflow_verify', arguments: { prd: 'docs/feature-prd.md' } }), undefined)
  assert.equal(observeVerify(makeVerifyValue('job-4', '2026-12-14T10:03:00Z'), { prd: 'docs/feature-prd.md' }, 'v-4'), null)

  // Progress change (e.g. test passes or pendingIds shrink) resets count to 1
  assert.equal(observeVerify(makeVerifyValue('job-5', '2026-12-14T10:04:00Z', ['C2'], 'passed'), { prd: 'docs/feature-prd.md' }, 'v-5'), null)
  assert.equal(f.task.supervision.verifyProgress.count, 1)
})

test('polling the same running or queued jobId never counts as repeated no-progress verification', () => {
  const tracker = {}
  const running = { isError: false, value: { jobId: 'job-run-1', status: 'running', prd: 'p1', build: { status: 'running' } }, content: [] }
  const queued = { isError: false, value: { jobId: 'job-run-1', status: 'queued', prd: 'p1' }, content: [] }
  for (let i = 0; i < 6; i++) {
    const out = observeVerifyProgress(tracker, { name: 'devflow_verify', arguments: { jobId: 'job-run-1' }, callId: 'poll-' + i },
      i % 2 === 0 ? running : queued, 100 + i)
    assert.equal(out.kind, 'polling')
    assert.equal(out.alert, null)
  }
  // Polling without jobId arg while result status is still running/queued also never counts
  for (let i = 0; i < 4; i++) {
    const out = observeVerifyProgress(tracker, { name: 'devflow_verify', arguments: { prd: 'p1' }, callId: 'poll-status-' + i }, running, 200 + i)
    assert.equal(out.kind, 'polling')
    assert.equal(out.alert, null)
  }
  assert.equal(tracker.verifyProgress, undefined)

  // Also never triggers REPEATED_OBSERVATION in observeTool
  const f = fixture()
  for (let i = 0; i < 5; i++) {
    assert.equal(observeTool(f.task, { name: 'devflow_verify', arguments: { jobId: 'job-run-1' }, callId: 'sub-poll-' + i }, running, 300 + i), null)
  }
  assert.equal(f.task.supervision.notices.REPEATED_OBSERVATION, undefined)
})

test('async DevFlow verify terminal results fetched via distinct jobIds count toward stall while re-reading same jobId does not', () => {
  const tracker = {}
  const makeTerminal = (jobId, sha = 'sha-devflow-1', pending = ['acceptance-1']) => ({
    isError: false,
    value: {
      jobId,
      status: 'PARTIAL',
      scope: { prd: '.devflow/requirements/20261214-demo/prd.md' },
      requirementEvidence: { inputSha256: sha },
      build: { status: 'PASS' },
      test: { status: 'PASS' },
      hygiene: { status: 'PASS' },
      acceptance: { status: 'NOT_VERIFIED', pendingIds: pending },
      startedAt: '2026-12-14T10:00:00Z',
      finishedAt: '2026-12-14T10:01:00Z',
    },
    content: [],
  })

  // Running poll for job-1 does not count
  assert.equal(observeVerifyProgress(tracker,
    { name: 'devflow_verify', arguments: { jobId: 'job-1' }, callId: 'a-poll-1' },
    { isError: false, value: { jobId: 'job-1', status: 'running' }, content: [] }, 10).kind, 'polling')

  // Terminal fetch for job-1 counts as 1
  const t1 = observeVerifyProgress(tracker,
    { name: 'devflow_verify', arguments: { jobId: 'job-1' }, callId: 'a-done-1' }, makeTerminal('job-1'), 11)
  assert.equal(t1.kind, 'verify')
  assert.equal(t1.count, 1)
  assert.equal(t1.progress.prd, '.devflow/requirements/20261214-demo/prd.md')
  assert.equal(t1.progress.version, 'sha-devflow-1')

  // Re-reading the same finished job-1 does NOT double-count
  const dup = observeVerifyProgress(tracker,
    { name: 'devflow_verify', arguments: { jobId: 'job-1' }, callId: 'a-done-1-dup' }, makeTerminal('job-1'), 12)
  assert.equal(dup.kind, 'polling')
  assert.equal(tracker.verifyProgress.count, 1)

  // Distinct job-2 returning identical DevFlow terminal report triggers notice (count 2)
  const t2 = observeVerifyProgress(tracker,
    { name: 'devflow_verify', arguments: { jobId: 'job-2' }, callId: 'a-done-2' }, makeTerminal('job-2'), 13)
  assert.equal(t2.count, 2)
  assert.equal(t2.alert.code, 'VERIFY_STALLED_NOTICE')

  // Distinct job-3 returning identical terminal report triggers circuit breaker (count 3)
  const t3 = observeVerifyProgress(tracker,
    { name: 'devflow_verify', arguments: { jobId: 'job-3' }, callId: 'a-done-3' }, makeTerminal('job-3'), 14)
  assert.equal(t3.count, 3)
  assert.equal(t3.alert.code, 'VERIFY_STALLED')
  assert.match(verifyBlockReason(tracker, { name: 'devflow_verify', arguments: { prd: '.devflow/requirements/20261214-demo/prd.md' } }), /熔断/)

  // A new version sha from requirementEvidence resets count to 1
  const t4 = observeVerifyProgress(tracker,
    { name: 'devflow_verify', arguments: { jobId: 'job-4' }, callId: 'a-done-4' }, makeTerminal('job-4', 'sha-devflow-2'), 15)
  assert.equal(t4.count, 1)
  assert.equal(t4.alert, null)
})
