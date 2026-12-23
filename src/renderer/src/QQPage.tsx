import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Plus, Users, User, Trash2 } from 'lucide-react'
import type { QQBotConfig, QQBotTarget, QQEdit } from '../../shared/types'
import { Modal } from './Controls'
import './qq.css'

type Bot = QQBotConfig['bots'][number]
type Save = (change: QQEdit) => Promise<boolean>
type Confirmation = { title: string; detail: string; run: () => Promise<unknown> }

export function QQPage({ notice }: { notice: (message: string) => void }) {
  const [bots, setBots] = useState<Bot[]>()
  const [selected, select] = useState<string>()
  const [confirm, ask] = useState<Confirmation>()
  const [busy, setBusy] = useState(false)
  const revision = useRef(0)

  async function refresh() {
    const request = ++revision.current
    const result = await window.qqBots.config()
    if (request === revision.current) setBots(result.bots)
    return result.bots
  }
  useEffect(() => {
    const load = () => void refresh().catch(() => notice('读取本机 QQ 配置失败'))
    load()
    return window.mercariPulse.onMonitorEvent(event => {
      if (event.type === 'qq-config') load()
    })
  }, [])

  async function run(work: () => Promise<unknown>) {
    setBusy(true)
    try {
      await work()
      return true
    } catch (error) {
      notice(error instanceof Error ? error.message : '操作失败，请重试')
      return false
    } finally {
      setBusy(false)
    }
  }
  const save: Save = change => run(async () => {
    await window.qqBots.edit(change)
    const updated = await refresh()
    if (change.kind === 'account') {
      select(updated.find(b => b.appId === change.appId.trim())?.id)
      notice('账号已保存到本机')
    }
    if (change.kind === 'delete') select(undefined)
  })
  const bot = selected === '' ? undefined : bots?.find(b => b.id === selected) ?? bots?.[0]
  return <div className="page qq-page">
    <header>
      <div><h1>QQ 机器人</h1><p>账号与绑定仅保存在本机。停用后将停止收取指令和推送，关键词监控照常运行。</p></div>
      <button className="secondary-button" disabled={busy} onClick={() => select('')}><Plus />添加账号</button>
    </header>
    {bots && <div className="qq-layout">
      <aside aria-label="机器人账号">
        {bots.map(b => <button key={b.id} aria-pressed={bot?.id === b.id} disabled={busy} onClick={() => select(b.id)}>
          <strong>{b.appId || '未填写 AppID'}</strong>
          <small>{b.enabled ? '已启用' : '已停用'} · {b.targets.length} 个目标</small>
        </button>)}
        {!bot && <button aria-pressed="true">新账号</button>}
      </aside>
      <fieldset disabled={busy} className="qq-settings" key={bot?.id ?? 'new'}>
        <div className="qq-line">
          <h2>{bot ? '账号设置' : '添加机器人'}</h2>
          {bot && <>
            <span className={bot.status === '已连接' ? 'qq-online' : ''} role="status">{bot.status}</span>
            {bot.enabled && bot.status !== '已连接' && <button className="secondary-button"
              onClick={() => void save({ kind: 'enable', id: bot.id, enabled: true })}>重新连接</button>}
            {bot.enabled
              ? <button className="secondary-button" onClick={() => void save({ kind: 'enable', id: bot.id, enabled: false })}>停用账号</button>
              : <button className="primary" disabled={!bot.secretConfigured} onClick={() => ask({
                  title: '启用这个账号？',
                  detail: '启用后将接收指令，向 ' + bot.targets.filter(t => t.label && t.enabled).length +
                    ' 个已绑定且启用的目标推送上新与旧品更新。下次启动将自动连接。请先核对下方目标。',
                  run: () => save({ kind: 'enable', id: bot.id, enabled: true })
                })}>启用账号</button>}
          </>}
        </div>
        <form className="qq-credentials" onSubmit={async event => {
          event.preventDefault()
          const form = event.currentTarget
          const data = new FormData(form)
          if (await save({ kind: 'account', id: bot?.id, appId: String(data.get('appId')), appSecret: String(data.get('secret')) }))
            form.reset()
        }}>
          <label>AppID<input name="appId" required inputMode="numeric" defaultValue={bot?.appId} readOnly={!!bot?.appId}
            placeholder="QQ 开放平台 AppID" /></label>
          <label>AppSecret<input name="secret" type="password" autoComplete="new-password" disabled={bot?.enabled}
            placeholder={bot?.secretConfigured ? '已加密保存，留空保留' : '使用系统加密存储'} /></label>
          {!bot?.enabled && <button className="secondary-button">保存账号</button>}
        </form>
        {bot && <>
          <div className="qq-line">
            <button className="secondary-button" disabled={!bot.enabled} onClick={() => void run(async () => {
              const result = await window.qqBots.panels(bot.id)
              notice('指令面板已同步，新增 ' + result.created + ' 个，更新 ' + result.updated + ' 个')
            })}>同步 QQ 指令面板</button>
            <button className="secondary-button" disabled={!bot.enabled} onClick={() => ask({
              title: '发送 QQ 测试消息？', detail: '将向此账号下所有已绑定且启用的目标发送一条测试消息。',
              run: () => run(async () => {
                const result = await window.qqBots.test(bot.id)
                notice('测试推送成功 ' + result.delivered + ' 个，失败 ' + result.failed + ' 个')
              })
            })}>发送 QQ 测试消息</button>
            {!bot.enabled && <button className="text-button danger" onClick={() => ask({
              title: '删除此账号？', detail: '本机密钥、绑定和此账号的订阅将一并删除。监控任务会保留。',
              run: () => save({ kind: 'delete', id: bot.id })
            })}><Trash2 />删除账号</button>}
          </div>
          <h2>推送目标</h2>
          <p>启用后私聊机器人或在群里 @ 机器人，发送 <code>/bind 名称</code> 即可绑定。也可以手动填写开放平台的 openid。</p>
          <TargetForm bot={bot} save={save} />
          {bot.targets.map(target => <section className="qq-target" key={target.id}>
            <div className="qq-line">
              {target.type === 'group' ? <Users /> : <User />}
              <strong>{target.label || '未绑定'}</strong>
              <span>{target.type === 'group' ? '群聊' : '私聊'} · {target.targetId}</span>
              <button className="text-button danger" onClick={() => ask({
                title: '移除此目标？', detail: '同时移除该会话的订阅，不影响其他会话或本机监控。',
                run: () => save({ kind: 'removeTarget', id: bot.id, target: target.id })
              })}>移除目标</button>
            </div>
            <TargetForm key={target.label + target.enabled} bot={bot} target={target} save={save} />
            {target.label && <Subscriptions target={target} save={save} />}
          </section>)}
          <p>发送 <code>/add 关键词 exclude 屏蔽词1、屏蔽词2</code> 订阅。用 <code>/list</code> 查看、<code>/remove 关键词</code> 移除、<code>/clear</code> 清空，或发送 <code>/help</code> 查看帮助。</p>
          <p>新建的专用监控任务标为「仅本机」，不导出或同步。已有同名普通任务会继续使用原来的设置。</p>
        </>}
      </fieldset>
    </div>}
    {confirm && <Modal title={confirm.title} onClose={() => ask(undefined)}>
      <p>{confirm.detail}</p>
      <div className="qq-confirm">
        <button className="secondary-button" onClick={() => ask(undefined)}>取消</button>
        <button className="primary" onClick={() => { ask(undefined); void confirm.run() }}>确认</button>
      </div>
    </Modal>}
  </div>
}

