import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openStore } from '../src/store.js'
import { createWorkflow } from '../src/workflow.js'
import { createDispatchHandler } from '../src/dispatch.js'

const userId = 'ou_operator'
const chatId = 'oc_direct'
const validation = { kind: 'operation', operation: '更新订单状态', steps: ['打开订单', '点击保存'], expected: '显示已更新' }
const plan = { summary: '修改订单服务', scope: '订单模块', risks: '兼容旧记录', verification: '运行检查', validation }
const alternative = { summary: '只增加只读状态', impact: '保留原更新操作，增加只读查看', validation: {
  kind: 'operation', operation: '查看订单状态', steps: ['打开订单'], expected: '显示原状态',
} }
const report = data => `FEISHU_OPERATION_EVIDENCE ${JSON.stringify(data)}`
const observedReport = scenario => ({ operation: scenario.operation, expected: scenario.expected, passed: true,
  observed: scenario.expected, steps: scenario.steps.map(action => ({ action, observed: `${action}后收到订单页面状态` })),
  ...(scenario.type === 'fix' && { baseline: { reproduced: true, observed: '保存后仍显示旧值' } }) })

async function fixture(t, operators = userId) {
  const directory = await mkdtemp(join(tmpdir(), 'feishu-workflow-'))
  const path = join(directory, 'state.sqlite')
  let store = openStore(path)
  let card
  let sequence = 0
  let shouldPass = false
  let pushError = false
  let mergeError = false
  let mergeCandidate
  let commit = 'abcdef'
  let developmentStatus = 'implemented'
  let makeReports = scenario => scenario ? [report(observedReport(scenario))] : []
  let changeReview
  let verificationTimeoutMs
  const attempts = []
  const pushes = []
  const merges = []
  const verifications = []
  const project = { name: '订单', checks: [{ label: '单测' }, { label: '操作复现', kind: 'operation' }] }
  const projects = { resolve: name => name === project.name ? name : undefined, get: () => project }
  const runner = {
    async design({ task, recordRun, recordResult }) {
      recordRun('design-child', 'read-only')
      recordResult({ stopReason: 'completed' })
      attempts.push(['design', task.comments])
      return plan
    },
    async reviewValidation({ validation: candidate, recordRun, recordResult }) {
      recordRun('validation-child', 'read-only')
      recordResult({ stopReason: 'completed' })
      return candidate
    },
    async develop({ task, recordRun, recordResult }) {
      recordRun('claude-child', 'workspace')
      recordResult({ stopReason: 'completed' })
      attempts.push(['develop', task.work.worktree, task.rework])
      return { status: developmentStatus, summary: developmentStatus === 'needs_clarification' ? '需要扩大实现范围' : '开发完成',
        ...(developmentStatus === 'alternative' && { alternative }) }
    },
  }
  const repository = {
    async intent({ task }) {
      return task.work ?? { worktree: 'task-worktree', branch: 'feishu/example', base: 'base', prepared: false }
    },
    async prepare({ task }) {
      if (task.work.prepared === false) assert.equal(store.get(task.id).work.prepared, false)
      return { ...task.work, prepared: true }
    },
    async verify(options) {
      verifications.push(options)
      const result = { branch: 'feishu/example', commit: options.candidate?.commit ?? changeReview?.commit ?? commit,
        changes: 'orders.js', checks: [{ label: '单测', passed: shouldPass }] }
      if (changeReview) result.changeReview = { ...changeReview, approvalRequired: options.task.changeReviewApproval?.commit !== changeReview.commit }
      if (shouldPass) result.operationReports = makeReports(options.operationValidation, options.candidate)
      return result
    },
    async push({ result }) {
      if (pushError) { pushError = false; throw new Error('Git push 失败：认证失败。') }
      pushes.push(result.commit)
      return { remote: 'origin', commit: result.commit }
    },
    async integrate({ task, result, savedCandidate, recordCandidate, verifyCandidate }) {
      assert.equal(store.get(task.id).work.pushedCommit, result.commit)
      const candidate = mergeCandidate ?? { base: 'base', source: result.commit, commit: result.commit }
      recordCandidate(candidate)
      if (mergeError) { mergeError = false; throw new Error('远端 master 更新失败。') }
      if (mergeCandidate && !await verifyCandidate(candidate)) return
      merges.push({ commit: candidate.commit, savedCandidate })
      return { branch: 'master', commit: candidate.commit }
    },
  }
  const channel = { async publish(value) { card = value.card; return value.messageId ?? 'om_card' } }
  const build = () => createWorkflow({ store, projects, userId: operators, runner, repository, onError: assert.fail, verificationTimeoutMs })
  let workflow = build()
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const send = (text, options = {}) => workflow.onMessage({ text, chatId, userId, eventId: `m-${++sequence}`, ...options })
  const action = (label, options = {}) => workflow.onAction({
    eventId: `a-${++sequence}`, userId, chatId, messageId: 'om_card',
    token: card.actions.find(item => item.label === label)?.token, ...options,
  })
  return {
    action, send, attempts, pushes, merges, verifications, runner, project,
    dispatch: createDispatchHandler({ appId: 'state', dataDirectory: directory }),
    card: () => card,
    work: () => workflow.work(),
    publish: () => workflow.publish(channel),
    store: () => store,
    passChecks: () => { shouldPass = true },
    failPushOnce: () => { pushError = true },
    failMergeOnce: () => { mergeError = true },
    setMergeCandidate: value => { mergeCandidate = value },
    setCommit: value => { commit = value },
    setDevelopmentStatus: value => { developmentStatus = value },
    setOperationReports: factory => { makeReports = factory },
    setChangeReview: value => { changeReview = value },
    setVerificationTimeout: value => { verificationTimeoutMs = value },
    attachImage: options => workflow.attachImage({ chatId, userId, eventId: `i-${++sequence}`, ...options }),
    attachmentTarget: options => workflow.attachmentTarget({ chatId, userId, replyTo: 'om_card', ...options }),
    restart() {
      store.close()
      store = openStore(path)
      workflow = build()
      workflow.recover()
    },
  }
}

test('group commands accept open or comma-separated operators and bind tasks to their creator', async t => {
  const listed = await fixture(t, 'ou_owner, ou_second');
  listed.send('开发需求| 订单', { group: true, userId: 'ou_third' });
  listed.send('修复缺陷｜订单：修复保存失败', { group: true, userId: 'ou_second' });
  assert.equal(listed.store().inStage('design_queued')[0].owner, 'ou_second');
  assert.equal(listed.store().inStage('confirm').length, 0);
  const open = await fixture(t, '');
  open.send('开发需求| 订单', { group: true, userId: 'ou_first' });
  await open.publish();
  assert.equal(open.store().inStage('confirm')[0].owner, 'ou_first');
  assert.match(open.action('取消', { userId: 'ou_second' }), /无法识别/);
  assert.equal(open.send('群里的普通讨论', { group: true, userId: 'ou_first' }), '');
  assert.equal(open.store().inStage('confirm').length, 1);
  assert.match(open.send('添加订单查询', { group: true, userId: 'ou_first', replyTo: 'om_card' }), /已保存/);
  assert.equal(open.store().inStage('design_queued').length, 1);
});

