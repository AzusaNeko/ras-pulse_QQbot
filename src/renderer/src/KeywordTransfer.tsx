import { memo, useEffect, useState } from 'react'
import { Download, Upload } from 'lucide-react'
import {
  changedFields, planKeywords, type KeywordConfig, type KeywordPreview, type KeywordResult, type KeywordRow
} from '../../shared/keyword-config'
import { modeNames } from '../../shared/search-mode'
import { Modal } from './Controls'
import './keyword-transfer.css'

const labels = { new: '新增', same: '相同', conflict: '冲突', invalid: '无效' }
const fields: Record<keyof KeywordConfig, string> = {
  keyword: '关键词', excludeKeyword: '排除词', minPrice: '最低价', maxPrice: '最高价',
  searchMode: '搜索模式', categoryId: '分类 ID', wholeCategory: '监控整类', intervalMs: '检查间隔',
  initialDisplayCount: '初始数量', monitorUpdates: '旧商品更新', windowsNotificationsEnabled: 'Windows 通知', enabled: '任务状态'
}

function display(task: KeywordConfig, key: keyof KeywordConfig) {
  const value = task[key]
  switch (key) {
    case 'searchMode': return modeNames[task.searchMode]
    case 'intervalMs': return task.intervalMs / 1000 + ' 秒'
    case 'minPrice': case 'maxPrice': return value === undefined ? '不限' : value === 0 ? '0（不限）' : '¥' + value
    case 'enabled': return task.enabled ? '启用' : '暂停'
    default: return typeof value === 'boolean' ? (value ? '开启' : '关闭') : value || '无'
  }
}

