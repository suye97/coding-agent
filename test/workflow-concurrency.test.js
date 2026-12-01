import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDispatchHandler } from '../src/dispatch.js'
import { openStore } from '../src/store.js'
import { createWorkflow } from '../src/workflow.js'

const userId = 'ou_operator'
const chatId = 'oc_direct'
const validation = { kind: 'checks', reason: '运行工作流回归检查' }
const plan = { summary: '方案', scope: '范围', risks: '风险', verification: '检查', validation }
const definitions = {
  Alpha: { name: 'Alpha', path: 'D:/alpha', repositoryKey: 'alpha', checks: [] },
  Beta: { name: 'Beta', path: 'D:/beta', repositoryKey: 'beta', checks: [] },
  Other: { name: 'Other', path: 'D:/other', repositoryKey: 'other', checks: [] },
}
const delay = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate) {
  const deadline = Date.now() + 2000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, '等待工作流状态超时')
    await delay(5)
  }
}

async function fixture(t, maxConcurrentTasks = 2, heartbeatIntervalMs = 15_000) {
  const directory = await mkdtemp(join(tmpdir(), 'feishu-workflow-concurrency-'))
  const path = join(directory, 'state.sqlite')
  let store = openStore(path)
  let workflow
  let sequence = 0
  let active = 0
  let maxActive = 0
  const activeRepositories = new Map()
  const controls = new Map()
  const errors = []
  const cards = new Map()
  const projects = {
    get: name => definitions[name],
    resolve: name => definitions[name]?.name,
  }
  const runner = {
    design(input) {
      const { task, signal } = input
      const control = Promise.withResolvers()
      active++
      maxActive = Math.max(maxActive, active)
      const repository = task.project
      const repositoryActive = (activeRepositories.get(repository) ?? 0) + 1
      activeRepositories.set(repository, repositoryActive)
      controls.set(task.id, { ...control, input, repositoryActive })
      let abort
      return new Promise((resolve, reject) => {
        abort = () => reject(signal.reason ?? new Error('已取消'))
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
        control.promise.then(resolve, reject)
      }).finally(() => {
        signal.removeEventListener('abort', abort)
        active--
        activeRepositories.set(repository, activeRepositories.get(repository) - 1)
      })
    },
    async reviewValidation({ validation: candidate }) { return candidate },
  }
  const repository = {
    async intent() { throw new Error('本轮测试不进入开发') },
    async prepare() { throw new Error('本轮测试不进入开发') },
  }
  const build = () => createWorkflow({
    store, projects, userId, runner, repository, maxConcurrentTasks, heartbeatIntervalMs,
    onError: error => errors.push(error),
  })
  workflow = build()
  t.after(async () => {
    await workflow.stop()
    store.close()
    await rm(directory, { recursive: true, force: true })
  })
  function send(project) {
    workflow.onMessage({ text: `开发需求｜${project}\n增加状态`, chatId, userId, eventId: `message-${++sequence}` })
    return store.inStage('design_queued').at(-1).id
  }
  async function publishAll() {
    let notice
    while ((notice = store.nextNotice())) {
      const id = notice.task
      await workflow.publish({ async publish(input) {
        cards.set(id, input.card)
        return `om-${id}`
      } })
    }
  }
  function action(id, action, eventId = `action-${++sequence}`) {
    const card = cards.get(id)
    const token = card.actions.find(item => item.label === ({ cancel: '取消', retry: '重试' })[action])?.token
    return workflow.onAction({ eventId, chatId, userId, messageId: `om-${id}`, token })
  }
  return {
    send, publishAll, action, controls, errors,
    store: () => store,
    work: () => workflow.work(),
    stop: () => workflow.stop(),
    detail(id) {
      return createDispatchHandler({ appId: 'state', dataDirectory: directory })(
        'feishuDispatch/detail', { taskId: id }, undefined, { principal: { kind: 'owner' } }).value
    },
    capacity: () => ({ active, maxActive, repositories: Object.fromEntries(activeRepositories) }),
    completeDesign(id) {
      const task = store.get(id)
      task.stage = 'delivered'
      store.save(task)
    },
    async restart() {
      await workflow.stop()
      store.close()
      store = openStore(path)
      workflow = build()
      workflow.recover()
    },
  }
}

test('scheduler overlaps repositories, skips a busy repository and refills the global slot in FIFO order', async t => {
  const app = await fixture(t, 2)
  const first = app.send('Alpha')
  const second = app.send('Beta')
  const third = app.send('Alpha')
  const initial = app.work()
  assert.deepEqual([...app.controls.keys()], [first, second])
  assert.equal(app.store().get(third).stage, 'design_queued')
  assert.equal(app.capacity().maxActive, 2)
  assert.equal(app.capacity().repositories.Alpha, 1)

  app.controls.get(first).resolve(plan)
  await delay(20)
  assert.deepEqual(app.errors, [])
  assert.equal(app.store().get(first).stage, 'queued')
  app.completeDesign(first)
  const refill = app.work()
  await waitFor(() => app.controls.has(third))
  assert.equal(app.store().get(second).stage, 'designing')
  assert.equal(app.capacity().repositories.Alpha, 1)
  assert.equal(app.capacity().maxActive, 2)

  app.controls.get(second).resolve(plan)
  app.controls.get(third).resolve(plan)
  await Promise.all([initial, refill])
  assert.equal(app.store().get(second).stage, 'queued')
  assert.equal(app.store().get(third).stage, 'queued')
  assert.equal(app.capacity().active, 0)
  assert.equal(app.capacity().repositories.Alpha, 0)
  assert.deepEqual(app.errors, [])
})