test('inline Feishu requests queue immediately for feature and fix commands', async t => {
  const app = await fixture(t)
  app.send('开发需求|订单：增加状态筛选\n保留默认筛选项')
  app.send('修复缺陷｜订单｜修复保存失败')
  app.send('开发需求｜订单 修复链接 https://example.test')
  app.send('修复bug|订单\r\n需求正文：修复列表排序')
  app.send('开发需求｜订单')
  app.send('修复缺陷｜订单：https://example.test')
  const queued = app.store().inStage('design_queued')
  assert.deepEqual(queued.map(({ project, type, requirement }) => [project, type, requirement.body]), [
    ['订单', 'feature', '增加状态筛选\n保留默认筛选项'],
    ['订单', 'fix', '修复保存失败'],
    ['订单', 'feature', '修复链接 https://example.test'],
    ['订单', 'fix', '修复列表排序'],
  ])
  assert.equal(app.store().inStage('confirm').length, 2)
})

test('complete requests run automatically through verification and rework', async t => {
  const app = await fixture(t)
  app.send('开发需求｜订单\n需求正文：增加订单状态\n验收条件：旧订单可读取')
  assert.equal(app.store().inStage('design_queued').length, 1)
  await app.publish()
  assert.equal(app.card().title, '等待设计')
  assert.equal(app.card().actions.some(action => ['开始设计', '批准开发'].includes(action.label)), false)
  await app.work()
  assert.equal(app.store().inStage('queued').length, 1)
  await app.publish()
  assert.match(app.card().text, /方案\n修改订单服务/)
  assert.match(app.card().text, /调用记录 read-only · 已完成/)
  assert.doesNotMatch(app.card().text, /Token|当前 Provider 未提供/)
  await app.work()
  await app.publish()
  assert.match(app.card().text, /失败 单测/)
  assert.equal(app.attempts.filter(([kind]) => kind === 'develop').length, 1)
  app.passChecks()
  app.failPushOnce()
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  await app.publish()
  assert.equal(app.card().title, '任务阻塞')
  assert.match(app.card().text, /认证失败/)
  assert.deepEqual(app.pushes, [])
  assert.deepEqual(app.merges, [])
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  await app.publish()
  assert.equal(app.card().title, '已交付')
  assert.match(app.card().text, /已推送 origin\/feishu\/example/)
  assert.match(app.card().text, /调用记录 workspace · 已完成/)
  assert.doesNotMatch(app.card().text, /Token/)
  assert.deepEqual(app.pushes, ['abcdef'])
  assert.equal(app.attempts.filter(([kind]) => kind === 'develop').length, 1)
  assert.equal(app.action('要求返工', { text: '补充错误提示' }), '已记录。')
  await app.work()
  await app.publish()
  assert.deepEqual(app.attempts.at(-1), ['develop', 'task-worktree', '补充错误提示'])
  assert.equal(app.verifications.at(-1).requireNewCommit, true)
  assert.equal(app.verifications.at(-1).previousCommit, 'abcdef')
  assert.deepEqual(app.pushes, ['abcdef', 'abcdef'])
  assert.deepEqual(app.merges.map(({ commit }) => commit), ['abcdef', 'abcdef'])
  assert.equal(app.card().title, '已交付')
  assert.match(app.card().text, /已合入 origin\/master · abcdef/)
  assert.equal(app.card().actions.some(({ label }) => label === '确认验收'), false)
})

test('workflow cards assign semantic tones to every action', async t => {
  const app = await fixture(t)
  app.send('开发需求｜订单\n增加订单状态')
  const [task] = app.store().inStage('design_queued')
  const cancelOnly = { 取消: 'danger' }
  const deliveryTones = { 查看改动: 'default', 要求返工: 'warning', 调整范围并重新设计: 'warning' }
  const cases = [
    ['confirm', { 补充信息: 'warning', 取消: 'danger' }],
    ...['design_queued', 'designing', 'queued', 'developing', 'verify_queued', 'verifying'].map(stage => [stage, cancelOnly]),
    ['blocked', { 重试: 'primary', 返工后重新验证: 'warning', 提交补充: 'warning', 取消: 'danger' }],
    ['manual_review', {}],
    ['review', deliveryTones],
    ['pushed', deliveryTones],
    ['delivered', { ...deliveryTones, 完结: 'primary' }],
  ]
  for (const [stage, expected] of cases) {
    task.stage = stage
    task.failedStage = stage === 'blocked' ? 'verifying' : undefined
    task.manualReview = stage === 'manual_review' ? { kind: 'change' } : undefined
    app.store().save(task)
    await app.publish()
    assert.deepEqual(Object.fromEntries(app.card().actions.map(({ label, tone }) => [label, tone])), expected, stage)
  }
})

test('delivered cards complete into an immutable terminal card', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.send('开发需求｜订单\n增加订单状态')
  await app.work()
  await app.work()
  await app.publish()
  const [delivered] = app.store().inStage('delivered')
  const tokens = Object.fromEntries(app.card().actions.map(action => [action.label, action.token]))
  assert.equal(app.action('完结', { eventId: 'complete-once', token: tokens.完结 }), '已完结，卡片已锁定。')
  const [accepted] = app.store().inStage('accepted')
  assert.equal(accepted.revision, delivered.revision + 1)
  assert.equal(app.action('完结', { eventId: 'complete-once', token: tokens.完结 }), '已完结，卡片已锁定。')
  assert.equal(app.store().get(accepted.id).revision, accepted.revision)
  await app.publish()
  assert.equal(app.card().title, '已完结')
  assert.deepEqual(app.card().actions, [])
  for (const label of ['要求返工', '调整范围并重新设计', '查看改动']) {
    assert.match(app.action('', { token: tokens[label] }), /此卡片已更新/)
  }
  assert.equal(app.store().get(accepted.id).revision, accepted.revision)
  assert.equal(app.store().inChat(chatId).length, 0)
  app.restart()
  await app.publish()
  assert.equal(app.card().title, '已完结')
  assert.deepEqual(app.card().actions, [])
})

test('a failed master update resumes from its persisted candidate without pushing the task branch again', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.failMergeOnce()
  app.send('开发需求｜订单\n增加订单状态')
  await app.work()
  await app.work()
  const [blocked] = app.store().inStage('blocked')
  assert.deepEqual(app.pushes, ['abcdef'])
  assert.deepEqual(app.merges, [])
  assert.equal(blocked.result.remote, 'origin')
  assert.equal(blocked.result.merged, undefined)
  assert.equal(blocked.delivery.candidate.commit, 'abcdef')
  app.restart()
  await app.publish()
  assert.match(app.card().text, /远端 master 更新失败/)
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  await app.publish()
  assert.equal(app.card().title, '已交付')
  assert.deepEqual(app.pushes, ['abcdef'])
  assert.deepEqual(app.merges, [{ commit: 'abcdef', savedCandidate: blocked.delivery.candidate }])
  assert.equal(app.verifications.length, 1)
})