function ConfigRow({ row, index, adopt, toggle, paused }: {
  row: KeywordRow; index: number; adopt: boolean; toggle: () => void; paused: boolean
}) {
  const keyword = row.kind === 'invalid' ? row.keyword : row.incoming.keyword
  return (
    <article className="keyword-row">
      <div className="keyword-heading">
        <span data-kind={row.kind}>{labels[row.kind]}</span>
        <strong>{index + 1}. {keyword || '未命名任务'}</strong>
        {row.kind === 'conflict' && (
          <select aria-label={keyword + ' 的处理方式'} value={adopt ? 'import' : 'local'} onChange={toggle}>
            <option value="local">保留本机</option>
            <option value="import">采用导入</option>
          </select>
        )}
      </div>
      {row.kind === 'invalid' && <p>{row.reason}</p>}
      {row.kind === 'same' && <p>与本机配置一致，自动跳过</p>}
      {row.kind === 'new' && (
        <p>{(Object.keys(fields) as (keyof KeywordConfig)[]).filter(key =>
          key !== 'keyword' && row.incoming[key] !== undefined && row.incoming[key] !== '' &&
          (key !== 'wholeCategory' || row.incoming.wholeCategory)
        ).map(key => fields[key] + ' ' + display(row.incoming, key)).join(' · ')}</p>
      )}
      {row.kind === 'conflict' && (
        <table>
          <thead><tr><th>差异项</th><th>本机</th><th>导入</th></tr></thead>
          <tbody>
            {changedFields(row.local, row.incoming).map(key => (
              <tr key={key}>
                <th>{fields[key]}</th><td>{display(row.local, key)}</td><td>{display(row.incoming, key)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {paused && row.kind !== 'invalid' && (
        <small className="warning">{display(row.incoming, 'intervalMs')}配额已满，合并后此任务将暂停</small>
      )}
    </article>
  )
}

const pageSize = 40
function Preview({ preview, close, finish }: {
  preview: KeywordPreview; close: () => void; finish: (result: KeywordResult) => void
}) {
  const [adopted, setAdopted] = useState(new Set<number>())
  const [filter, setFilter] = useState<KeywordRow['kind'] | 'all'>('all')
  const [page, setPage] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const plan = planKeywords(preview, adopted)
  const changed = plan.changes.size > 0 || !!preview.favorites?.added
  const rows = preview.rows.map((row, index) => ({ row, index }))
  const visible = rows.filter(({ row }) => filter === 'all' || row.kind === filter)
  const conflicts = rows.filter(({ row }) => row.kind === 'conflict')
  const pages = Math.ceil(visible.length / pageSize)
  const tabs = { all: '全部', ...labels }

  async function confirm() {
    setBusy(true)
    try {
      finish(await window.mercariPulse.mergeKeywordConfig(preview.token, [...adopted]))
    } catch (err) {
      setError(message(err))
      setBusy(false)
    }
  }

  return (
    <Modal title="导入预览" onClose={() => { if (!busy) close() }}>
      <div className="keyword-preview">
        <p>{preview.fileName} · 新任务按文件顺序追加，本机已有任务保留原位置和历史。</p>
        {preview.favorites && <p>收藏将新增 {preview.favorites.added} 件，跳过 {preview.favorites.skipped} 件。按商品 ID 去重，保留本机已有收藏，新增商品将参与状态检查。</p>}
        <fieldset disabled={busy || !!error}>
          <div className="keyword-tabs">
            {(Object.keys(tabs) as (keyof typeof tabs)[]).map(key => (
              <button key={key} aria-pressed={key === filter} onClick={() => { setFilter(key); setPage(0) }}>
                {tabs[key]} {key === 'all' ? rows.length : rows.filter(({ row }) => row.kind === key).length}
              </button>
            ))}
          </div>
          {!!conflicts.length && (
            <div className="keyword-tools">
              <small>冲突中已选用导入 {adopted.size} / {conflicts.length}</small>
              <button onClick={() => setAdopted(new Set())}>全部保留本机</button>
              <button onClick={() => setAdopted(new Set(conflicts.map(({ index }) => index)))}>全部采用导入</button>
            </div>
          )}
          <div className="keyword-list" key={filter + page}>
            {!visible.length && <p>没有{filter === 'all' ? '' : tabs[filter]}任务</p>}
            {visible.slice(page * pageSize, (page + 1) * pageSize).map(({ row, index }) => (
              <ConfigRow key={index} row={row} index={index} paused={plan.paused.has(index)} adopt={adopted.has(index)}
                toggle={() => {
                  const next = new Set(adopted)
                  if (next.has(index)) next.delete(index)
                  else next.add(index)
                  setAdopted(next)
                }}
              />
            ))}
          </div>
          {pages > 1 && (
            <div className="keyword-tools">
              <button disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
              <small>{page + 1} / {pages}</small>
              <button disabled={page === pages - 1} onClick={() => setPage(page + 1)}>下一页</button>
            </div>
          )}
        </fieldset>
        {plan.paused.size > 0 && <small className="warning">高速配额不足，{plan.paused.size} 项将暂停。可在任务列表中调整间隔后启用。</small>}
        {error ? <p className="keyword-error" role="alert">{error}</p> : changed ?
          <small className="keyword-path">写入前将加密备份至 {preview.backupPath}</small> :
          <p>没有需要写入的变更</p>}
        <div className="modal-actions">
          <strong>新增 {plan.added} · 更新 {plan.updated} · 跳过 {rows.length - plan.changes.size}</strong>
          <button className="text-button" disabled={busy} onClick={close}>{error ? '返回' : '取消'}</button>
          <button className="primary" disabled={busy || !changed || !!error} onClick={() => void confirm()}>
            {busy ? '合并中…' : '确认合并'}
          </button>
        </div>
      </div>
    </Modal>
  )
}

export function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

export function useImportPreview() {
  const [preview, setPreview] = useState<KeywordPreview>()
  const [result, setResult] = useState<KeywordResult>()
  const dialogs = <>
    {preview && <Preview preview={preview} close={() => setPreview(undefined)} finish={value => {
      setPreview(undefined)
      setResult(value)
    }} />}
    {result && (
      <Modal title="合并完成" onClose={() => setResult(undefined)}>
        <div className="keyword-result">
          <strong>新增 {result.added} · 更新 {result.updated} · 跳过 {result.skipped}</strong>
          {result.favorites && <p>收藏新增 {result.favorites.added} 件，跳过 {result.favorites.skipped} 件。</p>}
          {!!result.paused.length && <p>高速配额不足，以下 {result.paused.length} 项已暂停。{result.paused.join('、')}</p>}
          {result.backupPath && <p>合并前的配置已加密备份，可用同一账号重新导入。<br />{result.backupPath}</p>}
          <div className="modal-actions"><button className="primary" onClick={() => setResult(undefined)}>完成</button></div>
        </div>
      </Modal>
    )}
  </>
  return { dialogs, setPreview }
}

export const KeywordTransfer = memo(function KeywordTransfer() {
  const { dialogs, setPreview } = useImportPreview()
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    void window.mercariPulse.googleStatus().then(status => {
      if (status.driveGranted === false) setError('请在右上角的 Google 账号中点击「授权 Google Drive」。')
      else setEmail(status.email ?? '')
    }, err => setError(message(err)))
  }, [])

  async function transfer(action: 'export' | 'import') {
    setBusy(true)
    setNotice('')
    setError('')
    try {
      if (action === 'export') {
        const saved = await window.mercariPulse.exportKeywordConfig()
        if (saved) setNotice(`已导出 ${saved.count} 项至 ${saved.filePath}`)
      } else setPreview(await window.mercariPulse.previewKeywordConfig())
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="keyword-transfer">
      <h3>加密配置文件</h3>
      <p>{email ? '当前账号 · ' + email : !error && '请先在右上角登录 Google 账号。'}</p>
      <p>仅导出关键词和监控选项。首次导出会将随机密钥保存到 Google Drive，配置留在本机。导入需联网登录同一账号，旧明文文件无法导入。</p>
      <div className="keyword-buttons">
        <button className="secondary-button" disabled={busy || !email} onClick={() => void transfer('export')}><Download />导出加密文件</button>
        <button className="secondary-button" disabled={busy || !email} onClick={() => void transfer('import')}><Upload />导入并预览</button>
      </div>
      {notice && <p role="status">{notice}</p>}
      {error && <p className="keyword-error" role="alert">{error}</p>}
      {dialogs}
    </section>
  )
})
