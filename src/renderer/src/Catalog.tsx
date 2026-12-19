import { useMemo, useState, type FormEvent, type JSX } from 'react'
import { ArrowDownRight, ArrowUpRight, Clock3, Heart, LayoutGrid, Link2, List, Plus, Search, Trash2, X } from 'lucide-react'
import type { AppSnapshot, FavoriteItem, MercariItem } from '../../shared/types'
import { isSoldMercariStatus, MERCARI_SHOPS_ITEM_TYPE, OUT_OF_STOCK } from '../../shared/mercari-status'
import { EmptyState, price, timeAgo, useViewChoice, type Action } from './Controls'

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

function favoriteStatus(item: FavoriteItem): 'available' | 'sold' | 'outOfStock' | 'unknown' {
  if (item.error || (item.itemType === MERCARI_SHOPS_ITEM_TYPE && !item.shopsStatusVerified)) return 'unknown'
  if (isSoldMercariStatus(item.status)) return 'sold'
  if (item.status === OUT_OF_STOCK) return 'outOfStock'
  return /^(ITEM_STATUS_ON_SALE|ON_SALE)$/i.test(item.status) ? 'available' : 'unknown'
}

const stocks = { available: '在售', sold: '已售出', outOfStock: '暂时缺货', unknown: '状态待确认' }
const types = { baseline: '初始结果', offline: '离线期间上新', updated: '旧商品更新', new: '上新' }
const filters = { all: '全部', auction: '拍卖', direct: '直售', ...stocks }

function ItemCard({
  item,
  favorite,
  action
}: {
  item: MercariItem | FavoriteItem
  favorite: boolean
  action: Action
}): JSX.Element | null {
  const [broken, setBroken] = useState(false)
  const listing = 'subscriptionId' in item ? item : undefined
  const saved = 'addedAt' in item ? item : undefined
  if (listing && (broken || !item.thumbnail)) return null
  const stock = saved ? favoriteStatus(saved) : undefined
  const discovery = listing?.discoveryType ?? 'new'
  const sold = stock ? stock === 'sold' : isSoldMercariStatus(item.status)
  const badge = stock ? stocks[stock] : sold ? '已售出' : types[discovery]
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
      <div className="photo">
        {!broken && item.thumbnail ? (
          <img src={item.thumbnail} alt="" loading="lazy" onError={() => setBroken(true)} />
        ) : (
          <span>暂无图片</span>
        )}
        <span className={'badge ' + (sold ? 'sold' : (stock ?? discovery))}>{badge}</span>
      </div>
      <div className="product-copy">
        <div className="product-meta">
          <span title={listing?.keyword}>{listing?.keyword ?? sale}</span>
          <time title={time ? time.search + '\n' + time.original : '上次检查'}>
            {timeAgo(listing?.detectedAt ?? saved?.lastCheckedAt)}
          </time>
        </div>
        <button
          type="button"
          className="product-title"
          title={item.name}
          onClick={() => void window.mercariPulse.openExternal(item.url)}
        >
          <span>{item.name}</span>
        </button>
        <div className="product-price">
          <strong>{price(item.price)}</strong>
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
              {change < 0 ? '降价' : '涨价'} {price(Math.abs(change))}
            </span>
          )}
        </div>
        {saved && !!change && <small>上次价格 {price(saved.previousPrice!)}</small>}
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
      </div>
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
            if (confirm('确认从商品动态中删除“' + listing.name + '”吗？'))
              void action(window.mercariPulse.dismissRecentItem(listing.subscriptionId, listing.id))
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
  favorites,
  action,
  title,
  isFavorites = false,
  onAdd,
  hasTasks
}: {
  items: MercariItem[] | FavoriteItem[]
  favorites: FavoriteItem[]
  title: string
  action: Action
  isFavorites?: boolean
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
  const visible = useMemo(() => {
    const term = text.normalize('NFKC').trim().toLowerCase()
    return items.filter((item) => {
      if (term && !item.name.normalize('NFKC').toLowerCase().includes(term)) return false
      if (filter === 'all' || !('addedAt' in item)) return true
      if (filter === 'auction') return item.isAuction
      if (filter === 'direct') return !item.isAuction
      return favoriteStatus(item) === filter
    })
  }, [items, text, filter])
  const counts = useMemo(() => {
    const totals = { all: favorites.length, auction: 0, direct: 0, available: 0, sold: 0, unknown: 0, outOfStock: 0 }
    for (const row of favorites) {
      totals[row.isAuction ? 'auction' : 'direct']++
      totals[favoriteStatus(row)]++
    }
    return totals
  }, [favorites])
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
              key={JSON.stringify(['subscriptionId' in item ? item.subscriptionId : '', item.id, item.thumbnail])}
              item={item}
              favorite={ids.has(item.id)}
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

function AddFavoriteByReference({ onAdd }: { onAdd: (value: string) => Promise<boolean> }): JSX.Element {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!value.trim()) return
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
      <button className="primary" disabled={!value.trim() || busy}>
        <Plus />
        {busy ? '验证中…' : '添加收藏'}
      </button>
    </form>
  )
}

export function Favorites({ snapshot, action }: { snapshot: AppSnapshot; action: Action }): JSX.Element {
  return (
    <div className="favorites-page page">
      <header>
        <div>
          <h1>我的收藏</h1>
          <p>每 30 秒检查一次价格与库存，已售商品停止检查。</p>
        </div>
        <AddFavoriteByReference onAdd={(value) => action(window.mercariPulse.addFavoriteByReference(value))} />
      </header>
      {(snapshot.favoritesCooldownUntil ?? 0) > Date.now() && (
        <p role="status" className="warning">
          访问受限，收藏检查暂停至 {new Date(snapshot.favoritesCooldownUntil!).toLocaleTimeString('zh-CN')}
          ，期间显示上次结果。
        </p>
      )}
      <Catalog items={snapshot.favorites} favorites={snapshot.favorites} action={action} title="收藏商品" isFavorites />
    </div>
  )
}