test('a distinct master candidate requires its own operation evidence', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports((scenario, candidate) => candidate ? [] : [report(observedReport(scenario))])
  const candidate = { base: 'master-head', source: 'abcdef', commit: 'merge-commit', worktree: 'merge-worktree' }
  app.setMergeCandidate(candidate)
  app.runner.verifyOperation = async ({ task, commit, recordRun, recordResult }) => {
    assert.equal(task.work.worktree, 'merge-worktree')
    assert.equal(commit, candidate.commit)
    recordRun('merge-verifier', 'workspace')
    recordResult({ stopReason: 'completed' })
    return { observed: '合并候选操作正常', assertions: validation.steps.map((_, index) => ({
      id: `merge-step-${index}`, sha256: 'a'.repeat(64), line: JSON.stringify({ commit, step: index + 1, observed: `合并后实测 ${index + 1}` }),
    })) }
  }
  app.send('开发需求｜订单\n增加订单状态')
  await app.work()
  await app.work()
  const [task] = app.store().inStage('delivered')
  assert.equal(task.result.operationEvidence.commit, 'abcdef')
  assert.equal(task.mergeResult.operationEvidence.commit, candidate.commit)
  assert.equal(task.mergeResult.operationEvidence.childId, 'merge-verifier')
  assert.deepEqual(task.result.merged, { branch: 'master', commit: candidate.commit })
  const detail = app.dispatch('feishuDispatch/detail', { taskId: task.id }, undefined, { principal: { kind: 'owner' } }).value
  assert.equal(detail.history.at(-1).stage, 'delivered')
  assert.deepEqual(detail.history.at(-1).result.merged, task.result.merged)
  assert.equal(detail.history.at(-1).result.mergeVerification.operationEvidence.commit, candidate.commit)
})

test('startup preserves legacy delivery history without integrating previous tasks', async t => {
  const app = await fixture(t)
  function saveLegacy(stage) {
    app.send('开发需求｜订单\n增加订单状态')
    const [task] = app.store().inStage('design_queued')
    task.stage = stage
    task.result = { branch: 'feature/old', commit: 'old', remote: 'origin' }
    app.store().save(task)
  }
  saveLegacy('review')
  await app.publish()
  app.restart()
  await app.work()
  await app.publish()
  assert.equal(app.card().title, '已推送')
  assert.equal(app.store().inStage('pushed').length, 1)
  assert.equal(app.card().actions.some(({ label }) => label === '确认验收'), false)
  saveLegacy('accepted')
  app.restart()
  await app.work()
  assert.equal(app.store().inChat(chatId).length, 0)
  assert.equal(app.store().inStage('accepted')[0].result.merged, undefined)
  assert.deepEqual(app.pushes, [])
  assert.deepEqual(app.merges, [])
})

test('operation verification delegates when no project command reports and saves tool evidence before push', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  app.runner.verifyOperation = async ({ commit, validation, recordRun }) => {
    recordRun('verify-child', 'codex')
    return { observed: '按钮交互通过', assertions: validation.steps.map((_, index) => ({
      id: `command-${index}`, sha256: 'a'.repeat(64), line: JSON.stringify({ commit, step: index + 1, observed: `界面结果 ${index + 1}` }),
    })) }
  }
  app.send('开发需求｜订单\n点击保存后刷新页面')
  await app.work()
  await app.work()
  const [task] = app.store().inStage('delivered')
  assert.equal(task.result.operationEvidence.childId, 'verify-child')
  assert.equal(task.result.operationEvidence.steps[1].outputSha256, 'a'.repeat(64))
  assert.deepEqual(app.pushes, ['abcdef'])
})

test('verification agent claims without matching tool evidence block delivery', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  app.runner.verifyOperation = async ({ recordRun }) => {
    recordRun('verify-child', 'codex')
    return { observed: '已通过', assertions: [{ id: 'tool', sha256: 'a'.repeat(64), line: JSON.stringify({ commit: 'stale', step: 1, observed: '旧版本' }) }] }
  }
  app.send('开发需求｜订单\n点击保存后刷新页面')
  await app.work()
  await app.work()
  assert.match(app.store().inStage('blocked')[0].error, /待验提交匹配.*已接受 0\/2 步.*1 条提交不匹配/)
  assert.doesNotMatch(app.store().inStage('blocked')[0].error, /缺少基线复现的工具记录|未收到本轮工具输出/)
  assert.deepEqual(app.pushes, [])
})

test('evidence rejection reports missing tool records without blocking on unrelated baseline or duplicate resumed steps', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  app.runner.verifyOperation = async ({ recordRun, recordPreflight }) => {
    recordPreflight('ready')
    recordRun('verify-child', 'workspace')
    return { observed: '模型自述已完成界面操作', assertions: [] }
  }
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  const [blocked] = app.store().inStage('blocked')
  assert.match(blocked.error, /未收到本轮工具输出中的逐步证据/)
  assert.doesNotMatch(blocked.error, /缺少基线复现的工具记录/)
})

test('partial accepted evidence does not count returned duplicate steps as new rejections', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  const assertion = (id, step) => ({ id, sha256: 'a'.repeat(64),
    line: JSON.stringify({ commit: 'abcdef', step, observed: `实测 ${step}` }) })
  app.runner.verifyOperation = async input => {
    input.recordPreflight('ready')
    input.recordRun('verify-child', 'workspace')
    const first = assertion('step-1', 1)
    input.recordCheckpoint(first)
    return { observed: '尚未完成', assertions: [first] }
  }
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  const [blocked] = app.store().inStage('blocked')
  assert.match(blocked.error, /已接受 1\/2 步/)
  assert.match(blocked.error, /其中 0 条提交不匹配，0 条步骤编号不适用/)
  assert.deepEqual(blocked.operationCheckpoint.completedSteps, [1])
})

test('passing compile output and agent assertions cannot satisfy UI operation validation', async t => {
  const app = await fixture(t)
  app.setOperationReports(() => ['Compiled successfully'])
  const develop = app.runner.develop
  app.runner.develop = async input => ({ ...await develop(input), operationReports: [report(observedReport(validation))] })
  app.passChecks()
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  await app.publish()
  assert.equal(app.card().title, '任务阻塞')
  assert.match(app.card().text, /缺少项目操作检查产生的实测报告/)
  assert.deepEqual(app.pushes, [])
  app.setOperationReports(scenario => [report({ ...observedReport(scenario), steps: [] })])
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  await app.publish()
  assert.match(app.card().text, /实测结果/)
  assert.deepEqual(app.pushes, [])
  app.setOperationReports(scenario => [report(observedReport(scenario))])
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  await app.publish()
  assert.equal(app.card().title, '已交付')
  assert.match(app.card().text, /实测操作 更新订单状态/)
  assert.match(app.card().text, /点击保存后收到订单页面状态/)
  assert.deepEqual(app.pushes, ['abcdef'])
})

