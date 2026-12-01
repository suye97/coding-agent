import { useState } from 'react'
import type { ConfigInput, ProjectCheck, ProjectConfig, PublicConfig } from '../electron/shared'
import { Icon } from './Icon.js'

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback
}

function ProjectEditor({ project, onClose, onCommit }: { project: ProjectConfig; onClose: () => void; onCommit: (project: ProjectConfig) => void }) {
  const [draft, setDraft] = useState(project)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const update = (patch: Partial<ProjectConfig>) => setDraft(current => ({ ...current, ...patch }))
  const updateCheck = (index: number, patch: Partial<ProjectCheck>) => update({ checks: draft.checks.map((check, position) => position === index ? { ...check, ...patch } : check) })
  const choosePath = async () => {
    const path = await window.desktop.chooseProject()
    if (path) update({ path })
  }
  const submit = async () => {
    setSaving(true)
    setMessage('')
    try {
      const info = await window.desktop.inspectProject(draft.path, draft.remote)
      onCommit({
        ...draft,
        path: String(info.path ?? draft.path),
        baseBranch: String(info.baseBranch ?? ''),
        remote: String(info.remote ?? ''),
      })
    } catch (error) {
      setMessage(errorMessage(error, '无法读取 Git 仓库配置。'))
    } finally {
      setSaving(false)
    }
  }
  return <div className="project-modal-layer" onMouseDown={event => { if (event.target === event.currentTarget && !saving) onClose() }}>
    <section className="project-modal" role="dialog" aria-modal="true" aria-label="编辑仓库">
      <header><div><h3>编辑仓库</h3><p>修改项目匹配信息和交付检查。</p></div><button className="icon-button" onClick={onClose} disabled={saving} aria-label="关闭仓库编辑"><Icon name="close" /></button></header>
      <div className="settings-body project-modal-body">
        <label>项目名称<input value={draft.name} onChange={event => update({ name: event.target.value })} /></label>
        <label>别名<small>用英文逗号分隔</small><input value={draft.aliases.join(',')} onChange={event => update({ aliases: event.target.value.split(',').map(value => value.trim()).filter(Boolean) })} /></label>
        <div className="project-path-field"><label>仓库路径</label><div className="project-path-control"><input aria-label="仓库路径" value={draft.path} onChange={event => update({ path: event.target.value })} /><button className="secondary" onClick={choosePath} disabled={saving}>重新选择</button></div></div>
        <div className="repository-auto"><span>远程 / 基线分支</span><strong>{draft.remote && draft.baseBranch ? `${draft.remote} / ${draft.baseBranch}` : '确认时自动识别'}</strong><p>由主进程查询 Git 远程，确认时重新校验，无需手动输入。</p></div>
        <div className="checks-editor"><div className="project-editor-top"><div><strong>固定项目检查（可选）</strong><p>用于交付验证，不会从 Git 自动推断。</p></div><button onClick={() => update({ checks: [...draft.checks, { label: '回归检查', kind: 'command', command: 'node', args: [], timeoutMs: 120000 }] })}>添加检查</button></div>
          {!draft.checks.length && <p className="form-note">尚未配置项目检查。</p>}
          {draft.checks.map((check, checkIndex) => <div className="check-editor" key={checkIndex}>
            <div className="field-row"><label>检查名称<input value={check.label} onChange={event => updateCheck(checkIndex, { label: event.target.value })} /></label><label>类型<select value={check.kind ?? 'command'} onChange={event => updateCheck(checkIndex, { kind: event.target.value as 'command' | 'operation' })}><option value="command">固定命令</option><option value="operation">操作证据</option></select></label></div>
            <label>可执行文件<input value={check.command} onChange={event => updateCheck(checkIndex, { command: event.target.value })} /></label>
            <label>参数<small>每行一个，不经过 shell</small><textarea value={check.args.join('\n')} onChange={event => updateCheck(checkIndex, { args: event.target.value.split(/\r?\n/u).filter(Boolean) })} /></label>
            <label>超时（毫秒）<input type="number" min={1} max={600000} value={check.timeoutMs} onChange={event => updateCheck(checkIndex, { timeoutMs: Number(event.target.value) })} /></label>
            <button className="remove-check" onClick={() => update({ checks: draft.checks.filter((_, position) => position !== checkIndex) })}>移除此检查</button>
          </div>)}
        </div>
      </div>
      <footer><span className="save-message">{message}</span><button className="secondary" onClick={onClose} disabled={saving}>取消</button><button className="primary" disabled={saving} onClick={submit}>{saving ? '正在识别' : '确定'}</button></footer>
    </section>
  </div>
}

