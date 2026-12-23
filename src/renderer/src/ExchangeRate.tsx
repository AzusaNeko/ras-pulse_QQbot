import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRightLeft, RefreshCw } from 'lucide-react'
import {
  beijingTime, currentQuote, defaultPriceDisplay, displayUpdate, estimatedPrice, priceDisplays,
  primaryPrice, rateNote, yuanAmount, type PriceDisplay, type PriceView, type RateState
} from '../../shared/exchange-rate'
import { Modal, type Action } from './Controls'
import './exchange-rate.css'

const Rates = createContext<PriceView>({})
const OpenCalculator = createContext<() => void>(() => undefined)

export function ExchangeProvider({ children, display = defaultPriceDisplay, action }: {
  children: ReactNode; display: PriceDisplay; action: Action
}) {
  const [state, setState] = useState<RateState>({})
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const refresh = useCallback(async (manual = false) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    try { setState(await window.mercariPulse.getExchangeRate(manual)) }
    catch { setState(previous => ({ ...previous, failed: true })) }
    finally { pending.current = false; setBusy(false) }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 60_000)
    const resume = () => { if (!document.hidden) void refresh() }
    document.addEventListener('visibilitychange', resume)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', resume) }
  }, [refresh])

  return <Rates.Provider value={{ ...state, display }}>
    <OpenCalculator.Provider value={() => setOpen(true)}>{children}</OpenCalculator.Provider>
    {open && <Calculator action={action} busy={busy} reload={() => void refresh(true)} close={() => setOpen(false)} />}
  </Rates.Provider>
}

export function RateButton() {
  const state = useContext(Rates)
  const open = useContext(OpenCalculator)
  const quote = currentQuote(state)
  const note = rateNote(state)
  const time = quote && beijingTime(quote.publishedAt)
  const title = time ? '中国银行日元现汇卖出价 · 北京时间 ' + time + ' · 点击换算或刷新' : '日元换算与刷新'
  return <button className="rate-trigger" type="button" onClick={open} title={title} aria-haspopup="dialog">
    <ArrowRightLeft />
    {quote && time ? <>
      <b>100 日元 ≈ {quote.per100.toFixed(4)} 元</b>
      <time className={note ? 'warning' : ''}>中行 {note && note + ' '}{time.slice(11, 16)}</time>
    </> : state.failed || state.quote ? '汇率不可用 · 重试' : '正在获取汇率…'}
  </button>
}

export function Yuan({ yen }: { yen: number }) {
  const state = useContext(Rates)
  if (state.display === 'jpy') return null
  const amount = estimatedPrice(yen, state)
  if (!amount || !state.quote) return null
  return <span className="yuan-price"
    title={'中国银行现汇卖出价 · ' + beijingTime(state.quote.publishedAt) + '（北京时间）· 仅供参考'}>
    {amount}
  </span>
}

export function ProductPrice({ yen, main = false }: { yen: number; main?: boolean }) {
  const view = useContext(Rates)
  const cny = view.display === 'cny'
  const quote = cny && currentQuote(view)
  const text = cny && !view.quote && !view.failed ? '换算中…' : primaryPrice(yen, view)
  const title = quote ? '人民币估算 · 中国银行 ' + beijingTime(quote.publishedAt) + '（北京时间）' : undefined
  const Primary = main ? 'strong' : 'span'
  return <>
    <Primary title={title} className={cny && !quote ? 'price-unavailable' : undefined}>{text}</Primary>
    {view.display === 'dual' && <Yuan yen={yen} />}
  </>
}

export function ListingUpdate({ summary }: { summary: string }) {
  const text = displayUpdate(summary, useContext(Rates))
  return <small className="update-text" title={text}>{text}</small>
}

export function PriceSelector({ action }: { action: Action }) {
  const { display } = useContext(Rates)
  const [saving, setSaving] = useState(false)
  async function select(priceDisplay: PriceDisplay) {
    if (saving || display === priceDisplay) return
    setSaving(true)
    try { await action(window.mercariPulse.updateSettings({ priceDisplay })) }
    finally { setSaving(false) }
  }
  return <div className="price-selector" role="group" aria-label="价格显示方式">
    {(Object.keys(priceDisplays) as PriceDisplay[]).map(mode => (
      <button key={mode} type="button" aria-pressed={display === mode} disabled={saving}
        onClick={() => void select(mode)}>{priceDisplays[mode]}</button>
    ))}
  </div>
}

function Calculator({ action, busy, reload, close }: { action: Action; busy: boolean; reload: () => void; close: () => void }) {
  const state = useContext(Rates)
  const [input, setInput] = useState('1000')
  const quote = currentQuote(state)
  const note = rateNote(state)
  const amount = quote && input ? yuanAmount(Number(input), quote) : ''
  return <Modal title="日元换算" onClose={close}>
    <div className="rate-panel">
      <div className="price-setting">
        <h3>价格显示方式</h3>
        <PriceSelector action={action} />
      </div>
      <div className="rate-heading">
        <div>
          <h3>{quote ? '100 日元 ≈ ' + quote.per100.toFixed(4) + ' 元人民币' : busy ? '正在获取牌价…' : '暂无可用牌价'}</h3>
          <p>中国银行 · 现汇卖出价</p>
        </div>
        <button type="button" className="secondary-button" disabled={busy} onClick={reload}>
          <RefreshCw className={busy ? 'spinning' : ''} />{busy ? '刷新中' : '刷新汇率'}
        </button>
      </div>
      {quote && <div className="rate-times">
        <div>牌价发布 <time>{beijingTime(quote.publishedAt)}</time></div>
        <div>最近获取 <time>{beijingTime(quote.checkedAt)}</time></div>
      </div>}
      {(state.failed || note || (!quote && !busy)) && <p className="rate-warning" role="status">
        {!quote ? '未取得有效汇率，暂时无法估算人民币价格。请检查网络后重试。'
          : state.failed ? '刷新失败，暂按上次保存的牌价估算。'
            : note === '缓存' ? '当前显示缓存牌价，请刷新。' : '今日尚无更新，暂按上一个报价日估算。'}
      </p>}
      <div className="rate-converter">
        <label htmlFor="yen-input">日元金额</label>
        <div className="yen-field">
          <input id="yen-input" inputMode="numeric" autoComplete="off" value={input} placeholder="请输入日元金额"
            onFocus={event => event.currentTarget.select()}
            onChange={event => {
              const num = event.target.value.normalize('NFKC').replace(/[,\s]/g, '')
              if (/^\d{0,12}$/.test(num)) setInput(num)
            }} />
          <b>JPY</b>
        </div>
        <div className="rate-result">约合人民币 <output htmlFor="yen-input">{amount ? amount + ' 元' : '—'}</output></div>
      </div>
      <p>时间均为北京时间。窗口打开时每分钟检查一次。换算仅供参考，不含运费和手续费，实际金额以支付渠道结算为准。</p>
    </div>
  </Modal>
}