test('the validation reviewer can require UI operations while retaining checks for structural changes', async t => {
  const app = await fixture(t)
  app.runner.design = async () => ({ ...plan, validation: { kind: 'checks', reason: '仅重排内部模块' } })
  app.runner.reviewValidation = async ({ task, validation: candidate }) => task.requirement.body.includes('点击按钮') ? validation : candidate
  app.passChecks()
  app.send('开发需求｜订单\n点击按钮时显示状态')
  await app.work()
  assert.equal(app.store().inStage('queued')[0].plan.validation.kind, 'operation')
  await app.work()
  assert.equal(app.verifications[0].operationValidation.kind, 'operation')
  assert.deepEqual(app.pushes, ['abcdef'])
  app.project.checks = []
  app.send('开发需求｜订单\n重排内部模块')
  await app.work()
  await app.work()
  assert.equal(app.verifications.at(-1).operationValidation, undefined)
  assert.deepEqual(app.pushes, ['abcdef', 'abcdef'])
})

test('Feishu card button and color changes accept isolated integration checks', async t => {
  const app = await fixture(t)
  app.runner.design = async () => ({ ...plan, validation: { kind: 'checks', reason: '使用替身渠道和临时数据库验证卡片按钮、颜色、状态迁移和旧事件失效' } })
  app.runner.verifyOperation = async () => assert.fail('通知卡片结构检查不应启动真实界面验证')
  app.passChecks()
  app.send('开发需求｜订单\n1、已交付的时候返回给飞书的卡片多加一个完结按钮，完结后卡片结束不可操作；\n2、其他流程节点出现飞书卡片时，按钮需要做颜色区分。')
  await app.work()
  await app.work()
  const [delivered] = app.store().inStage('delivered')
  assert.equal(delivered.plan.validation.kind, 'checks')
  assert.equal(app.verifications.at(-1).operationValidation, undefined)
  assert.deepEqual(app.pushes, ['abcdef'])
})

test('a Feishu card change with independent application UI behavior still requires operation evidence', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.send('开发需求｜订单\n飞书卡片新增按钮，点击后打开订单页面')
  await app.work()
  await app.work()
  const [delivered] = app.store().inStage('delivered')
  assert.equal(delivered.plan.validation.kind, 'operation')
  assert.equal(app.verifications.at(-1).operationValidation.kind, 'operation')
})

test('a validation review retry reuses the persisted design after an application restart', async t => {
  const app = await fixture(t)
  let designs = 0
  let reviews = 0
  const design = app.runner.design
  app.runner.design = async input => { designs++; return design(input) }
  app.runner.reviewValidation = async ({ validation: candidate, recordRun, recordResult }) => {
    reviews++
    recordRun('validation-child', 'read-only')
    if (reviews === 1) throw new Error('分类调用暂时失败')
    recordResult({ stopReason: 'completed' })
    return candidate
  }
  app.passChecks()
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.publish()
  const [blocked] = app.store().inStage('blocked')
  assert.match(blocked.error, /分类调用暂时失败/)
  assert.equal(blocked.planVersion, 1)
  assert.deepEqual(blocked.pendingValidationReview, { requirementVersion: 1, planVersion: 1 })
  app.restart()
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  await app.work()
  assert.equal(designs, 1)
  assert.equal(reviews, 2)
  const [delivered] = app.store().inStage('delivered')
  assert.equal(delivered.planVersion, 1)
  assert.equal(delivered.pendingValidationReview, undefined)
  assert.deepEqual(app.pushes, ['abcdef'])
})

test('new supplementary input after a review failure invalidates the saved design', async t => {
  const app = await fixture(t)
  let designs = 0
  let reviews = 0
  const design = app.runner.design
  app.runner.design = async input => { designs++; return design(input) }
  app.runner.reviewValidation = async ({ validation: candidate }) => {
    reviews++
    if (reviews === 1) throw new Error('分类调用暂时失败')
    return candidate
  }
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.publish()
  app.send('补充：同时显示最后修改人', { replyTo: 'om_card' })
  await app.work()
  const [queued] = app.store().inStage('queued')
  assert.equal(designs, 2)
  assert.equal(reviews, 2)
  assert.equal(queued.requirementVersion, 2)
  assert.equal(queued.planVersion, 2)
  assert.equal(queued.pendingValidationReview, undefined)
})

test('the validation reviewer classifies delivery automation as isolated integration checks', async t => {
  const app = await fixture(t)
  app.runner.design = async () => ({ ...plan, validation: {
    kind: 'operation', operation: '通过替身渠道验证自动交付',
    steps: ['用临时数据库和裸仓库提交测试需求', '驱动真实状态机并核对交付页'], expected: '任务分支已推送且 master 已合并',
  } })
  app.runner.reviewValidation = async () => ({ kind: 'checks', reason: '运行替身渠道、临时数据库和本地裸仓库的交付集成测试' })
  app.runner.verifyOperation = async () => assert.fail('自动交付集成测试不应启动操作验证 Agent')
  app.passChecks()
  app.send('开发需求｜订单\n取消验收环节，验证成功直接 push 到远程分支且合并到 master')
  await app.work()
  await app.work()
  const [delivered] = app.store().inStage('delivered')
  assert.equal(delivered.plan.validation.kind, 'checks')
  assert.equal(app.verifications.at(-1).operationValidation, undefined)
  assert.deepEqual(app.pushes, ['abcdef'])
  assert.deepEqual(app.merges.map(({ commit }) => commit), ['abcdef'])
})

test('delivery automation with an independent UI interaction keeps operation evidence mandatory', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.send('开发需求｜订单\n自动交付后点击交付页按钮核对合并结果')
  await app.work()
  await app.work()
  const [delivered] = app.store().inStage('delivered')
  assert.equal(delivered.plan.validation.kind, 'operation')
  assert.equal(app.verifications.at(-1).operationValidation.kind, 'operation')
})

test('development operation evidence on the same commit avoids a duplicate verification agent', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  app.runner.develop = async ({ recordRun, recordResult }) => {
    recordRun('develop-child', 'workspace')
    recordResult({ stopReason: 'completed' })
    return { status: 'implemented', summary: '完成', operationEvidence: {
      observed: '筛选生效', commit: 'abcdef',
      assertions: validation.steps.map((_, index) => ({ id: `tool-${index}`, sha256: 'b'.repeat(64),
        line: JSON.stringify({ commit: 'abcdef', step: index + 1, observed: `实测 ${index + 1}` }) })),
    } }
  }
  app.runner.verifyOperation = async () => assert.fail('不应重复启动验证 Agent')
  app.failPushOnce()
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  assert.equal(app.store().inStage('blocked').length, 1)
  assert.equal(app.store().inStage('blocked')[0].operationCheckpoint.phase, 'pushing')
  await app.publish()
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  const [task] = app.store().inStage('delivered')
  assert.equal(task.result.operationEvidence.childId, 'develop-child')
  assert.equal(task.result.operationEvidence.commit, 'abcdef')
  assert.deepEqual(app.pushes, ['abcdef'])
})

