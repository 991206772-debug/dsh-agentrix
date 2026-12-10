const kinds = ['static', 'execution']

function validationError(issues) {
  if (issues.length === 1) return new Error(issues[0].message)
  return new Error('需求校验未通过，共 ' + issues.length + ' 项问题；请一次修正后重试：\n' +
    issues.map((issue, index) => `${index + 1}. ${issue.location ? issue.location + '：' : ''}${issue.message}`).join('\n'))
}

function acceptanceFor(task, requirements, issues = null, taskIndex = null, linkRequirements = true) {
  const collected = issues ?? []
  const before = collected.length
  const taskLabel = `tasks[${taskIndex ?? '?'}]${task.id ? `(${task.id})` : ''}`
  const ids = task.requirementIds ?? (requirements ? task.criteria.map(text => requirements.find(item => item.text === text)?.id) : null)
  let validIds = null
  if (linkRequirements && ids && (!Array.isArray(ids) || ids.length !== task.criteria.length ||
    ids.some(id => !requirements?.some(item => item.id === id)))) {
    collected.push({ location: taskLabel + '.requirementIds',
      message: `任务 ${task.id} 的 requirementIds 必须按 criteria 顺序逐条引用本计划的真实需求编号` })
  } else if (linkRequirements && ids) {
    validIds = [...ids]
  }
  if (task.acceptance === undefined && !validIds) {
    if (!issues && collected.length > before) throw validationError(collected)
    return {}
  }
  let entries = task.acceptance
  if (entries === undefined) {
    entries = task.criteria.map((_, index) => ({
      criterionId: 'C' + (index + 1), evidence: requirements.find(item => item.id === validIds[index]).evidence,
      checks: task.checks.map((_, checkIndex) => checkIndex),
    }))
  }
  if (!Array.isArray(entries) || entries.length !== task.criteria.length) {
    collected.push({ location: taskLabel + '.acceptance', message: `任务 ${task.id} 的 acceptance 必须逐条覆盖 criteria` })
    if (!issues) throw validationError(collected)
    return {}
  }
  const acceptance = task.criteria.map((_, index) => {
    const entry = entries.find(item => item?.criterionId === 'C' + (index + 1))
    if (!entry || !kinds.includes(entry.evidence) || !Array.isArray(entry.checks) || !entry.checks.length ||
      new Set(entry.checks).size !== entry.checks.length || entry.checks.some(check => !Number.isInteger(check) || !task.checks[check])) {
      collected.push({ location: taskLabel + '.acceptance.C' + (index + 1),
        message: `任务 ${task.id} 的 acceptance 需要唯一 criterionId、static/execution 证据类型及有效 checks 编号（从 0 开始）` })
      return null
    }
    const required = validIds && requirements.find(item => item.id === validIds[index])
    if (required?.evidence === 'execution' && entry.evidence !== 'execution') {
      collected.push({ location: taskLabel + '.acceptance.C' + (index + 1),
        message: `需求 ${required.id} 需要 execution 实际执行证据，不能降为只读检查` })
      return null
    }
    if (entry.evidence === 'execution' && !entry.checks.some(check => ['pwsh', 'bash'].includes(task.checks[check].tool))) {
      collected.push({ location: taskLabel + '.acceptance.C' + (index + 1),
        message: `任务 ${task.id} 的 ${entry.criterionId} 需要 execution 实际执行证据，read/grep/glob 不能证明已运行` })
      return null
    }
    return { criterionId: entry.criterionId, evidence: entry.evidence, checks: [...entry.checks] }
  }).filter(Boolean)
  if (!issues && collected.length > before) throw validationError(collected)
  return { ...(validIds ? { requirementIds: [...validIds] } : {}), acceptance }
}