test('maxConcurrentTasks=1 preserves single-worker fallback across different repositories', async t => {
  const app = await fixture(t, 1)
  const first = app.send('Alpha')
  const second = app.send('Beta')
  const initial = app.work()
  assert.deepEqual([...app.controls.keys()], [first])
  app.controls.get(first).resolve(plan)
  await initial
  assert.deepEqual(app.errors, [])
  assert.equal(app.store().get(first).stage, 'queued')
  app.completeDesign(first)
  const next = app.work()
  assert.deepEqual([...app.controls.keys()], [first, second])
  assert.equal(app.capacity().maxActive, 1)
  app.controls.get(second).resolve(plan)
  await next
  assert.deepEqual(app.errors, [])
})

test('cancelling one running task aborts only that task and rejects its late activity', async t => {
  const app = await fixture(t)
  const cancelled = app.send('Alpha')
  const survivor = app.send('Beta')
  const running = app.work()
  const cancelledAttempt = app.store().get(cancelled).attempt.id
  await app.publishAll()
  assert.equal(app.action(cancelled, 'cancel'), '已记录。')
  await waitFor(() => app.controls.get(cancelled).input.signal.aborted)
  assert.equal(app.controls.get(survivor).input.signal.aborted, false)
  assert.equal(app.store().get(cancelled).stage, 'cancelled')
  assert.equal(app.store().get(survivor).stage, 'designing')

  app.controls.get(cancelled).input.recordOutput('迟到的旧正文')
  app.controls.get(cancelled).input.recordActivity({ id: 'old-tool', kind: 'read', status: 'running' })
  await delay(450)
  assert.equal(app.detail(cancelled).modelOutputs[cancelledAttempt], undefined)
  assert.equal(app.store().get(cancelled).attempt.activities, undefined)
  app.controls.get(survivor).resolve(plan)
  await running
  assert.equal(app.store().get(survivor).stage, 'queued')
  assert.deepEqual(app.errors, [])
})

test('a failed attempt cannot overwrite output or activity after its retry starts', async t => {
  const app = await fixture(t)
  const id = app.send('Alpha')
  const failed = app.work()
  const old = app.controls.get(id)
  old.reject(new Error('设计暂时失败'))
  await failed
  assert.equal(app.store().get(id).stage, 'blocked')
  await app.publishAll()
  assert.equal(app.action(id, 'retry'), '已记录。')

  const retry = app.work()
  const current = app.controls.get(id)
  const currentAttempt = app.store().get(id).attempt.id
  assert.notEqual(currentAttempt, old.input.task.attempt.id)
  current.input.recordOutput('新尝试正文')
  await waitFor(() => app.detail(id).modelOutputs[currentAttempt]?.text === '新尝试正文')
  old.input.recordOutput('旧尝试迟到正文')
  old.input.recordActivity({ id: 'stale-tool', kind: 'command', status: 'error' })
  await delay(450)
  assert.equal(app.detail(id).modelOutputs[currentAttempt].text, '新尝试正文')
  assert.equal(app.store().get(id).attempt.activities, undefined)
  current.resolve(plan)
  await retry
  assert.deepEqual(app.errors, [])
})

test('a failure occupies only its own task and does not block another repository', async t => {
  const app = await fixture(t)
  const failed = app.send('Alpha')
  const survivor = app.send('Beta')
  const running = app.work()
  app.controls.get(failed).reject(new Error('当前任务失败'))
  await waitFor(() => app.store().get(failed).stage === 'blocked')
  assert.equal(app.store().get(survivor).stage, 'designing')
  assert.equal(app.controls.get(survivor).input.signal.aborted, false)
  app.controls.get(survivor).resolve(plan)
  await running
  assert.equal(app.store().get(survivor).stage, 'queued')
  assert.deepEqual(app.errors, [])
})

test('stop aborts every task and startup recovery marks all interrupted attempts retryable', async t => {
  const app = await fixture(t)
  const first = app.send('Alpha')
  const second = app.send('Beta')
  const running = app.work()
  await app.stop()
  await running
  assert.equal(app.controls.get(first).input.signal.aborted, true)
  assert.equal(app.controls.get(second).input.signal.aborted, true)
  assert.equal(app.capacity().active, 0)
  await app.restart()
  for (const id of [first, second]) {
    const task = app.store().get(id)
    assert.equal(task.stage, 'blocked')
    assert.equal(task.failedStage, 'designing')
    assert.equal(task.attempt.status, 'error')
    assert.equal(task.attempt.stopReason, 'interrupted')
  }
})

test('workflow rejects invalid concurrency instead of silently disabling scheduling', () => {
  for (const maxConcurrentTasks of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => createWorkflow({ maxConcurrentTasks }), /任务并发数必须是正整数/)
  }
})

test('duplicate activities do not write and heartbeat changes neither revision, history nor outbox', async t => {
  const app = await fixture(t, 1, 10)
  const id = app.send('Alpha')
  const running = app.work()
  await app.publishAll()
  const before = app.store().get(id)
  const historyLength = app.detail(id).history.length
  const activity = { id: 'tool-read', kind: 'read', status: 'running' }
  app.controls.get(id).input.recordActivity(activity)
  const recorded = app.store().get(id)
  app.controls.get(id).input.recordActivity(activity)
  assert.equal(app.store().get(id).recordedAt, recorded.recordedAt)
  await waitFor(() => (app.store().get(id).attempt.heartbeatAt ?? 0) > 0)
  await delay(35)
  const after = app.store().get(id)
  assert.ok(after.attempt.heartbeatAt > before.attempt.startedAt)
  assert.equal(after.revision, before.revision)
  assert.equal(app.detail(id).history.length, historyLength)
  assert.equal(after.attempt.activities.length, 1)
  assert.equal(app.store().nextNotice(), undefined)
  app.controls.get(id).resolve(plan)
  await running
  assert.deepEqual(app.errors, [])
})