test('the whole verification stage has a budget and preserves visible retry state', async t => {
  const app = await fixture(t)
  app.setVerificationTimeout(30)
  app.restart()
  app.passChecks()
  app.setOperationReports(() => [])
  app.runner.verifyOperation = ({ signal, recordRun, recordPreflight }) => new Promise((_, reject) => {
    recordPreflight('ready')
    recordRun('verify-child', 'codex')
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  const [blocked] = app.store().inStage('blocked')
  assert.match(blocked.error, /验证阶段超过总时间上限/)
  assert.equal(blocked.failedStage, 'verifying')
  assert.equal(blocked.operationCheckpoint.preflight, 'ready')
  assert.equal(typeof blocked.operationCheckpoint.finishedAt, 'number')
  assert.equal(typeof blocked.operationCheckpoint.stepElapsedMs, 'number')
  await app.publish()
  assert.match(app.card().text, /调用记录 codex/)
  assert.match(app.card().text, /停在第 1 步/)
  assert.match(app.card().text, /本步/)
})

test('failed UI verification persists validated steps and resumes without repeating the baseline', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  const assertion = (id, commit, step, observed) => ({ id, sha256: 'e'.repeat(64),
    line: JSON.stringify({ commit, step, observed }) })
  let calls = 0
  app.runner.verifyOperation = async input => {
    calls++
    input.recordPreflight('ready')
    input.recordRun(`verify-${calls}`, 'workspace')
    if (calls === 1) {
      assert.equal(input.baselineObserved, false)
      input.recordCheckpoint(assertion('baseline', input.validation.baseCommit, 0, '基线仍显示旧值'))
      input.recordCheckpoint(assertion('step-1', input.commit, 1, '已打开订单'))
      throw new Error('第 2 步点击保存失败。')
    }
    assert.equal(input.baselineObserved, true)
    assert.deepEqual(input.checkpoint, { completedSteps: [1] })
    input.recordCheckpoint(assertion('step-2', input.commit, 2, '保存后显示新值'))
    return { observed: '修复后显示新值', assertions: [assertion('step-2', input.commit, 2, '保存后显示新值')] }
  }
  app.send('修复缺陷｜订单\n保存后仍显示旧值')
  await app.work()
  await app.work()
  const [blocked] = app.store().inStage('blocked')
  assert.deepEqual(blocked.operationCheckpoint.completedSteps, [1])
  assert.equal(blocked.operationCheckpoint.baselineReproduced, true)
  app.restart()
  await app.publish()
  assert.match(app.card().text, /UI 验证 验证依赖已就绪 · 已完成 1\/2 步 · 基线已复现/)
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  const [task] = app.store().inStage('delivered')
  assert.equal(calls, 2)
  assert.equal(task.operationCheckpoint, undefined)
  assert.equal(task.result.operationEvidence.baseline, '基线仍显示旧值')
  assert.deepEqual(task.result.operationEvidence.steps.map(step => step.toolId), ['step-1', 'step-2'])
  assert.deepEqual(app.pushes, ['abcdef'])
})

test('UI verification checkpoints are discarded when the commit changes', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  const assertion = (id, commit, step) => ({ id, sha256: 'f'.repeat(64),
    line: JSON.stringify({ commit, step, observed: `步骤 ${step} 实测` }) })
  let calls = 0
  app.runner.verifyOperation = async input => {
    calls++
    input.recordRun(`verify-${calls}`, 'workspace')
    if (calls === 1) {
      input.recordCheckpoint(assertion('old-step', input.commit, 1))
      throw new Error('中断')
    }
    assert.equal(input.checkpoint, undefined)
    const assertions = input.validation.steps.map((_, index) => assertion(`new-${index}`, input.commit, index + 1))
    return { observed: '新提交实测通过', assertions }
  }
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  app.setCommit('fedcba')
  await app.publish()
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  const [task] = app.store().inStage('delivered')
  assert.equal(task.result.commit, 'fedcba')
  assert.deepEqual(task.result.operationEvidence.steps.map(step => step.toolId), ['new-0', 'new-1'])
})

test('stale or incomplete development evidence falls back to independent verification', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  app.runner.develop = async ({ recordRun }) => {
    recordRun('develop-child', 'workspace')
    return { status: 'implemented', summary: '完成', operationEvidence: {
      observed: '自述通过', commit: 'old-commit', assertions: [],
    } }
  }
  let delegated = 0
  app.runner.verifyOperation = async ({ commit, recordRun }) => {
    delegated++
    recordRun('verify-child', 'workspace')
    return { observed: '补验通过', assertions: validation.steps.map((_, index) => ({ id: `tool-${index}`, sha256: 'c'.repeat(64),
      line: JSON.stringify({ commit, step: index + 1, observed: `实测 ${index + 1}` }) })) }
  }
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  assert.equal(delegated, 1)
  assert.equal(app.store().inStage('delivered')[0].result.operationEvidence.childId, 'verify-child')
})

test('partial development evidence resumes at the first missing step with the same identity', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  const assertion = (id, step) => ({ id, sha256: 'a'.repeat(64),
    line: JSON.stringify({ commit: 'abcdef', step, observed: `第 ${step} 步实测` }) })
  app.runner.develop = async ({ recordRun, recordResult }) => {
    recordRun('develop-child', 'workspace')
    recordResult({ stopReason: 'completed' })
    return { status: 'implemented', summary: '完成', operationEvidence: {
      observed: '尚未完成全部步骤', commit: 'abcdef', assertions: [assertion('development-step-1', 1)],
    } }
  }
  let calls = 0
  app.runner.verifyOperation = async input => {
    calls++
    assert.deepEqual(input.checkpoint, { completedSteps: [1] })
    assert.deepEqual(input.task.operationCheckpoint.completedSteps, [1])
    input.recordRun('verify-child', 'workspace')
    return { observed: '补验完成', assertions: [assertion('verification-step-2', 2)] }
  }
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  assert.equal(calls, 1)
  const [task] = app.store().inStage('delivered')
  assert.deepEqual(task.result.operationEvidence.steps.map(step => step.toolId), ['development-step-1', 'verification-step-2'])
})

test('stored agent evidence with a stale plan identity cannot skip independent verification', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  app.runner.develop = async ({ recordRun, recordResult }) => {
    recordRun('develop-child', 'workspace')
    recordResult({ stopReason: 'completed' })
    return { status: 'implemented', summary: '完成', operationEvidence: {
      observed: '筛选生效', commit: 'abcdef',
      assertions: validation.steps.map((_, index) => ({ id: `tool-${index}`, sha256: 'b'.repeat(64),
        line: JSON.stringify({ commit: 'abcdef', step: index + 1, observed: `实测 ${index + 1}` }) })),
    } }
  }
  app.failPushOnce()
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  const [blocked] = app.store().inStage('blocked')
  blocked.operationEvidence.planVersion = 0
  app.store().save(blocked)
  let calls = 0
  app.runner.verifyOperation = async ({ commit, recordRun }) => {
    calls++
    recordRun('verify-child', 'workspace')
    return { observed: '独立补验通过', assertions: validation.steps.map((_, index) => ({ id: `verify-${index}`, sha256: 'c'.repeat(64),
      line: JSON.stringify({ commit, step: index + 1, observed: `补验 ${index + 1}` }) })) }
  }
  await app.publish()
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  assert.equal(calls, 1)
  assert.equal(app.store().inStage('delivered')[0].result.operationEvidence.childId, 'verify-child')
})

