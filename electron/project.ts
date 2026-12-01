import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import { formatRemoteFailure } from '../src/repository.js'
import type { ProjectConfig } from './shared.js'

const exec = promisify(execFile)
async function git(path: string, ...args: string[]) {
  const { stdout } = await exec('git', ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '--no-pager', ...args], {
    cwd: path, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  })
  return stdout.trimEnd()
}

function selectRemote(remotes: string[], preferred?: string) {
  if (preferred && remotes.includes(preferred)) return preferred
  if (remotes.includes('origin')) return 'origin'
  if (remotes.length === 1) return remotes[0]
  if (!remotes.length) throw new Error('仓库没有配置 Git 远程，请先配置 origin。')
  throw new Error('仓库存在多个远程且没有 origin，无法自动确定交付远程。')
}

export async function inspectRepository(input: string, preferredRemote?: string) {
  if (!input || input !== input.trim() || !isAbsolute(input)) throw new Error('请选择绝对路径的 Git 仓库根目录。')
  const path = await realpath(input)
  const [top, bare, branchOutput, remoteOutput] = await Promise.all([
    git(path, 'rev-parse', '--show-toplevel'), git(path, 'rev-parse', '--is-bare-repository'),
    git(path, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'), git(path, 'remote'),
  ])
  if (bare !== 'false' || resolve(path) !== resolve(await realpath(top))) throw new Error('请选择 Git 工作仓库的根目录。')
  const branches = branchOutput ? branchOutput.split(/\r?\n/u) : []
  const remotes = remoteOutput ? remoteOutput.split(/\r?\n/u) : []
  const remote = selectRemote(remotes, preferredRemote)
  const baseBranch = 'master'
  if (!branches.includes(baseBranch)) throw new Error('本地仓库不存在交付基线 master。')

  let remoteMaster = ''
  try {
    const urls = (await git(path, 'remote', 'get-url', '--push', '--all', remote)).split(/\r?\n/u).filter(Boolean)
    if (urls.length !== 1) throw new Error(`远程 ${remote} 必须只有一个推送地址。`)
    remoteMaster = await git(path, '-c', 'protocol.ext.allow=never', 'ls-remote', '--refs', '--heads', '--', urls[0], 'refs/heads/master')
  } catch (error) {
    if (error instanceof Error && error.message.includes('必须只有一个推送地址')) throw error
    throw formatRemoteFailure(remote, ['ls-remote'], error)
  }
  if (!remoteMaster.split(/\r?\n/u).some(line => line.endsWith('\trefs/heads/master'))) {
    throw new Error(`远程 ${remote} 不存在交付基线 master。`)
  }
  return { path, name: basename(path), branches, remotes, baseBranch, remote }
}

export async function validateProjects(projects: ProjectConfig[]) {
  const names = new Set<string>()
  const paths = new Set<string>()
  const validated: ProjectConfig[] = []
  for (const project of projects) {
    const repository = await inspectRepository(project.path, project.remote)
    if (paths.has(repository.path)) throw new Error('仓库路径不能重复。')
    paths.add(repository.path)
    for (const name of [project.name, ...project.aliases]) {
      const key = name.trim().toLowerCase()
      if (!key || names.has(key)) throw new Error('项目名或别名不能为空或重复。')
      names.add(key)
    }
    validated.push({ ...project, path: repository.path, baseBranch: repository.baseBranch, remote: repository.remote })
  }
  return validated
}