function TargetForm({ bot, target, save }: { bot: Bot; target?: QQBotTarget; save: Save }) {
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const targetId = target?.targetId ?? String(data.get('openid')).trim()
    const type = target?.type ?? (data.get('scope') === 'group' ? 'group' : 'c2c')
    const ok = await save({ kind: 'target', id: bot.id, target: target?.id, targetId, type, label: String(data.get('label')),
      enabled: data.has('enabled') })
    if (ok && !target) form.reset()
  }
  return <form className="qq-line" onSubmit={submit}>
    {!target && <>
      <select name="scope" aria-label="目标类型"><option value="group">群聊</option><option value="c2c">私聊</option></select>
      <input name="openid" required placeholder="group_openid / openid" />
    </>}
    <input name="label" placeholder="绑定名称" defaultValue={target?.label} />
    <label><input name="enabled" type="checkbox" defaultChecked={target?.enabled ?? true} />启用目标</label>
    <button className="secondary-button">{target ? '保存目标' : '添加目标'}</button>
  </form>
}

function Subscriptions({ target, save }: { target: QQBotTarget; save: Save }) {
  const [keyword, setKeyword] = useState('')
  const [terms, setTerms] = useState('')
  const fields = { id: target.botId, target: target.id }
  return <>
    {target.keywords.map(entry => <div key={entry.keyword} className="qq-line qq-subscription">
      <strong>{entry.keyword}</strong>
      <span>{entry.excludeKeywords.length ? '屏蔽 ' + entry.excludeKeywords.join('、') : '无屏蔽词'}</span>
      <button className="text-button" onClick={() => {
        setKeyword(entry.keyword)
        setTerms(entry.excludeKeywords.join('、'))
      }}>编辑</button>
      <button className="text-button danger" onClick={() => void save({ ...fields, kind: 'unsubscribe', keyword: entry.keyword })}>取消订阅</button>
    </div>)}
    <form className="qq-line" onSubmit={async event => {
      event.preventDefault()
      if (await save({ ...fields, kind: 'subscribe', keyword, excludeKeywords: terms.split(/[、，,]/) })) {
        setKeyword('')
        setTerms('')
      }
    }}>
      <input required value={keyword} onChange={e => setKeyword(e.target.value)} placeholder="关键词" />
      <input value={terms} onChange={e => setTerms(e.target.value)} placeholder="屏蔽词，用顿号分隔" />
      <button className="secondary-button">{target.keywords.some(k => k.keyword.toLowerCase() === keyword.trim().toLowerCase())
        ? '更新屏蔽词' : '添加订阅'}</button>
    </form>
  </>
}