test('a fix rework reuses its recorded baseline and only verifies the new result', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  app.runner.develop = async ({ task, recordRun, recordResult }) => {
    const childId = task.rework ? 'rework-child' : 'develop-child'
    recordRun(childId, 'workspace')
    recordResult({ stopReason: 'completed' })
    return { status: 'implemented', summary: '完成', ...(task.rework && { operationEvidence: {
      observed: '修复后显示新值', commit: 'fedcba',
      assertions: validation.steps.map((_, index) => ({ id: `rework-tool-${index}`, sha256: 'd'.repeat(64),
        line: JSON.stringify({ commit: 'fedcba', step: index + 1, observed: `修复实测 ${index + 1}` }) })),
    } }) }
  }
  let verifications = 0
  app.runner.verifyOperation = async ({ commit, validation: scenario, baselineObserved, recordRun }) => {
    verifications++
    assert.equal(baselineObserved, false)
    recordRun('verify-child', 'workspace')
    return { observed: '修复后显示新值', assertions: [
      { id: 'baseline-tool', sha256: 'c'.repeat(64), line: JSON.stringify({ commit: scenario.baseCommit, step: 0, observed: '基线保存后仍是旧值' }) },
      ...scenario.steps.map((_, index) => ({ id: `verify-tool-${index}`, sha256: 'c'.repeat(64),
        line: JSON.stringify({ commit, step: index + 1, observed: `实测 ${index + 1}` }) })),
    ] }
  }
  app.send('修复缺陷｜订单\n保存后仍显示旧值')
  await app.work()
  await app.work()
  assert.equal(app.store().inStage('delivered')[0].result.operationEvidence.baseline, '基线保存后仍是旧值')
  app.setCommit('fedcba')
  await app.publish()
  assert.equal(app.action('要求返工', { text: '补充边界情况' }), '已记录。')
  await app.work()
  const [task] = app.store().inStage('delivered')
  assert.equal(verifications, 1)
  assert.equal(task.result.operationEvidence.childId, 'rework-child')
  assert.equal(task.result.operationEvidence.baseline, '基线保存后仍是旧值')
  assert.deepEqual(app.pushes, ['abcdef', 'fedcba'])
})
test('a backend fix uses regression checks rather than forcing a GUI verification agent', async t => {
  const app = await fixture(t)
  app.project.checks = [{ label: '接口回归检查' }]
  app.runner.design = async () => ({ ...plan, validation: { kind: 'checks', reason: '用接口回归测试复现并验证修复' } })
  app.runner.verifyOperation = async () => assert.fail('不需要 GUI 验证')
  app.passChecks()
  app.send('修复缺陷｜订单\n修复批量更新接口丢失参数')
  await app.work()
  await app.work()
  assert.equal(app.verifications.at(-1).operationValidation, undefined)
  assert.equal(app.store().inStage('delivered').length, 1)
  assert.deepEqual(app.pushes, ['abcdef'])
})

test('fixed-check delivery ignores undeclared development operation evidence', async t => {
  const app = await fixture(t)
  app.project.checks = [{ label: '接口回归检查' }]
  app.runner.design = async () => ({ ...plan, validation: { kind: 'checks', reason: '运行接口回归检查' } })
  app.runner.develop = async () => ({ status: 'implemented', summary: '接口已修复', observed: '检查通过',
    operationEvidence: { observed: '检查通过', assertions: [], commit: 'abcdef' } })
  app.runner.verifyOperation = async () => assert.fail('固定检查方案不应进入操作验证')
  app.passChecks()
  app.send('修复缺陷｜订单\n修复批量更新接口丢失参数')
  await app.work()
  await app.work()
  const [delivered] = app.store().inStage('delivered')
  assert.equal(delivered.error, undefined)
  assert.equal(delivered.result.operationEvidence, undefined)
  assert.deepEqual(app.pushes, ['abcdef'])
})

test('a fix requires an actual baseline reproduction and a post-change observation', async t => {
  const app = await fixture(t)
  app.setOperationReports(scenario => [report({ ...observedReport(scenario), baseline: undefined })])
  app.passChecks()
  app.send('修复缺陷｜订单\n保存后仍显示旧值')
  await app.work()
  await app.work()
  await app.publish()
  assert.equal(app.card().title, '任务阻塞')
  assert.deepEqual(app.pushes, [])
  app.setOperationReports(scenario => [report(observedReport(scenario))])
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  await app.publish()
  assert.equal(app.verifications.at(-1).operationValidation.baseCommit, 'base')
  assert.equal(app.card().title, '已交付')
  assert.match(app.card().text, /基线复现 保存后仍显示旧值/)
  assert.deepEqual(app.pushes, ['abcdef'])
})

for (const source of ['design', 'development']) {
  test(`${source} alternatives are adopted automatically and verified without approval`, async t => {
    const app = await fixture(t)
    app.passChecks()
    if (source === 'design') app.runner.design = async () => ({ ...plan, alternative })
    else app.setDevelopmentStatus('alternative')
    app.send('开发需求｜订单\n点击保存按钮后显示已更新')
    await app.work()
    if (source === 'development') await app.work()
    const [task] = app.store().inStage('queued')
    assert.equal(task.alternativeApproval.automatic, true)
    assert.deepEqual(task.alternativeApproval.proposal, alternative)
    assert.equal(task.manualReview, null)
    assert.equal(app.store().inStage('manual_review').length, 0)
    await app.publish()
    assert.equal(app.card().title, '开发已入队')
    assert.match(app.card().text, /已自动采用替代方案\n只增加只读状态/)
    assert.match(app.card().text, /与原需求的差异\n保留原更新操作，增加只读查看/)
    assert.equal(app.card().actions.some(item => ['批准', '拒绝'].includes(item.label)), false)
    app.setDevelopmentStatus('implemented')
    app.restart()
    await app.work()
    await app.publish()
    assert.equal(app.card().title, '已交付')
    assert.equal(app.verifications.at(-1).operationValidation.operation, alternative.validation.operation)
    assert.deepEqual(app.pushes, ['abcdef'])
  })
}

test('repeating an adopted alternative blocks instead of looping through paid development calls', async t => {
  const app = await fixture(t)
  app.setDevelopmentStatus('alternative')
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  assert.equal(app.store().inStage('queued').length, 1)
  await app.work()
  const [task] = app.store().inStage('blocked')
  assert.equal(task.failedStage, 'developing')
  assert.match(task.error, /重复返回已自动采用的替代方案/)
  assert.deepEqual(app.pushes, [])
  assert.equal(app.verifications.length, 0)
})

