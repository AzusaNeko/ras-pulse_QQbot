import { useEffect, useState } from 'react'
import { CircleUserRound, CloudDownload, RefreshCw, ShieldCheck } from 'lucide-react'
import type { CloudBackup, GoogleStatus, GoogleSyncStatus } from '../../shared/keyword-config'
import { Modal } from './Controls'
import { message, useImportPreview } from './KeywordTransfer'
import './google-panel.css'

const api = window.mercariPulse

export function GooglePanel({ tasks, favorites }: { tasks: number; favorites: number }) {
  const [account, setAccount] = useState<GoogleStatus>({ revision: 0 })
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState('')
  const [authorizing, setAuthorizing] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [include, setInclude] = useState(false)
  const [files, setFiles] = useState<CloudBackup[]>()
  const { dialogs, setPreview } = useImportPreview()

  useEffect(() => {
    void api.googleStatus().then(setAccount, err => setError(message(err)))
  }, [])

  function reset() {
    setFiles(undefined)
    setInclude(false)
    setNotice('')
    setError('')
  }

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label)
    setNotice('')
    setError('')
    try { await action() }
    catch (err) { setError(message(err)) }
    finally { setBusy('') }
  }

  function login() {
    reset()
    setAuthorizing(true)
    void run('请在系统浏览器中完成授权…', async () => setAccount(await api.googleLogin()))
      .finally(() => setAuthorizing(false))
  }

  const { email, revision, sync } = account
  const enabled = !!sync?.enabled
  function updateSync(status: GoogleSyncStatus) {
    setAccount(previous => previous.revision === revision ? { ...previous, sync: status } : previous)
  }

  useEffect(() => {
    if (!open || !email || !enabled || busy) return
    let active = true
    function refresh() {
      void api.syncStatus(revision).then(status => {
        if (active) setAccount(previous => previous.revision === revision ? { ...previous, sync: status } : previous)
      }, err => { if (active) setError(message(err)) })
    }
    refresh()
    const timer = setInterval(refresh, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [open, email, enabled, revision, busy])

  function configure(on: boolean, favorites: boolean) {
    void run('正在保存同步设置…', async () => {
      updateSync(await api.configureSync(revision, on, favorites))
      setInclude(false)
      setFiles(undefined)
    })
  }
  const status = sync?.phase === 'syncing' ? '正在同步…' : sync?.phase === 'pending' ? '等待同步…'
    : sync?.phase === 'error' ? '同步中断，将自动重试' : '已同步'

  const disabled = !!busy
  return <>
    <button className="google-trigger" aria-label="Google 账号" aria-haspopup="dialog" aria-expanded={open}
      title={email || '登录 Google 账号'} onClick={() => setOpen(true)}>
      <CircleUserRound /><span>{email || 'Google 登录'}</span>
    </button>
    {open && <Modal title="Google 账号与备份" onClose={() => {
      if (!busy) { reset(); setOpen(false) }
    }}>
      <div className="google-panel">
        {email ? <>
          <div className="google-user">
            <strong>{email}</strong>
            <button disabled={disabled} onClick={login}>切换账号</button>
            <button disabled={disabled} onClick={() => {
              reset()
              void run('正在退出…', async () => setAccount(await api.googleLogout()))
            }}>退出</button>
          </div>
          {account.driveGranted === false ? <div className="google-storage">
            <h3><ShieldCheck />已登录，尚未授权 Google Drive</h3>
            <p>自动同步和加密导入导出需要访问应用专用数据。请在 Google 授权页勾选这项权限，再点击「继续」。应用无法浏览你的其他网盘文件。</p>
            <button className="primary" disabled={disabled} onClick={login}>授权 Google Drive</button>
          </div> : <>
          <div className="google-storage">
            <h3><ShieldCheck />跨电脑自动同步</h3>
            <p>同步 {tasks} 项关键词和监控选项。首次开启时合并两边的配置，同一关键词有冲突时采用云端设置。</p>
            <label><input type="checkbox" checked={enabled ? !!sync?.include : include} disabled={disabled}
              onChange={event => enabled ? configure(true, event.target.checked) : setInclude(event.target.checked)} />
              同步收藏（本机 {favorites} 件）</label>
            <p>开启后，增删改会自动同步到同一账号下已开启的电脑。云端只更新当前配置，不含代理、推送密钥、登录信息和历史动态。</p>
            {enabled && <>
              <div className="sync-status" role="status"><b>{status}</b>
                {sync?.lastSync && <span>上次同步 {new Date(sync.lastSync).toLocaleString()}</span>}
              </div>
              {sync?.error && <p className="keyword-error" role="alert">{sync.error}</p>}
              {!!sync?.conflicts && <p>{sync.conflicts} 项同时修改的关键词已采用云端设置。</p>}
              {!!sync?.paused && <p>本机高速任务名额不足，已暂停 {sync.paused} 项，不影响其他电脑。</p>}
            </>}
          </div>
          {enabled ? <div className="keyword-buttons">
            <button className="primary" disabled={disabled || sync?.phase === 'syncing'} onClick={() =>
              void run('正在同步…', async () => updateSync(await api.syncStatus(revision, true)))}>
              <RefreshCw />立即同步</button>
            <button className="secondary-button" disabled={disabled} onClick={() => configure(false, false)}>关闭同步</button>
          </div> : <button className="primary" disabled={disabled} onClick={() => configure(true, include)}>
            <RefreshCw />确认合并并开启同步</button>}
          <p>{enabled ? '另一台电脑通常在 30 秒内收到更新。关闭同步、退出或切换账号会停止本机同步，保留本机数据。'
            : '请核对上方账号。本机可能包含其他账号使用时保存的内容，开启同步会将所选内容上传到此账号的 Google Drive。'}</p>
          <button className="text-button" disabled={disabled} onClick={() => void run('正在读取旧版备份…',
            async () => setFiles(await api.listBackups(revision)))}><CloudDownload />查看旧版手动备份</button>
          {files && (files.length ? <div className="google-files">
            <p>选择备份查看差异，确认合并后才会写入本机。</p>
            {files.map(file => <button key={file.id} disabled={disabled} onClick={() => void run('正在解密…',
              async () => setPreview(await api.previewBackup(revision, file.id)))}>
              {new Date(file.createdTime).toLocaleString()}<strong>预览</strong>
            </button>)}
          </div> : <p>此账号没有旧版手动备份。</p>)}
          </>}
        </> : <>
          <div className="google-storage">
            <h3><ShieldCheck /> 同一账号，跨电脑同步</h3>
            <p>请在系统浏览器中选择自己的 Google 账号。如需同步，请勾选 Google 云端硬盘的「应用专用数据」权限，再点击「继续」。</p>
            <p>登录后可导出加密配置，或在两台电脑上分别开启自动同步。密钥保存在此账号的应用私有空间，删除后原文件将无法解密。</p>
            <p>不登录也可继续使用本机监控，登录不会自动上传数据。</p>
          </div>
          <button className="primary" disabled={disabled} onClick={login}>使用 Google 账号登录</button>
        </>}
        {(busy || notice) && <p role="status">{busy || notice}</p>}
        {authorizing && <button className="text-button" onClick={() => void api.cancelGoogleLogin()}>取消登录</button>}
        {error && <p className="keyword-error" role="alert">{error}</p>}
        {dialogs}
      </div>
    </Modal>}
  </>
}
