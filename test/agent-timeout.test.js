import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgent } from '../src/agent.js'

const model = { name: 'test-model', baseUrl: 'https://example.invalid', apiKey: 'test-key' }
const validation = { kind: 'operation', operation: '核对状态', steps: ['执行检查'], expected: '状态正确' }
const plan = { summary: '方案', scope: '范围', risks: '风险', verification: '检查', validation }
const task = {
  id: 'ABCDEF12', type: 'feature', requirement: { body: '增加状态' }, requirementVersion: 1, planVersion: 1,
  work: { worktree: 'D:/isolated', base: 'base', branch: 'feature/ABCDEF12' }, plan,
}
const project = { path: 'D:/repo', checks: [] }

function invoke(runner, stage, signal = new AbortController().signal) {
  const input = { task: structuredClone(task), project, signal, recordRun() {}, recordSession() {}, recordResult() {} }
  if (stage === 'design') return runner.design(input)
  if (stage === 'classify') return runner.reviewValidation({ ...input, validation })
  if (stage === 'develop') return runner.develop(input)
  return runner.verifyOperation({ ...input, commit: 'commit-a', validation })
}

function fixture(stage, execute, timeouts = {}) {
  return createAgent({
    execute, getModel: async () => model, prepareOperation: async () => {},
    verificationStartupTimeoutMs: 1000, verificationIdleTimeoutMs: 1000, verificationTimeoutMs: 1000,
    ...timeouts,
  })
}

for (const stage of ['design', 'classify', 'develop', 'verify']) {
  test(`${stage} aborts when no SDK protocol event arrives before startup budget`, async () => {
    let observedSignal
    const runner = fixture(stage, ({ signal }) => {
      observedSignal = signal
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }, { verificationStartupTimeoutMs: 10 })
    await assert.rejects(invoke(runner, stage), /启动超时/)
    assert.equal(observedSignal.aborted, true)
  })

  test(`${stage} aborts after protocol startup when public output and tools make no progress`, async () => {
    const runner = fixture(stage, request => {
      request.onSession('session-1')
      return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }))
    }, { verificationIdleTimeoutMs: 10 })
    await assert.rejects(invoke(runner, stage), /长时间没有进展/)
  })

  test(`${stage} enforces total budget despite continuous tool activity and cleans timers`, async () => {
    let interval
    const runner = fixture(stage, request => {
      request.onSession('session-1')
      interval = setInterval(() => request.onActivity({ id: 'tool-active', kind: 'other', status: 'running' }), 2)
      return new Promise((_, reject) => request.signal.addEventListener('abort', () => {
        clearInterval(interval)
        reject(request.signal.reason)
      }, { once: true }))
    }, { verificationTimeoutMs: 20 })
    await assert.rejects(invoke(runner, stage), /超过时间上限/)
  })
}

test('public design output resets idle budget without removing the total budget', async () => {
  const runner = fixture('design', async request => {
    request.onSession('session-1')
    for (let index = 0; index < 5; index++) {
      await new Promise(resolve => setTimeout(resolve, 6))
      request.onOutput(`公开进展 ${index}`)
    }
    return { text: JSON.stringify(plan), sessionId: 'session-1', stopReason: 'completed' }
  }, { verificationIdleTimeoutMs: 15, verificationTimeoutMs: 200 })
  assert.deepEqual(await invoke(runner, 'design'), plan)
})

test('a utility-process exit is propagated and the same agent can service a later call', async () => {
  let calls = 0
  const runner = fixture('design', async request => {
    calls++
    request.onSession(`session-${calls}`)
    if (calls === 1) throw new Error('Agent 运行进程已退出 (1)。')
    return { text: JSON.stringify(plan), sessionId: 'session-2', stopReason: 'completed' }
  })
  await assert.rejects(invoke(runner, 'design'), /运行进程已退出/)
  assert.deepEqual(await runner.design({
    task: structuredClone(task), project, signal: new AbortController().signal,
    recordRun() {}, recordSession() {}, recordResult() {},
  }), plan)
  assert.equal(calls, 2)
})