test('verification alternatives automatically return to development with the new validation', async t => {
  const app = await fixture(t)
  app.passChecks()
  app.setOperationReports(() => [])
  app.runner.verifyOperation = async ({ recordRun, recordResult }) => {
    recordRun('verify-child', 'workspace')
    recordResult({ stopReason: 'completed' })
    return { alternative }
  }
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  const [task] = app.store().inStage('queued')
  assert.equal(task.alternativeApproval.automatic, true)
  assert.equal(task.operationCheckpoint, undefined)
  assert.equal(app.store().inStage('manual_review').length, 0)
  await app.publish()
  assert.match(app.card().text, /已自动采用替代方案/)
  app.setOperationReports(scenario => [report(observedReport(scenario))])
  await app.work()
  await app.publish()
  assert.equal(app.card().title, '已交付')
  assert.equal(app.verifications.at(-1).operationValidation.operation, alternative.validation.operation)
  assert.deepEqual(app.pushes, ['abcdef'])
})

test('source-change findings remain visible without pausing checks, operation evidence or delivery', async t => {
  const app = await fixture(t)
  app.passChecks()
  const changeReview = { commit: 'abcdef', deletions: ['orders/old.js'], warnings: [{ path: 'script.js', reason: '提示' }] }
  app.setChangeReview(changeReview)
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.work()
  await app.work()
  await app.publish()
  assert.equal(app.card().title, '已交付')
  assert.match(app.card().text, /orders\/old.js/)
  assert.match(app.card().text, /script.js 提示/)
  assert.match(app.card().text, /验证\n通过 单测/)
  assert.match(app.card().text, /实测操作 更新订单状态/)
  assert.equal(app.store().inStage('manual_review').length, 0)
  assert.equal(app.card().actions.some(item => ['批准', '拒绝'].includes(item.label)), false)
  assert.deepEqual(app.pushes, ['abcdef'])
})

test('image replies resolve only eligible owner cards and observe the per-task cap', async t => {
  const app = await fixture(t)
  app.send('开发需求｜订单\nhttps://example.test/source')
  await app.publish()
  const taskId = app.attachmentTarget({})
  assert.ok(taskId)
  assert.match(app.card().text, /发送原型图或截图/)
  assert.equal(app.attachmentTarget({ chatId: 'other' }), undefined)
  assert.equal(app.attachmentTarget({ replyTo: 'unknown', replyRoot: 'om_card' }), taskId)
  const attachment = { id: 'image1', byteLength: 20 * 1024 * 1024 }
  assert.match(app.attachImage({ taskId, attachment, chatId: 'other' }), /请回复/)
  assert.match(app.attachImage({ taskId, attachment }), /已保存任务图片/)
  assert.match(app.attachImage({ taskId, attachment }), /该图片已保存/)
  assert.match(app.attachImage({ taskId, attachment: { ...attachment, id: 'image2', byteLength: 5 * 1024 * 1024 } }), /上限/)
  app.send('点击保存按钮后显示已更新', { replyTo: 'om_card' })
  assert.equal(app.store().get(taskId).attachments.length, 1)
  await app.work()
  assert.equal(app.attachmentTarget({}), undefined)
})

test('image replies during design restart the same task with the attachment', async t => {
  const app = await fixture(t)
  const started = Promise.withResolvers()
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  await app.publish()
  const taskId = app.attachmentTarget({})
  app.runner.design = ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    started.resolve()
  })
  const previous = app.work()
  await started.promise
  assert.equal(app.attachmentTarget({}), taskId)
  assert.match(app.attachImage({ taskId, attachment: { id: 'prototype', byteLength: 100 } }), /重新设计/)
  await previous
  assert.equal(app.store().get(taskId).stage, 'design_queued')
  app.runner.design = async ({ task }) => {
    assert.equal(task.id, taskId)
    assert.equal(task.attachments[0].id, 'prototype')
    return plan
  }
  await app.work()
  assert.equal(app.store().get(taskId).stage, 'queued')
})

