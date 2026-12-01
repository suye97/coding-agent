import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { createRepository } from '../src/repository.js'

const exec = promisify(execFile)

test('different local repositories sharing one bare remote serialize the whole master integration', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'feishu-remote-mutex-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const remote = join(directory, 'remote.git')
  const seed = join(directory, 'seed')
  const firstPath = join(directory, 'first')
  const secondPath = join(directory, 'second')
  const git = async (cwd, ...args) => (await exec('git', args, { cwd })).stdout.trim()
  const commitFile = async (cwd, file, content) => {
    await writeFile(join(cwd, file), content)
    await git(cwd, 'add', '--', file)
    await git(cwd, 'commit', '-m', `Update ${file}`)
    return git(cwd, 'rev-parse', 'HEAD')
  }

  await mkdir(seed)
  await git(directory, 'init', '--bare', remote)
  await git(seed, 'init', '-b', 'master')
  await git(seed, 'remote', 'add', 'origin', remote)
  await git(seed, 'config', 'user.email', 'test@example.test')
  await git(seed, 'config', 'user.name', 'Test')
  await commitFile(seed, 'base.txt', 'baseline\n')
  await git(seed, 'push', 'origin', 'master')
  for (const path of [firstPath, secondPath]) {
    const source = path === secondPath ? pathToFileURL(remote).href : remote
    await git(directory, 'clone', '-b', 'master', source, path)
    await git(path, 'config', 'user.email', 'test@example.test')
    await git(path, 'config', 'user.name', 'Test')
  }

  const repository = createRepository(join(directory, 'worktrees'))
  async function preparedDelivery(path, id, file) {
    const task = { id, type: 'feature' }
    const project = { path, baseBranch: 'master', remote: 'origin', checks: [] }
    const controller = new AbortController()
    const input = { task, project, signal: controller.signal }
    task.work = await repository.prepare(input)
    const source = await commitFile(task.work.worktree, file, `${id}\n`)
    const result = await repository.verify(input)
    const pushed = await repository.push({ ...input, result })
    task.work.pushedCommit = pushed.commit
    result.remote = pushed.remote
    return { input, result, source, controller }
  }
  const first = await preparedDelivery(firstPath, 'AAAA1111', 'first.txt')
  const second = await preparedDelivery(secondPath, 'BBBB2222', 'second.txt')
  // Both task commits now diverge from master and therefore require observable candidate verification.
  await commitFile(seed, 'master.txt', 'mainline\n')
  await git(seed, 'push', 'origin', 'master')

  const firstVerification = Promise.withResolvers()
  const releaseFirst = Promise.withResolvers()
  let active = 0
  let maxActive = 0
  let secondVerified = false
  const verify = async (delivery, candidate, gate) => {
    active++
    maxActive = Math.max(maxActive, active)
    try {
      if (gate) {
        firstVerification.resolve()
        await releaseFirst.promise
      }
      return await repository.verify({ ...delivery.input, candidate })
    } finally {
      active--
    }
  }
  const integrate = (delivery, verifyCandidate) => repository.integrate({
    ...delivery.input, result: delivery.result, savedCandidate: undefined,
    recordCandidate() {}, verifyCandidate,
  })
  const firstIntegration = integrate(first, candidate => verify(first, candidate, true))
  await firstVerification.promise
  const secondIntegration = integrate(second, candidate => {
    secondVerified = true
    return verify(second, candidate, false)
  })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(secondVerified, false)
  assert.equal(maxActive, 1)
  second.controller.abort(new Error('取消等待合入锁'))
  await assert.rejects(secondIntegration, /取消等待合入锁/)
  assert.equal(secondVerified, false)

  releaseFirst.resolve()
  const firstMerged = await firstIntegration
  const retrySecond = { ...second, input: { ...second.input, signal: new AbortController().signal } }
  const secondMerged = await integrate(retrySecond, candidate => {
    secondVerified = true
    return verify(retrySecond, candidate, false)
  })
  assert.equal(secondVerified, true)
  assert.equal(maxActive, 1)
  assert.notEqual(firstMerged.commit, secondMerged.commit)
  assert.equal(await git(remote, 'rev-parse', 'refs/heads/master'), secondMerged.commit)
  await git(remote, 'merge-base', '--is-ancestor', first.source, 'master')
  await git(remote, 'merge-base', '--is-ancestor', second.source, 'master')
})
