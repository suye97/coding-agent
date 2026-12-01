import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { inspectRepository, validateProjects } from '../electron/project.ts'

const exec = promisify(execFile)

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'feishu-project-config-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'repo')
  const remote = join(directory, 'remote.git')
  await mkdir(path)
  const git = async (cwd, ...args) => (await exec('git', args, { cwd })).stdout.trim()
  await git(directory, 'init', '--bare', remote)
  await git(path, 'init', '-b', 'master')
  await git(path, 'config', 'user.email', 'test@example.test')
  await git(path, 'config', 'user.name', 'Test')
  await writeFile(join(path, 'project.txt'), 'baseline\n')
  await git(path, 'add', '--', 'project.txt')
  await git(path, 'commit', '-m', 'Initial')
  return { directory, path, remote, git }
}

test('repository inspection reads the actual remote master and save overwrites automatic fields', async t => {
  const { path, remote, git } = await fixture(t)
  await git(path, 'remote', 'add', 'origin', remote)
  await git(path, 'push', 'origin', 'master')

  const inspected = await inspectRepository(path)
  assert.equal(inspected.remote, 'origin')
  assert.equal(inspected.baseBranch, 'master')
  assert.ok(inspected.branches.includes('master'))

  const [validated] = await validateProjects([{
    name: 'Orders', aliases: ['orders-api'], path,
    remote: 'forged-remote', baseBranch: 'forged-branch', checks: [],
  }])
  assert.equal(validated.remote, 'origin')
  assert.equal(validated.baseBranch, 'master')

  await git(path, 'remote', 'add', 'upstream', remote)
  assert.equal((await inspectRepository(path, 'upstream')).remote, 'upstream')
  assert.equal((await inspectRepository(path)).remote, 'origin')
})

test('a single non-origin remote is selected without manual input', async t => {
  const { path, remote, git } = await fixture(t)
  await git(path, 'remote', 'add', 'upstream', remote)
  await git(path, 'push', 'upstream', 'master')
  const inspected = await inspectRepository(path)
  assert.equal(inspected.remote, 'upstream')
  assert.equal(inspected.baseBranch, 'master')
})

test('ambiguous, missing and incomplete remotes fail without silently choosing a target', async t => {
  const { path, remote, git } = await fixture(t)
  await assert.rejects(inspectRepository(path), /没有配置 Git 远程/)

  await git(path, 'remote', 'add', 'upstream', remote)
  await git(path, 'remote', 'add', 'backup', remote)
  await assert.rejects(inspectRepository(path), /多个远程且没有 origin/)

  await git(path, 'remote', 'remove', 'backup')
  await assert.rejects(inspectRepository(path), /远程 upstream 不存在交付基线 master/)
})

test('the local delivery baseline is still required even when a remote is configured', async t => {
  const { path, remote, git } = await fixture(t)
  await git(path, 'remote', 'add', 'origin', remote)
  await git(path, 'push', 'origin', 'master')
  await git(path, 'checkout', '-b', 'main')
  await git(path, 'branch', '-D', 'master')
  await assert.rejects(inspectRepository(path), /本地仓库不存在交付基线 master/)
})