test('dispatch exposes bounded model text before the result without changing revisions or cards', async t => {
  const app = await fixture(t)
  const started = Promise.withResolvers()
  const terminal = Promise.withResolvers()
  app.runner.design = async ({ recordRun, recordResult, recordOutput, recordActivity }) => {
    recordRun('stream-child', 'read-only')
    started.resolve({ recordOutput, recordActivity })
    await terminal.promise
    recordResult({ stopReason: 'completed' })
    return { summary: '最终方案', validation }
  }
  app.send('开发需求｜订单\n需求正文：增加订单状态\n验收条件：旧订单可读取')
  const work = app.work()
  const { recordOutput, recordActivity } = await started.promise
  const [task] = app.store().inStage('designing')
  const read = (peer = { principal: { kind: 'owner' } }) => app.dispatch('feishuDispatch/detail', { taskId: task.id }, undefined, peer)
  try {
    await app.publish()
    assert.equal(app.store().nextNotice(), undefined)
    recordOutput('正在读取订单模块。')
    recordActivity({ id: 'tool-1', kind: 'read', status: 'running', input: 'private path', output: 'private output' })
    recordActivity({ id: 'tool-1', kind: 'read', status: 'completed', name: 'Read',
      diagnostic: '参数\n文件：src/orders.js\n结果摘要\n已读取文件', output: 'private output' })
    recordActivity({ id: 'tool-2', kind: 'command', status: 'error', name: 'Bash',
      diagnostic: '命令：node scripts/verify.js\n错误摘要\nexit code 1', input: 'private input', output: 'private output' })
    const deadline = Date.now() + 2000
    while (!read().value.modelOutputs[task.attempt.id] && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const detail = read().value
    assert.deepEqual(detail.modelOutputs[task.attempt.id], { text: '正在读取订单模块。', truncated: false })
    assert.equal(detail.history.at(-1).attempt.status, 'running')
    assert.deepEqual(detail.timeline.at(-1).attempt.activities.map(({ id, kind, status, name, diagnostic }) => ({ id, kind, status, name, diagnostic })), [
      { id: 'tool-1', kind: 'read', status: 'completed', name: 'Read', diagnostic: '参数\n文件：src/orders.js\n结果摘要\n已读取文件' },
      { id: 'tool-2', kind: 'command', status: 'error', name: 'Bash', diagnostic: '命令：node scripts/verify.js\n错误摘要\nexit code 1' },
    ])
    assert.equal(JSON.stringify(detail.timeline).includes('private input'), false)
    assert.equal(JSON.stringify(detail.timeline).includes('private path'), false)
    assert.equal(detail.history.at(-1).revision, task.revision)
    assert.equal(app.store().nextNotice(), undefined)
    assert.doesNotMatch(app.card().text, /正在读取订单模块/)
    assert.equal(read({ principal: { kind: 'other' } }).ok, false)
    recordOutput('大'.repeat(24_001) + '尾')
  } finally {
    terminal.resolve()
    await work
  }
  recordOutput('调用结束后的内容')
  app.restart()
  const completed = read().value
  assert.deepEqual(completed.history.at(-1).plan, { summary: '最终方案', validation })
  assert.deepEqual(completed.modelOutputs[task.attempt.id], { text: '大'.repeat(23_999) + '尾', truncated: true })
})

test('incomplete requests only wait for information and then run automatically', async t => {
  const app = await fixture(t)
  app.send('开发需求｜订单\nhttps://example.test/tapd/42')
  assert.equal(app.store().inStage('confirm').length, 1)
  await app.publish()
  assert.equal(app.card().title, '待补充需求')
  assert.equal(app.card().actions.some(action => action.label === '开始设计'), false)
  assert.match(app.send('需求正文：增加订单状态\n验收条件：旧订单可读取', { replyTo: 'om_card' }), /保存/)
  assert.equal(app.store().inStage('design_queued').length, 1)
  await app.work()
  assert.equal(app.store().inStage('queued').length, 1)
})

test('development clarification blocks instead of looping through automatic design', async t => {
  const app = await fixture(t)
  app.send('开发需求｜订单\n需求正文：增加订单状态\n验收条件：旧订单可读取')
  await app.work()
  app.setDevelopmentStatus('needs_clarification')
  await app.work()
  const [task] = app.store().inStage('blocked')
  assert.equal(task.failedStage, 'developing')
  assert.match(task.error, /需要扩大实现范围/)
  assert.equal(app.pushes.length, 0)
  assert.equal(app.verifications.length, 0)
  await app.publish()
  assert.match(app.action('提交补充', { text: '需求正文：限定只读接口' }), /保存/)
  assert.equal(app.store().inStage('design_queued').length, 1)
})

test('card actions remain owner-bound, chat-bound and idempotent', async t => {
  const app = await fixture(t)
  app.send('开发需求｜订单\n需求正文：增加订单状态\n验收条件：旧订单可读取')
  await app.publish()
  assert.match(app.action('取消', { userId: 'ou_other' }), /无法操作/)
  assert.match(app.action('取消', { chatId: 'oc_other' }), /无法识别/)
  assert.equal(app.action('取消', { eventId: 'click' }), '已记录。')
  assert.equal(app.action('取消', { eventId: 'click' }), '已记录。')
  assert.match(app.action('取消'), /已更新/)
  assert.equal(app.store().inStage('cancelled').length, 1)
})

test('legacy approval and confirmation tasks migrate to automatic queues', async t => {
  const app = await fixture(t)
  app.send('开发需求｜订单\n需求正文：增加订单状态\n验收条件：旧订单可读取')
  app.store().transaction(() => {
    const [task] = app.store().inStage('design_queued')
    task.stage = 'approval'
    task.plan = { summary: '旧方案', scope: '订单', risks: '无', verification: '测试' }
    app.store().save(task)
  })
  app.restart()
  assert.equal(app.store().inStage('queued').length, 1)
})

test('legacy alternative and source-change reviews resume automatically after restart', async t => {
  const app = await fixture(t)
  app.send('开发需求｜订单\n第一项需求')
  app.send('开发需求｜订单\n第二项需求')
  let alternativeId
  let changeId
  app.store().transaction(() => {
    const [alternativeTask, changeTask] = app.store().inStage('design_queued')
    alternativeId = alternativeTask.id
    alternativeTask.stage = 'manual_review'
    alternativeTask.plan = plan
    alternativeTask.manualReview = { kind: 'alternative', proposal: alternative, sourceStage: 'designing' }
    app.store().save(alternativeTask)
    changeId = changeTask.id
    changeTask.stage = 'manual_review'
    changeTask.plan = plan
    changeTask.work = { worktree: 'task-worktree', branch: 'feishu/example', base: 'base', prepared: true }
    changeTask.result = { branch: 'feishu/example', commit: 'abcdef', changeReview: { commit: 'abcdef' } }
    changeTask.manualReview = { kind: 'change', commit: 'abcdef', sourceStage: 'verifying' }
    app.store().save(changeTask)
  })
  app.restart()
  const alternativeTask = app.store().get(alternativeId)
  const changeTask = app.store().get(changeId)
  assert.equal(alternativeTask.stage, 'queued')
  assert.equal(alternativeTask.alternativeApproval.automatic, true)
  assert.deepEqual(alternativeTask.alternativeApproval.proposal, alternative)
  assert.equal(alternativeTask.manualReview, null)
  assert.equal(changeTask.stage, 'verify_queued')
  assert.equal(changeTask.manualReview, null)
  assert.equal(app.store().inStage('manual_review').length, 0)
})

test('an interrupted legacy verification cannot bypass the new evidence plan or loop', async t => {
  const app = await fixture(t)
  app.send('开发需求｜订单\n点击保存按钮后显示已更新')
  app.store().transaction(() => {
    const [task] = app.store().inStage('design_queued')
    task.stage = 'verifying'
    task.plan = { summary: '旧方案', verification: '编译' }
    app.store().save(task)
  })
  app.restart()
  await app.publish()
  assert.equal(app.action('重试'), '已记录。')
  await app.work()
  assert.equal(app.store().inStage('design_queued').length, 1)
  assert.equal(app.verifications.length, 0)
  app.runner.design = async () => ({ summary: '无验证的新方案' })
  await app.work()
  await app.work()
  assert.equal(app.store().inStage('blocked').length, 1)
  assert.deepEqual(app.pushes, [])
})

test('first card send preserves its idempotency key and payload across restart', async t => {
  const app = await fixture(t)
  app.send('修复bug｜订单\nhttps://example.test/tapd/42')
  assert.equal(app.store().inStage('confirm')[0].type, 'fix')
  const first = app.store().nextNotice()
  app.store().firstSend(first, 1, { title: '首次发送', text: '原需求', actions: [] })
  app.send('补充一条需求')
  app.restart()
  assert.equal(app.store().nextNotice().id, first.id)
  await app.publish()
  assert.equal(app.card().title, '首次发送')
  await app.publish()
  assert.match(app.card().text, /补充一条需求/)
  assert.equal(app.store().nextNotice(), undefined)
})

test('interrupted development is blocked after reopening SQLite', async t => {
  const app = await fixture(t)
  app.send('修复缺陷｜订单\n需求正文：更新状态\n验收条件：旧数据兼容')
  app.store().transaction(() => {
    const [task] = app.store().inStage('design_queued')
    task.stage = 'developing'
    task.attempt = { id: 'interrupted-development', kind: 'developing', status: 'running', startedAt: Date.now() }
    app.store().save(task)
  })
  app.restart()
  const [blocked] = app.store().inStage('blocked')
  assert.equal(blocked.attempt.status, 'error')
  assert.equal(blocked.attempt.stopReason, 'interrupted')
  assert.ok(blocked.attempt.finishedAt >= blocked.attempt.startedAt)
  app.restart()
  assert.equal(app.store().get(blocked.id).revision, blocked.revision)
  await app.publish()
  assert.match(app.card().text, /上次运行中断/)
  assert.equal(app.attempts.length, 0)
})
