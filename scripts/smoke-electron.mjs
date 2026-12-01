import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { _electron } from 'playwright-core'
import electron from 'electron'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { smokePackagedAgent } from './smoke-packaged-agent.mjs'

const exec = promisify(execFile)
const directory = await mkdtemp(join(tmpdir(), 'delivery-desktop-smoke-'))
const screenshots = join(process.cwd(), 'test-results')
await mkdir(screenshots, { recursive: true })
let application
const packaged = Boolean(process.env.ELECTRON_EXECUTABLE)
const evidenceCommit = process.env.FEISHU_OPERATION_VALIDATION && process.env.FEISHU_VALIDATED_COMMIT
const observe = (step, observed) => {
  if (evidenceCommit) console.log(`FEISHU_AGENT_OBSERVATION ${JSON.stringify({ commit: evidenceCommit, step, observed })}`)
}
try {
  const repository = join(directory, 'repository')
  const remote = join(directory, 'remote.git')
  const userData = join(directory, 'user-data')
  await mkdir(repository)
  await mkdir(userData, { recursive: true })
  const git = (cwd, ...args) => exec('git', args, { cwd })
  await git(directory, 'init', '--bare', remote)
  await git(repository, 'init', '-b', 'master')
  await git(repository, 'config', 'user.email', 'smoke@example.test')
  await git(repository, 'config', 'user.name', 'Desktop Smoke')
  await writeFile(join(repository, 'fixture.txt'), 'baseline\n')
  await git(repository, 'add', '--', 'fixture.txt')
  await git(repository, 'commit', '-m', 'Initial fixture')
  await git(repository, 'remote', 'add', 'origin', remote)
  await git(repository, 'push', 'origin', 'master')
  assert.ok((await git(remote, 'rev-parse', '--verify', 'refs/heads/master')).stdout.trim())
  await writeFile(join(userData, 'settings.json'), JSON.stringify({
    enabled: false, appId: '', userId: '', dataDirectory: join(directory, 'tasks'),
    model: { baseUrl: 'https://example.invalid', name: 'smoke-model' },
    projects: [],
  }))

  const sandboxArgs = process.env.ELECTRON_NO_SANDBOX === '1' ? ['--no-sandbox'] : []
  application = await _electron.launch({
    executablePath: process.env.ELECTRON_EXECUTABLE || electron,
    chromiumSandbox: !sandboxArgs.length,
    args: packaged ? [...sandboxArgs, `--user-data-dir=${userData}`] : [...sandboxArgs, '.', `--user-data-dir=${userData}`],
    timeout: 30_000,
  })
  const page = await application.firstWindow()
  const errors = []
  page.on('pageerror', error => { errors.push(error.message); console.error('Renderer:', error.message) })
  page.on('console', message => { if (message.type() === 'error') console.error('Console:', message.text()) })
  console.log('Window URL:', page.url())
  await page.waitForLoadState('domcontentloaded')
  await page.getByRole('heading', { name: '需求交付台', exact: true }).waitFor({ timeout: 20_000 })
  await page.screenshot({ path: join(screenshots, 'desktop-home.png') })
  const bridge = await page.evaluate(async () => ({
    available: Boolean(window.desktop),
    config: await window.desktop.getConfig(),
    tasks: await window.desktop.listTasks(),
  }))
  if (!bridge.available || bridge.config.enabled || bridge.tasks.items.length) throw new Error('Electron IPC initial state is invalid')
  assert.deepEqual(bridge.config.projects, [])
  const isolated = await page.evaluate(() => typeof process === 'undefined' && typeof require === 'undefined')
  if (!isolated) throw new Error('Renderer has unexpected Node.js access')
  observe(1, '已启动桌面应用；隔离测试仓库的 origin 远程和 master 引用均已通过 Git 实际核对。')
  await page.getByTitle('设置').click()
  await page.getByRole('dialog', { name: '应用设置' }).waitFor()
  await page.getByRole('button', { name: '模型', exact: true }).click()
  await page.getByText('Claude Agent SDK', { exact: true }).waitFor()
  await page.getByRole('button', { name: '项目仓库', exact: true }).click()
  await page.locator('.project-list').waitFor({ state: 'attached' })
  await page.getByText('尚未添加项目仓库。', { exact: true }).waitFor()
  observe(2, '设置的项目仓库页已显示列表容器和空状态，没有内联仓库表单。')
  await application.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, repository)
  await page.getByRole('button', { name: '添加仓库', exact: true }).click()
  const modal = page.getByRole('dialog', { name: '编辑仓库', exact: true })
  await modal.waitFor()
  await modal.getByText('origin / master', { exact: true }).waitFor()
  await modal.getByLabel('项目名称', { exact: true }).fill('Smoke project')
  await modal.getByRole('button', { name: '确定', exact: true }).click()
  await modal.waitFor({ state: 'hidden' })
  const projectItem = page.locator('.project-list-item').filter({ hasText: 'Smoke project' })
  await projectItem.waitFor()
  await projectItem.getByText('origin / master', { exact: true }).waitFor()
  observe(3, '通过目录选择打开新增弹窗，填写项目名并确定后，列表出现 Smoke project，自动显示 origin / master。')
  await page.screenshot({ path: join(screenshots, 'desktop-settings.png') })

  await projectItem.getByRole('button', { name: '编辑 Smoke project', exact: true }).click()
  await modal.waitFor()
  await modal.getByText('origin / master', { exact: true }).waitFor()
  assert.equal(await modal.getByLabel('项目名称', { exact: true }).inputValue(), 'Smoke project')
  assert.equal(await modal.getByLabel('仓库路径', { exact: true }).inputValue(), repository)
  await modal.getByText('固定项目检查（可选）', { exact: true }).waitFor()
  assert.equal(await modal.getByLabel('基线分支', { exact: true }).count(), 0)
  assert.equal(await modal.getByLabel('远程', { exact: true }).count(), 0)
  observe(4, '编辑弹窗显示正确名称、仓库路径、origin / master 和可选项目检查，且不存在基线分支或远程输入框。')
  await page.screenshot({ path: join(screenshots, 'desktop-repository-editor.png') })
  await modal.getByLabel('项目名称', { exact: true }).fill('Cancelled name')
  await modal.getByRole('button', { name: '取消', exact: true }).click()
  await modal.waitFor({ state: 'hidden' })
  await projectItem.getByText('Smoke project', { exact: true }).waitFor()

  await projectItem.getByRole('button', { name: '编辑 Smoke project', exact: true }).click()
  assert.equal(await modal.getByLabel('项目名称', { exact: true }).inputValue(), 'Smoke project')
  await modal.getByLabel('别名').fill('smoke-alias')
  await modal.getByRole('button', { name: '确定', exact: true }).click()
  await modal.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '保存设置', exact: true }).click()
  await page.getByRole('dialog', { name: '应用设置' }).waitFor({ state: 'hidden' })
  const restarted = await page.evaluate(() => window.desktop.getConfig())
  if (restarted.enabled) throw new Error('Smoke test must keep Feishu disabled')
  assert.equal(restarted.projects[0]?.remote, 'origin')
  assert.equal(restarted.projects[0]?.baseBranch, 'master')
  assert.deepEqual(restarted.projects[0]?.aliases, ['smoke-alias'])

  await page.getByTitle('设置').click()
  await page.getByRole('button', { name: '项目仓库', exact: true }).click()
  await projectItem.getByRole('button', { name: '编辑 Smoke project', exact: true }).click()
  assert.equal(await modal.getByLabel('别名').inputValue(), 'smoke-alias')
  assert.equal(await modal.getByLabel('项目名称', { exact: true }).inputValue(), 'Smoke project')
  assert.equal(await modal.getByLabel('仓库路径', { exact: true }).inputValue(), repository)
  await modal.getByText('origin / master', { exact: true }).waitFor()
  observe(5, '修改别名并保存后，重新打开编辑弹窗可见别名、名称和路径均已持久化，自动远程/基线保持 origin / master；此前取消未污染名称。')
  await modal.getByRole('button', { name: '取消', exact: true }).click()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  if (errors.length) throw new Error(errors.join('\n'))
  if (packaged && process.platform === 'win32') await smokePackagedAgent(application, directory)
  await writeFile(join(screenshots, 'desktop-smoke.json'), JSON.stringify({ ok: true, ipc: true, rendererIsolated: isolated, configSaveRestart: true, repositoryListModal: true, initialTasks: 0, settingsTabs: ['channel', 'model', 'projects'], screenshots: ['desktop-home.png', 'desktop-settings.png', 'desktop-repository-editor.png'] }, null, 2))
  console.log('Electron smoke passed: main, preload, React, IPC, settings tabs and repository editing')
} finally {
  await application?.close()
  await rm(directory, { recursive: true, force: true })
}
