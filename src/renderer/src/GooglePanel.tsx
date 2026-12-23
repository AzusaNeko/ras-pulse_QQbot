import { useEffect, useState } from 'react'
import { CircleUserRound, CloudDownload, CloudUpload, ShieldCheck } from 'lucide-react'
import type { CloudBackup, GoogleStatus } from '../../shared/keyword-config'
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
  const [confirm, setConfirm] = useState(false)
  const [files, setFiles] = useState<CloudBackup[]>()
  const { dialogs, setPreview } = useImportPreview()

  useEffect(() => {
    void api.googleStatus().then(setAccount, err => setError(message(err)))
  }, [])

  function reset() {
    setFiles(undefined)
    setConfirm(false)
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

  const { email, revision } = account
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
          <p>切换或退出账号会保留本机数据。只有确认上传时，才会将本机内容备份至当前账号。</p>
          <div className="google-storage">
            <h3><ShieldCheck /> Google Drive 私有空间</h3>
            <p>备份 {tasks} 项关键词及监控选项，保留之前的版本。</p>
            <label><input type="checkbox" checked={include} disabled={disabled || confirm}
              onChange={event => setInclude(event.target.checked)} />包含 {favorites} 件收藏的商品信息与价格状态</label>
            <p>不含代理、推送密钥、登录信息、历史动态或完整存档。仅同一账号可恢复。</p>
          </div>
          {confirm ? <>
            <p>将本机 {tasks} 项关键词及监控选项{include ? '和 ' + favorites + ' 件收藏' : ''}上传至 <strong>{email}</strong>，其中可能包含切换账号前的内容。</p>
            <div className="keyword-buttons">
              <button className="secondary-button" disabled={disabled} onClick={() => setConfirm(false)}>取消</button>
              <button className="primary" disabled={disabled} onClick={() => void run('正在上传…', async () => {
                const saved = await api.uploadBackup(revision, include)
                setConfirm(false)
                setNotice('已备份 ' + saved.count + ' 项关键词' + (include ? '和 ' + saved.favorites + ' 件收藏' : '') + '。')
              })}>确认上传</button>
            </div>
          </> : <div className="keyword-buttons">
            <button className="primary" disabled={disabled} onClick={() => {
              setError(''); setNotice(''); setFiles(undefined); setConfirm(true)
            }}><CloudUpload />上传备份</button>
            <button className="secondary-button" disabled={disabled} onClick={() => void run('正在读取备份…',
              async () => setFiles(await api.listBackups(revision)))}><CloudDownload />从云端恢复</button>
          </div>}
          {files && (files.length ? <div className="google-files">
            <p>选择备份查看差异，确认合并后才会写入本机。</p>
            {files.map(file => <button key={file.id} disabled={disabled} onClick={() => void run('正在解密…',
              async () => setPreview(await api.previewBackup(revision, file.id)))}>
              {new Date(file.createdTime).toLocaleString()}<strong>预览</strong>
            </button>)}
          </div> : <p>此账号还没有云端备份。</p>)}
        </> : <>
          <div className="google-storage">
            <h3><ShieldCheck /> 同一账号，跨电脑恢复</h3>
            <p>将打开系统浏览器，请用自己的 Google 账号授权。换机恢复时请选择原来的账号。</p>
            <p>登录后可导出加密配置或手动备份到 Google Drive。密钥保存在此账号的应用私有空间，删除后原文件将无法解密。</p>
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