/** Preserve original requirement identities separately from the execution plan. */
export function normalizeRequirements(input, tasks, issues = null, ready = null) {
  const collected = issues ?? []
  const before = collected.length
  let requirements
  let linkRequirements = true
  let coverageSafe = true
  if (input !== undefined) {
    if (!Array.isArray(input) || !input.length || input.length > 256) {
      collected.push({ location: 'requirements', message: 'requirements 需要 1~256 项原始必需要求' })
      linkRequirements = false
      coverageSafe = false
    } else {
      requirements = []
      input.forEach((item, index) => {
        const location = `requirements[${index}]`
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          collected.push({ location, message: '每项 requirements 必须是包含 id、text 和 evidence 的对象' })
          coverageSafe = false
          linkRequirements = false
          return
        }
        let valid = true
        if (typeof item.id !== 'string' || !/^[\w-]{1,64}$/.test(item.id)) {
          collected.push({ location: location + '.id', message: '需求 id 必须是 1~64 位的字母、数字、下划线或短横线' })
          valid = false
        }
        if (typeof item.text !== 'string' || !item.text.trim() || item.text.length > 4000) {
          collected.push({ location: location + '.text', message: '需求 text 必须是 1~4000 字的文字' })
          valid = false
        }
        if (!kinds.includes(item.evidence)) {
          collected.push({ location: location + '.evidence', message: '需求 evidence 只能是 static 或 execution' })
          valid = false
        }
        if (valid) requirements.push({ id: item.id, text: item.text.trim(), evidence: item.evidence })
        else {
          coverageSafe = false
          linkRequirements = false
        }
      })
      if (new Set(requirements.map(item => item.id)).size !== requirements.length) {
        collected.push({ location: 'requirements.id', message: '原需求编号重复' })
        linkRequirements = false
        coverageSafe = false
      }
    }
  }
  const normalized = tasks.map((task, index) => {
    if (ready && !ready[index]) {
      coverageSafe = false
      return task
    }
    const taskBefore = collected.length
    const result = { ...task, ...acceptanceFor(task, linkRequirements ? requirements : undefined, collected, index, linkRequirements) }
    if (collected.length > taskBefore) coverageSafe = false
    return result
  })
  if (requirements && coverageSafe) {
    const covered = new Set(normalized.flatMap(task => task.requirementIds))
    const missing = requirements.filter(item => !covered.has(item.id))
    if (missing.length) collected.push({ location: 'requirements', message: '原需求未覆盖：' + missing.map(item => item.id + ' ' + item.text).join('；') })
  }
  if (!issues && collected.length > before) throw validationError(collected)
  return { ...(requirements ? { requirements } : {}), tasks: normalized }
}

export function preserveRequirements(previous, requirements) {
  for (const item of previous ?? []) {
    const current = requirements?.find(value => value.id === item.id)
    if (!current) throw new Error(`原需求 ${item.id} 不能从同一需求的新计划中删除；沿用原编号和要求，明确的新需求使用 relation:new`)
    if (current.text !== item.text || current.evidence !== item.evidence) throw new Error(`原需求 ${item.id} 的内容和证据要求不能改写；补充要求使用新编号`)
  }
}

export function requirementCoverage(plan) {
  if (!plan.requirements?.length) return { status: 'untracked', passed: 0, total: 0, items: [] }
  const items = plan.requirements.map(requirement => {
    const links = plan.tasks.flatMap(task => (task.requirementIds ?? []).flatMap((id, criterion) => id === requirement.id ? [{ task, criterion }] : []))
    const passed = links.filter(({ task, criterion }) => task.status === 'accepted' &&
      task.review?.findings?.some(finding => finding.criterion === criterion && finding.status === 'pass')).length
    return { ...requirement, status: !links.length ? 'uncovered' : passed === links.length ? 'pass' : passed ? 'partial' : 'pending',
      taskIds: [...new Set(links.map(({ task }) => task.id))] }
  })
  const passed = items.filter(item => item.status === 'pass').length
  return { status: passed === items.length ? 'verified' : passed || items.some(item => item.status === 'partial') ? 'partial' : 'pending',
    passed, total: items.length, items }
}

export function extendRequirements(plan, task, criteria) {
  for (const text of criteria) {
    const criterion = task.acceptance?.length ?? task.criteria.length
    const evidence = task.acceptance?.some(item => item.evidence === 'execution') ? 'execution' : 'static'
    if (plan.requirements) {
      let number = 1
      while (plan.requirements.some(item => item.id === 'R' + number)) number++
      const id = 'R' + number
      plan.requirements.push({ id, text, evidence })
      task.requirementIds.push(id)
    }
    if (task.acceptance) task.acceptance.push({ criterionId: 'C' + (criterion + 1), evidence, checks: task.checks.map((_, index) => index) })
  }
}