export function SettingsDrawer({ config, onClose, onSave }: { config: PublicConfig; onClose: () => void; onSave: (input: ConfigInput) => Promise<void> }) {
  const [form, setForm] = useState<ConfigInput>({ enabled: config.enabled, appId: config.appId, userId: config.userId, dataDirectory: config.dataDirectory, tapdCardSource: config.tapdCardSource ?? { chatId: '', senderId: '', operatorId: '' }, model: { baseUrl: config.model.baseUrl, name: config.model.name }, projects: config.projects })
  const [section, setSection] = useState<'channel' | 'model' | 'projects'>('channel')
  const [editor, setEditor] = useState<{ index: number | null; project: ProjectConfig } | null>(null)
  const [adding, setAdding] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const update = (patch: Partial<ConfigInput>) => setForm(current => ({ ...current, ...patch }))
  const addProject = async () => {
    setAdding(true)
    setMessage('')
    try {
      const path = await window.desktop.chooseProject()
      if (!path) return
      const info = await window.desktop.inspectProject(path)
      setEditor({ index: null, project: { name: String(info.name ?? ''), path: String(info.path ?? path), aliases: [], baseBranch: String(info.baseBranch ?? ''), remote: String(info.remote ?? ''), checks: [] } })
    } catch (error) {
      setMessage(errorMessage(error, '请选择本机 Git 仓库的根目录。'))
    } finally {
      setAdding(false)
    }
  }
  const commitProject = (project: ProjectConfig) => {
    if (editor) update({ projects: editor.index === null ? [...form.projects, project] : form.projects.map((current, index) => index === editor.index ? project : current) })
    setEditor(null)
  }
  const submit = async () => {
    setSaving(true); setMessage('')
    try { await onSave(form); onClose() } catch (error) { setMessage(errorMessage(error, '配置保存失败。')) } finally { setSaving(false) }
  }
  return <>
    <div className="drawer-layer" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <aside className="settings-drawer" role="dialog" aria-modal="true" aria-label="应用设置">
        <header><div><h2>设置</h2><p>渠道、模型与目标仓库</p></div><button className="icon-button" onClick={onClose} aria-label="关闭设置"><Icon name="close" /></button></header>
        <nav>{([['channel', '飞书渠道'], ['model', '模型'], ['projects', '项目仓库']] as const).map(([id, label]) => <button key={id} className={section === id ? 'active' : ''} onClick={() => setSection(id)}>{label}</button>)}</nav>
        <div className="settings-body">
          {section === 'channel' && <>
            <label className="toggle-row"><div><strong>接收并处理飞书需求</strong><span>保存后启动长连接；任务在本地持续运行。</span></div><input type="checkbox" checked={form.enabled} onChange={event => update({ enabled: event.target.checked })} /></label>
            <label>App ID<input value={form.appId} onChange={event => update({ appId: event.target.value })} placeholder="cli_…" autoComplete="off" /></label>
            <label>App Secret<input type="password" onChange={event => update({ appSecret: event.target.value })} placeholder={config.appSecretConfigured ? '已保存，留空保持不变' : '输入飞书应用密钥'} autoComplete="new-password" /></label>
            <label>操作人 Open ID<textarea value={form.userId} onChange={event => update({ userId: event.target.value })} placeholder="ou_…；多个 ID 用英文逗号分隔" /></label>
            <label>本地数据目录<input value={form.dataDirectory} onChange={event => update({ dataDirectory: event.target.value })} placeholder="留空使用应用数据目录" /></label>
            <details className="tapd-settings"><summary>TAPD 群卡片来源（可选）</summary>
              <p className="form-note">只让指定群中的指定机器人卡片创建任务，操作人必须是真人 Open ID。</p>
              {config.lastGroupCard && <button className="secondary source-fill" onClick={() => update({ tapdCardSource: { chatId: config.lastGroupCard!.chatId, senderId: config.lastGroupCard!.senderId, operatorId: form.tapdCardSource?.operatorId ?? '' } })}>填入最近收到的群卡片来源</button>}
              <label>群 ID<input value={form.tapdCardSource?.chatId ?? ''} onChange={event => update({ tapdCardSource: { ...form.tapdCardSource!, chatId: event.target.value } })} placeholder="oc_…" /></label>
              <label>机器人发送方 ID<input value={form.tapdCardSource?.senderId ?? ''} onChange={event => update({ tapdCardSource: { ...form.tapdCardSource!, senderId: event.target.value } })} /></label>
              <label>任务操作人 Open ID<input value={form.tapdCardSource?.operatorId ?? ''} onChange={event => update({ tapdCardSource: { ...form.tapdCardSource!, operatorId: event.target.value } })} placeholder="ou_…" /></label>
            </details>
            <p className="form-note">密钥由操作系统加密保存，不会出现在任务记录或模型输出中。</p>
          </>}
          {section === 'model' && <>
            <div className="settings-intro"><h3>Claude Agent SDK</h3><p>应用直接启动独立 Agent 进程。Base URL 需要与 Anthropic API 兼容。</p></div>
            <label>Base URL<input value={form.model.baseUrl} onChange={event => update({ model: { ...form.model, baseUrl: event.target.value } })} placeholder="https://api.anthropic.com" autoComplete="off" /></label>
            <label>模型名称<input value={form.model.name} onChange={event => update({ model: { ...form.model, name: event.target.value } })} placeholder="claude-opus-5-5" autoComplete="off" /></label>
            <label>API Key<input type="password" onChange={event => update({ model: { ...form.model, apiKey: event.target.value } })} placeholder={config.model.apiKeyConfigured ? '已保存，留空保持不变' : '输入模型服务密钥'} autoComplete="new-password" /></label>
            <p className="form-note">设计阶段使用只读权限，开发和验证在任务独立 worktree 中运行。</p>
          </>}
          {section === 'projects' && <>
            <div className="project-heading"><p>项目名用于匹配飞书需求；远程与 master 基线由 Git 自动识别。</p><button className="secondary" onClick={addProject} disabled={adding}>{adding ? '正在读取' : '添加仓库'}</button></div>
            {!form.projects.length && <div className="settings-empty">尚未添加项目仓库。</div>}
            <div className="project-list">{form.projects.map((project, index) => <article className="project-list-item" key={`${project.path}-${index}`}>
              <div className="project-list-heading"><div><strong>{project.name || '新项目'}</strong>{project.aliases.length > 0 && <span>别名：{project.aliases.join('、')}</span>}</div><div className="project-list-actions"><button className="secondary" aria-label={`编辑 ${project.name || '新项目'}`} onClick={() => setEditor({ index, project })}>编辑</button><button className="remove-project" aria-label={`移除 ${project.name || '新项目'}`} onClick={() => update({ projects: form.projects.filter((_, position) => position !== index) })}>移除</button></div></div>
              <p className="project-list-path" title={project.path}>{project.path}</p>
              <div className="project-list-meta"><span>{project.remote} / {project.baseBranch}</span><span>{project.checks.length} 项检查</span></div>
            </article>)}</div>
          </>}
        </div>
        <footer><span className="save-message">{message}</span><button className="secondary" onClick={onClose}>取消</button><button className="primary" disabled={saving} onClick={submit}>{saving ? '正在保存' : '保存设置'}</button></footer>
      </aside>
    </div>
    {editor && <ProjectEditor project={editor.project} onClose={() => setEditor(null)} onCommit={commitProject} />}
  </>
}
