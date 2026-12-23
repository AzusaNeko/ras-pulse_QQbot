import { useEffect, useState, type JSX } from 'react'
import { CircleAlert, CircleArrowDown, CircleCheck, Download, RefreshCw, RotateCw } from 'lucide-react'
import type { AppUpdateState, UpdateAction } from '../../shared/app-update'
import { Modal } from './Controls'

const ipcError: AppUpdateState = { phase: 'error', message: '无法连接更新服务，请重新启动软件后重试。' }

const headings = {
  idle: '正在准备检查…',
  checking: '正在检查更新…',
  current: '当前已是最新版本',
  error: '暂时无法更新',
  unsupported: '当前版本不支持应用内更新',
  available: '发现新版本',
  downloading: '正在下载更新',
  ready: '更新已下载',
  installing: '正在准备安装…'
}

export function SoftwareUpdate({ version }: { version: string }): JSX.Element {
  const [state, setState] = useState<AppUpdateState>({ phase: 'idle' })
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const api = window.mercariPulse
    let initial = true
    const remove = api.onUpdateState(next => {
      initial = false
      setState(next)
    })
    // Restore local progress after a renderer reload. Only a button can start a check.
    void api.getUpdateState().then(next => { if (initial) setState(next) }, () => { if (initial) setState(ipcError) })
    return () => { initial = false; remove() }
  }, [])

  const { phase } = state
  const run = (action: UpdateAction) => void window.mercariPulse.runUpdate(action).catch(() => setState(ipcError))
  const details = 'version' in state ? state : undefined
  const working = phase === 'checking' || phase === 'downloading' || phase === 'installing'
  const done = phase === 'ready' || phase === 'current'
  const Icon = working ? RefreshCw : done ? CircleCheck : 'message' in state ? CircleAlert : CircleArrowDown
  const label = phase === 'ready' ? '安装更新' : phase === 'available' ? '查看更新'
    : phase === 'downloading' ? '下载中' : phase === 'checking' ? '检查中' : '检查更新'
  const close = () => setOpen(false)
  function show() {
    setOpen(true)
    if (phase === 'idle' || phase === 'current' || phase === 'error') run('check')
  }

  return (
    <>
      <button type="button" className={'update-trigger' + (details ? ' pending' : '')}
        aria-haspopup="dialog" aria-expanded={open} title={label} onClick={show}>
        {working ? <RefreshCw className="spin" /> : <CircleArrowDown />}
        {label}
      </button>
      {open && (
        <Modal title="软件更新" onClose={close}>
          <div className="software-update">
            <div className="update-summary" role="status">
              <span className={'update-symbol ' + phase}><Icon className={working ? 'spin' : ''} /></span>
              <div>
                <strong>{headings[phase]}</strong>
                <small>当前版本 {version ? 'v' + version : '读取中'}
                  {details && <> → v{details.version}{details.version.includes('-') ? '（预览版）' : ''}</>}
                </small>
              </div>
            </div>
            {'message' in state && <p>{state.message}</p>}
            {details && (
              <div className="update-details">
                <div className="update-heading">
                  <strong>更新内容</strong>
                  {!!details.size && <small>{(details.size / 1048576).toFixed(1)} MB</small>}
                </div>
                <div className="update-notes">{details.notes || '此版本没有附带更新说明。'}</div>
              </div>
            )}
            {phase === 'downloading' && (
              <div className="update-progress">
                <progress aria-label="下载进度" max={100} value={state.percent} />
                {state.percent != null && <span>{state.percent}%</span>}
              </div>
            )}
            {phase === 'ready' && <p>点击「安装并重启」后，应用将保存配置，在原目录静默安装并自动重启。监控会短暂中断。选择「稍后再说」不会自动安装。</p>}
          </div>
          <div className="modal-actions">
            {phase === 'available' && <button className="text-button update-recheck" onClick={() => run('check')}>重新检查</button>}
            <button className="secondary-button" onClick={close}>
              {phase === 'downloading' ? '后台下载' : phase === 'available' || phase === 'ready' ? '稍后再说' : '关闭'}
            </button>
            {phase === 'error' && <button className="primary" onClick={() => run('check')}><RefreshCw />重新检查</button>}
            {phase === 'ready' && <button className="primary" onClick={() => run('install')}><RotateCw />安装并重启</button>}
            {phase === 'available' && <button className="primary" onClick={() => run('download')}><Download />下载更新</button>}
          </div>
        </Modal>
      )}
    </>
  )
}
