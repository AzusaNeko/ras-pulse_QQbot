import { useMemo, useState, type FormEvent, type JSX } from 'react'
import { ArrowDownRight, ArrowUpRight, Clock3, Heart, LayoutGrid, Link2, List, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react'
import type { AppSnapshot, FavoriteItem, MercariItem } from '../../shared/types'
import { isSoldMercariStatus, MERCARI_SHOPS_ITEM_TYPE } from '../../shared/mercari-status'
import { favoriteLabel, favoriteStatus, freshnessLimit, stocks } from './favorite-status'
import { EmptyState, price, timeAgo, useViewChoice, type Action } from './Controls'
import { Yuan } from './ExchangeRate'

function mercariTimestamp(value?: number): number | undefined {
  if (!value) return undefined
  return value > 10_000_000_000 ? value : value * 1_000
}

function listingTimes(item: MercariItem): { search: string; original: string } {
  const rankedAt = mercariTimestamp(item.updatedAt)
  const createdAt = mercariTimestamp(item.createdAt)
  return {
    search: rankedAt ? `搜索排序参考：${timeAgo(rankedAt)}` : '搜索排序：Mercari 新しい順',
    original: createdAt ? `原始上架：${timeAgo(createdAt)}` : `检测：${timeAgo(item.detectedAt)}`
  }
}

const types = { baseline: '初始结果', offline: '离线期间上新', updated: '旧商品更新', new: '上新' }
const filters = { all: '全部', auction: '拍卖', direct: '直售', ...stocks }

function ItemCard({
  item,
  allTasks,
  favorite,
  now,
  checking,
  queued,
  cooling,
  action
}: {
  item: MercariItem | FavoriteItem
  allTasks: boolean
  favorite: boolean
  now: number
  checking: boolean
  queued: boolean
  cooling: boolean
  action: Action
}): JSX.Element | null {
  const [broken, setBroken] = useState(false)
  const listing = 'subscriptionId' in item ? item : undefined
  const keywords = listing?.matchedKeywords
  const saved = 'addedAt' in item ? item : undefined
  if (listing && (broken || !item.thumbnail)) return null
  const stock = saved ? favoriteStatus(saved, now) : undefined
  const discovery = listing?.discoveryType ?? 'new'
  const sold = stock ? stock === 'sold' : isSoldMercariStatus(item.status)
  const badge = saved ? favoriteLabel(saved, now, checking) : sold ? '已售出' : types[discovery]
  const lastSuccess = saved?.lastSuccessAt ?? (saved?.error ? undefined : saved?.lastCheckedAt)
  const time = listing ? listingTimes(listing) : undefined
  const timing = listing?.timing
  const elapsed = timing && (timing.alertAt ?? timing.parsedAt) - timing.requestAt
  const change = saved?.previousPrice != null ? saved.price - saved.previousPrice : 0
  const toggleFavorite = (): void => {
    if (favorite) void action(window.mercariPulse.removeFavorite(item.id))
    else if (listing) void action(window.mercariPulse.addFavorite(listing))
  }
  const sale =
    item.itemType === MERCARI_SHOPS_ITEM_TYPE
      ? 'Mercari Shops'
      : item.isAuction
        ? '拍卖'
        : item.isAuction === false
          ? '直售'
          : '煤炉直售类'
  return (
    <article className={`product ${sold ? 'sold' : ''} ${item.isAuction ? 'auction' : ''}`}>
      <button
        type="button"
        className="product-open"
        aria-label={`打开商品 ${item.name}`}
        onClick={() => void action(window.mercariPulse.openExternal(item.url))}
      >
        <span className="photo">
          {!broken && item.thumbnail ? (
            <img src={item.thumbnail} alt="" loading="lazy" draggable={false} onError={() => setBroken(true)} />
          ) : (
            <span>暂无图片</span>
          )}
          <span className={'badge ' + (sold ? 'sold' : checking ? 'checking' : (stock ?? discovery))}>{badge}</span>
        </span>
        <span className="product-copy">
          <span className="product-meta">
            {keywords && keywords.length > 1 ? (
              <span className="match-labels" title={keywords.join('、')}>
                {keywords.map(keyword => <span key={keyword}>{keyword}</span>)}
              </span>
            ) : (
              <span title={listing?.keyword}>{listing?.keyword ?? sale}</span>
            )}
            <time title={time ? time.search + '\n' + time.original : '最近成功检查：' + (lastSuccess ? new Date(lastSuccess).toLocaleString('zh-CN') : '暂无记录')}>
              {saved && !saved.lastCheckedAt ? '收藏于 ' + timeAgo(saved.addedAt) : timeAgo(listing?.detectedAt ?? saved?.lastCheckedAt)}
            </time>
          </span>
          <span className="product-title" title={item.name}>{item.name}</span>
          <span className="product-price">
            {stock === 'unknown' && <small>{lastSuccess ? '上次' : '收藏时'}</small>}
            <strong>{price(item.price)}</strong>
            <Yuan yen={item.price} />
            {listing && <span className={item.isAuction ? 'sale auction' : 'sale'}>{sale}</span>}
            {timing && (
              <span
                className="latency"
                title={`请求发出 ${new Date(timing.requestAt).toLocaleTimeString()} · 等待响应头 ${timing.responseAt - timing.requestAt} ms · 读取正文 ${timing.parsedAt - timing.responseAt} ms${timing.alertAt ? ' · 提醒前校验 ' + (timing.alertAt - timing.parsedAt) + ' ms' : ''}`}
              >
                <Clock3 />
                {elapsed} ms
              </span>
            )}
            {saved && !!change && (
              <span className={change < 0 ? 'decrease' : 'increase'}>
                {change < 0 ? <ArrowDownRight /> : <ArrowUpRight />}
                {change < 0 ? '降价' : '涨价'} {price(Math.abs(change))} <Yuan yen={Math.abs(change)} />
              </span>
            )}
          </span>
          {saved && !!change && <small>上次价格 {price(saved.previousPrice!)} <Yuan yen={saved.previousPrice!} /></small>}
          {saved?.error && (
            <small className="warning" title={saved.error}>
              {saved.error}
            </small>
          )}
          {listing?.updateSummary && (
            <small className="update-text" title={listing.updateSummary}>
              {listing.updateSummary}
            </small>
          )}
        </span>
      </button>
      {saved && !sold && (
        <button
          type="button"
          className="favorite-check"
          disabled={checking || cooling}
          title={cooling ? '访问受限，冷却后自动恢复' : '立即检查 ' + item.name}
          onClick={() => void action(window.mercariPulse.checkFavorites(item.id))}
        >
          <RefreshCw />
          {cooling ? '冷却中' : checking ? '检查中' : queued ? '优先检查' : '立即检查'}
        </button>
      )}
      <button
        className={'heart' + (favorite ? ' selected' : '')}
        aria-pressed={favorite}
        title={favorite ? '取消收藏' : '收藏并监控状态'}
        onClick={toggleFavorite}
      >
        <Heart fill={favorite ? 'currentColor' : 'none'} />
      </button>
      {listing && (
        <button
          className="dismiss"
          title="删除商品动态"
          onClick={() => {
            const scope = allTasks ? '所有关键词' : '关键词“' + listing.keyword + '”'
            if (confirm('确认从' + scope + '的动态中删除“' + listing.name + '”吗？'))
              void action(window.mercariPulse.dismissRecentItem(allTasks ? null : listing.subscriptionId, listing.id))
          }}
        >
          <Trash2 />
        </button>
      )}
    </article>
  )
}

export function Catalog({
  items,
  allTasks = false,
  favorites,
  action,
  title,
  isFavorites = false,
  progress,
  cooling = false,
  onAdd,
  hasTasks
}: {
  items: MercariItem[] | FavoriteItem[]
  allTasks?: boolean
  favorites: FavoriteItem[]
  title: string
  action: Action
  isFavorites?: boolean
  progress?: AppSnapshot['favoriteProgress']
  cooling?: boolean
  onAdd?: () => void
  hasTasks?: boolean
}): JSX.Element {
  const [text, setText] = useState('')
  const [view, setView] = useViewChoice<'grid' | 'list'>(isFavorites ? 'favoritesView' : 'feedView', 'grid', [
    'grid',
    'list'
  ])
  const [filter, setFilter] = useViewChoice<keyof typeof filters>(
    isFavorites ? 'favoritesFilter' : 'feedFilter',
    'all',
    Object.keys(filters)
  )
  const ids = useMemo(() => new Set(favorites.map((row) => row.id)), [favorites])
  const now = isFavorites ? Date.now() : 0
  const checking = new Set(progress?.checking)
  const queued = new Set(progress?.queued)
  const visible = useMemo(() => {
    const term = text.normalize('NFKC').trim().toLowerCase()
    return items.filter((item) => {
      if (term && !item.name.normalize('NFKC').toLowerCase().includes(term)) return false
      if (filter === 'all' || !('addedAt' in item)) return true
      if (filter === 'auction') return item.isAuction
      if (filter === 'direct') return !item.isAuction
      return favoriteStatus(item, now) === filter
    })
  }, [items, text, filter, now])
  const counts = useMemo(() => {
    const totals = { all: favorites.length, auction: 0, direct: 0, available: 0, sold: 0, unknown: 0, outOfStock: 0 }
    for (const row of favorites) {
      totals[row.isAuction ? 'auction' : 'direct']++
      totals[favoriteStatus(row, now)]++
    }
    return totals
  }, [favorites, now])
  return (
    <section className="catalog">
      <div className="catalog-bar">
        <h2 title={title}>{title}</h2>
        <span className="counter">{visible.length}</span>
        <div className="find">
          <Search />
          <input
            type="search"
            aria-label="筛选商品名称"
            placeholder="筛选商品名称"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <div className="views">
          <button title="网格视图" aria-pressed={view === 'grid'} onClick={() => setView('grid')}>
            <LayoutGrid />
          </button>
          <button title="列表视图" aria-pressed={view === 'list'} onClick={() => setView('list')}>
            <List />
          </button>
        </div>
      </div>
      {isFavorites && (
        <div className="filters" role="group" aria-label="收藏商品分类">
          {(Object.keys(filters) as (keyof typeof filters)[]).map((key) => (
            <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {filters[key]} <span>{counts[key]}</span>
            </button>
          ))}
        </div>
      )}
      <div className="catalog-scroll" key={title + filter + text}>
        <div className={'products ' + view}>
          {visible.map((item) => (
            <ItemCard
              key={JSON.stringify([!allTasks && 'subscriptionId' in item ? item.subscriptionId : '', item.id, item.thumbnail])}
              item={item}
              allTasks={allTasks}
              favorite={ids.has(item.id)}
              now={now}
              checking={checking.has(item.id)}
              queued={queued.has(item.id)}
              cooling={cooling}
              action={action}
            />
          ))}
        </div>
        {!visible.length &&
          (text || filter !== 'all' ? (
            <EmptyState title="没有匹配的商品" detail="试试其他关键词或分类。">
              <button
                className="secondary-button"
                onClick={() => {
                  setText('')
                  setFilter('all')
                }}
              >
                <X />
                清除筛选
              </button>
            </EmptyState>
          ) : isFavorites ? (
            <EmptyState title="还没有收藏" detail="在商品动态中点爱心，或粘贴商品链接跟踪价格和在售状态。" />
          ) : (
            <EmptyState
              title={hasTasks ? '等待商品动态' : '开始你的第一次监控'}
              detail={
                hasTasks ? '符合监控条件的商品会出现在这里。' : '输入想关注的商品关键词，上新时在这里查看图片、价格和链接。'
              }
            >
              {!hasTasks && (
                <button className="primary" onClick={onAdd}>
                  <Plus />
                  新增监控
                </button>
              )}
            </EmptyState>
          ))}
      </div>
    </section>
  )
}

function AddFavoriteByReference({ onAdd, cooling }: { onAdd: (value: string) => Promise<boolean>; cooling: boolean }): JSX.Element {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!value.trim() || busy || cooling) return
    setBusy(true)
    try {
      if (await onAdd(value)) setValue('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="favorite-reference-form" onSubmit={(event) => void submit(event)}>
      <Link2 />
      <input
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="粘贴 Mercari 商品链接或商品 ID"
        aria-label="商品链接或 ID"
      />
      <button className="primary" disabled={!value.trim() || busy || cooling}>
        <Plus />
        {busy ? '验证中…' : '添加收藏'}
      </button>
    </form>
  )
}

export function Favorites({ snapshot, action }: { snapshot: AppSnapshot; action: Action }): JSX.Element {
  const now = Date.now()
  const until = snapshot.favoritesCooldownUntil ?? 0
  const cooling = until > now
  const progress = snapshot.favoriteProgress
  const active = snapshot.favorites.filter(item => favoriteStatus(item, now) !== 'sold')
  const waiting = active.filter(item => !item.lastCheckedAt).length
  const failed = active.filter(item => item.error).length
  const stale = active.filter(item => !item.error && item.lastCheckedAt && now - item.lastCheckedAt >= freshnessLimit).length
  const running = progress?.checking.length ?? 0
  const queued = progress?.queued.length ?? 0
  const completed = progress?.completed ?? 0
  const next = Math.max(0, Math.ceil(((progress?.nextCheckAt ?? now) - now) / 1000))
  return (
    <div className="favorites-page page">
      <header>
        <div>
          <h1>我的收藏</h1>
          <p>每 30 秒调度检查，超过 90 秒未更新标记为过期。已售出后停止检查。</p>
        </div>
        <AddFavoriteByReference cooling={cooling} onAdd={(value) => action(window.mercariPulse.addFavoriteByReference(value))} />
      </header>
      <div className="favorite-summary">
        {cooling ? (
          <strong className="warning">访问受限，暂停至 {new Date(until).toLocaleTimeString('zh-CN')}（剩余 {Math.ceil((until - now) / 1000)} 秒）</strong>
        ) : running + queued ? (
          <strong>已检查 {completed}/{completed + running + queued} · 检查中 {running} · 排队 {queued}</strong>
        ) : (
          <strong>{active.length ? `监控 ${active.length} 件 · ${next} 秒后自动检查` : '暂无待检查商品'}</strong>
        )}
        <span>待首检 {waiting}</span>
        <span className={failed ? 'warning' : ''}>失败待重试 {failed}</span>
        <span className={stale ? 'warning' : ''}>已过期 {stale}</span>
        <button
          className="secondary-button"
          disabled={cooling || !active.length || (running + queued > 0 && completed + running + queued >= active.length)}
          onClick={() => void action(window.mercariPulse.checkFavorites())}
        >
          <RefreshCw />全部立即检查
        </button>
      </div>
      <Catalog items={snapshot.favorites} favorites={snapshot.favorites} action={action} title="收藏商品" isFavorites progress={progress} cooling={cooling} />
    </div>
  )
}
