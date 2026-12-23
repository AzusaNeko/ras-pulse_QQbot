import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type JSX } from 'react'
import {
  ArrowLeftRight,
  Ban,
  ChevronDown,
  GripVertical,
  Layers,
  ListRestart,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2
} from 'lucide-react'
import { modeNames, parseCategory, type SearchMode } from '../../shared/search-mode'
import { maxVisibleTasks } from '../../shared/types'
import type {
  AppSnapshot,
  BulkSubscriptionPatch,
  MonitorStatus,
  NewSubscription,
  Subscription
} from '../../shared/types'
import {
  countSpeedSlots,
  speedLimit,
  speedTier,
  NORMAL_INTERVALS,
  FAST_INTERVAL_MS,
  ULTRA_FAST_INTERVAL_MS
} from '../../shared/intervals'
import { timeAgo, Modal, useViewChoice, type Action } from './Controls'
import { ProductPrice, Yuan } from './ExchangeRate'
import { Catalog } from './Catalog'
import { KeywordTransfer } from './KeywordTransfer'

const statusLabels: Record<MonitorStatus, string> = {
  watching: '监听中',
  paused: '已暂停',
  checking: '检查中',
  backoff: '重试中',
  error: '异常'
}

function BulkSubscriptionManager({
  count,
  onApply
}: {
  count: number
  onApply: (patch: BulkSubscriptionPatch) => Promise<boolean>
}): JSX.Element {
  const [interval, setIntervalValue] = useState('')
  const [updates, setUpdates] = useState('')
  const [notifications, setNotifications] = useState('')
  const [busy, setBusy] = useState(false)
  const hasChanges = Boolean(interval || updates || notifications)
  const apply = async (): Promise<void> => {
    const patch: BulkSubscriptionPatch = {}
    if (interval) patch.intervalMs = Number(interval)
    if (updates) patch.monitorUpdates = updates === 'on'
    if (notifications) patch.windowsNotificationsEnabled = notifications === 'on'
    setBusy(true)
    try {
      if (await onApply(patch)) {
        setIntervalValue('')
        setUpdates('')
        setNotifications('')
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="bulk-task-manager">
      <h3>批量修改</h3>
      <label>
        检查间隔
        <select value={interval} onChange={(event) => setIntervalValue(event.target.value)}>
          <option value="">保持不变</option>
          <IntervalOptions ordinaryOnly />
        </select>
      </label>
      <label>
        旧商品更新
        <select value={updates} onChange={(event) => setUpdates(event.target.value)}>
          <option value="">保持不变</option>
          <option value="on">全部开启</option>
          <option value="off">全部关闭</option>
        </select>
      </label>
      <label>
        Windows 弹窗
        <select value={notifications} onChange={(event) => setNotifications(event.target.value)}>
          <option value="">保持不变</option>
          <option value="on">全部开启</option>
          <option value="off">全部关闭</option>
        </select>
      </label>
      <button className="secondary-button" disabled={!count || !hasChanges || busy} onClick={() => void apply()}>
        {busy ? '应用中…' : `应用到 ${count} 个任务`}
      </button>
      <small>0.1/0.5 秒模式需在单个关键词中设置</small>
    </div>
  )
}

export function IntervalOptions({
  ultraDisabled,
  fastDisabled,
  ordinaryOnly
}: {
  ultraDisabled?: boolean
  fastDisabled?: boolean
  ordinaryOnly?: boolean
}): JSX.Element {
  return (
    <>
      {!ordinaryOnly && (
        <option value={ULTRA_FAST_INTERVAL_MS} disabled={ultraDisabled}>
          0.1 秒（极速）
        </option>
      )}
      {!ordinaryOnly && (
        <option value={FAST_INTERVAL_MS} disabled={fastDisabled}>
          0.5 秒（快速）
        </option>
      )}
      {NORMAL_INTERVALS.map((ms) => (
        <option key={ms} value={ms}>
          {ms / 1000} 秒
        </option>
      ))}
    </>
  )
}

function SearchFields({
  mode,
  category,
  setMode,
  setCategory
}: {
  mode: SearchMode
  category: string
  setMode: (value: SearchMode) => void
  setCategory: (value: string) => void
}): JSX.Element {
  return (
    <div className="mode-fields">
      <select aria-label="搜索模式" value={mode} onChange={(e) => setMode(e.target.value as SearchMode)}>
        {Object.entries(modeNames).map(([key, name]) => (
          <option key={key} value={key}>
            {name}
          </option>
        ))}
      </select>
      {mode === 'category' && (
        <input
          aria-label="分类 ID 或链接"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          placeholder="分类 ID 或煤炉分类链接，如 1289"
        />
      )}
      <small>
        {mode === 'category'
          ? category && !parseCategory(category)
            ? '请填单个正整数或 jp.mercari.com 分类搜索链接'
            : '分类内按标题过滤，空格分词，全部命中'
          : mode === 'web'
            ? '按关键词查询，使用官网第二次搜索的公开选项'
            : '按关键词查询，沿用原有搜索方式'}
      </small>
    </div>
  )
}

function TaskMode({
  item,
  onChange
}: {
  item: Subscription
  onChange: (id: string, patch: Partial<Subscription>) => void
}): JSX.Element {
  const [editing, setEditing] = useState(false)
  const [mode, setMode] = useState<SearchMode>(item.searchMode ?? 'normal')
  const [category, setCategory] = useState(String(item.categoryId ?? ''))
  const categoryId = mode === 'category' ? parseCategory(category) : undefined
  const label = modeNames[item.searchMode ?? 'normal'] + (item.categoryId ? ' · ' + item.categoryId : '')
  if (item.wholeCategory) return <span className="mode-label">{label} · 全部商品</span>
  if (!editing)
    return (
      <button
        type="button"
        className="mode-label"
        onClick={() => {
          setMode(item.searchMode ?? 'normal')
          setCategory(String(item.categoryId ?? ''))
          setEditing(true)
        }}
      >
        {label} · 切换
      </button>
    )
  return (
    <div className="mode-editor">
      <SearchFields mode={mode} category={category} setMode={setMode} setCategory={setCategory} />
      <small>切换后保留动态，重新同步首批商品，不发送首批提醒。</small>
      <button
        className="secondary-button"
        type="button"
        disabled={mode === 'category' && !categoryId}
        onClick={() => {
          onChange(item.id, { searchMode: mode, categoryId })
          setEditing(false)
        }}
      >
        保存模式
      </button>
      <button className="text-button" type="button" onClick={() => setEditing(false)}>
        取消
      </button>
    </div>
  )
}

function SubscriptionCard({
  selected,
  select,
  count,
  item,
  ultraFastAtCapacity,
  fastAtCapacity,
  initialSyncing,
  dragging,
  dropTarget,
  onDragStart,
  onDragEnter,
  onDragEnd,
  onDrop,
  onChange,
  onResync,
  onDelete,
  onCheck
}: {
  selected: boolean
  count: number
  select: () => void
  item: Subscription
  ultraFastAtCapacity: boolean
  fastAtCapacity: boolean
  initialSyncing: boolean
  dragging: boolean
  dropTarget: boolean
  onDragStart: (id: string) => void
  onDragEnter: (id: string) => void
  onDragEnd: () => void
  onDrop: (id: string) => void
  onChange: (id: string, patch: Partial<Subscription>) => void
  onResync: (id: string) => void | Promise<void>
  onDelete: (id: string) => void
  onCheck: (id: string) => void
}): JSX.Element {
  const [addingExclusions, setAddingExclusions] = useState(false)
  const [excludeInput, setExcludeInput] = useState('')
  const [detailsExpanded, setDetailsExpanded] = useState(false)
  const toggledCard = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    // Keep the toggled row in reach when a short fixed list grows or shrinks.
    toggledCard.current?.scrollIntoView({ block: 'nearest' })
    toggledCard.current = null
  }, [detailsExpanded])
  const addExclude = (): void => {
    const existing = item.excludeKeyword
      .split(/[，,、\n]/)
      .map((term) => term.trim())
      .filter(Boolean)
    const known = new Set(existing.map((term) => term.toLocaleLowerCase()))
    const additions = excludeInput
      .split(/[，,、\n]/)
      .map((term) => term.trim())
      .filter((term) => term && !known.has(term.toLocaleLowerCase()))
    if (!additions.length) {
      setAddingExclusions(false)
      return
    }
    onChange(item.id, { excludeKeyword: [...existing, ...additions].join('、') })
    setExcludeInput('')
    setAddingExclusions(false)
  }
  return (
    <article
      className={`subscription-card ${selected ? 'selected' : ''} status-${item.status} ${item.error ? 'has-error' : ''} ${dragging ? 'dragging' : ''} ${dropTarget ? 'drop-target' : ''}`}
      onDragEnter={() => onDragEnter(item.id)}
      onDragOver={(event) => {
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
      }}
      onDrop={(event) => {
        event.preventDefault()
        onDrop(item.id)
      }}
    >
      <div className="task-row">
        <button
          className="drag-handle"
          type="button"
          draggable
          title="拖动调整任务排序"
          aria-label={`拖动调整“${item.keyword}”的排序`}
          onDragStart={(event) => {
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData('text/plain', item.id)
            const card = event.currentTarget.closest<HTMLElement>('.subscription-card')
            if (card)
              event.dataTransfer.setDragImage(card, Math.min(card.clientWidth / 2, 180), Math.min(card.clientHeight / 2, 42))
            onDragStart(item.id)
          }}
          onDragEnd={onDragEnd}
        >
          <GripVertical />
        </button>
        <button
          className="task-pick"
          onClick={select}
          aria-pressed={selected}
          title={'查看“' + item.keyword + '”的商品动态'}
        >
          <span className="task-title">
            <strong>{item.keyword}</strong>
            {item.qqLocal && <small className="qq-local" title="此任务仅保存在本机，不导出或同步到 Drive">仅本机</small>}
            <small>{count}</small>
          </span>
          <span className="task-state">
            <i />
            {!item.enabled
              ? '已暂停'
              : item.cooldownUntil && item.cooldownUntil > Date.now()
                ? '冷却中'
                : initialSyncing
                  ? '初始同步中'
                  : statusLabels[item.status]}
            <span>{item.intervalMs / 1000} 秒</span>
            <span title="上次成功检查">{timeAgo(item.lastSuccessAt)}</span>
          </span>
        </button>
        <label className="switch" title={item.enabled ? '暂停' : '启用'}>
          <input
            type="checkbox"
            aria-label={item.keyword + ' 监控开关'}
            checked={item.enabled}
            onChange={(event) => onChange(item.id, { enabled: event.target.checked })}
          />
          <span />
        </label>
        <button
          className="icon-button details-toggle"
          title={detailsExpanded ? '收起任务设置' : '展开任务设置'}
          aria-expanded={detailsExpanded}
          onClick={(event) => {
            toggledCard.current = event.currentTarget.closest('article')
            setDetailsExpanded((value) => !value)
          }}
        >
          <ChevronDown />
        </button>
      </div>
      {item.error && (
        <p className="task-error" title={item.error}>
          {item.error}
        </p>
      )}
      {detailsExpanded && (
        <div className="subscription-details">
          <TaskMode item={item} onChange={onChange} />
          {item.excludeKeyword && <p>排除词　{item.excludeKeyword}</p>}
          {(item.minPrice != null || item.maxPrice != null) && (
            <p>
              价格　{item.minPrice ? <ProductPrice yen={item.minPrice} /> : '不限'} — {item.maxPrice ? <ProductPrice yen={item.maxPrice} /> : '不限'}
            </p>
          )}
          <div className="task-frequency">
            <span>首次 {item.initialDisplayCount ?? 2} 条</span>
            <select
              aria-label="检查间隔"
              className="inline-interval"
              value={item.intervalMs}
              onChange={(e) => onChange(item.id, { intervalMs: Number(e.target.value) })}
            >
              <IntervalOptions ultraDisabled={ultraFastAtCapacity} fastDisabled={fastAtCapacity} />
            </select>
          </div>
          <div className="task-flags">
            <label>
              <input
                type="checkbox"
                checked={item.monitorUpdates}
                onChange={(e) => onChange(item.id, { monitorUpdates: e.target.checked })}
              />
              旧商品更新
            </label>
            <label title="仅控制 Windows 桌面弹窗">
              <input
                type="checkbox"
                checked={item.windowsNotificationsEnabled !== false}
                onChange={(e) => onChange(item.id, { windowsNotificationsEnabled: e.target.checked })}
              />
              Windows 弹窗
            </label>
          </div>
          {addingExclusions && (
            <form
              className="exclude-editor"
              onSubmit={(event) => {
                event.preventDefault()
                addExclude()
              }}
            >
              <input
                autoFocus
                value={excludeInput}
                onChange={(event) => setExcludeInput(event.target.value)}
                placeholder="输入屏蔽词，多个用逗号分隔"
              />
              <button className="secondary-button" type="submit" disabled={!excludeInput.trim()}>
                添加
              </button>
              <button
                className="text-button"
                type="button"
                onClick={() => {
                  setExcludeInput('')
                  setAddingExclusions(false)
                }}
              >
                取消
              </button>
            </form>
          )}

          <div className="task-actions">
            <button title="立即检查" onClick={() => onCheck(item.id)}>
              <RefreshCw />
              检查
            </button>
            <button title="追加同步最新初始结果（不发送通知）" onClick={() => void onResync(item.id)}>
              <ListRestart />
              同步
            </button>
            <button title="添加屏蔽词" onClick={() => setAddingExclusions(true)}>
              <Ban />
              屏蔽词
            </button>
            <button
              className="danger"
              title="删除监控任务"
              aria-label={'删除“' + item.keyword + '”监控任务'}
              onClick={() => onDelete(item.id)}
            >
              <Trash2 />
            </button>
          </div>
        </div>
      )}
    </article>
  )
}

function AddMonitor({
  defaultInterval,
  onClose,
  onAdd
}: {
  defaultInterval: number
  onClose: () => void
  onAdd: (value: NewSubscription) => Promise<boolean>
}): JSX.Element {
  const [intervalMs, setIntervalMs] = useState(defaultInterval)
  const [mode, setMode] = useState<SearchMode>('normal')
  const [category, setCategory] = useState('')
  const [keyword, setKeyword] = useState('')
  const categoryId = mode === 'category' ? parseCategory(category) : undefined
  const valid = mode === 'category' ? !!categoryId : !!keyword.trim()
  const [excludeKeyword, setExcludeKeyword] = useState('')
  const [minPrice, setMinPrice] = useState('')
  const [maxPrice, setMaxPrice] = useState('')
  const [initialDisplayCount, setInitialDisplayCount] = useState('2')
  const [monitorUpdates, setMonitorUpdates] = useState(true)
  const [busy, setBusy] = useState(false)
  const [showExcludeHelp, setShowExcludeHelp] = useState(false)

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (!valid) return
    setBusy(true)
    try {
      const added = await onAdd({
        searchMode: mode,
        categoryId,
        keyword,
        excludeKeyword,
        minPrice: minPrice ? Number(minPrice) : undefined,
        maxPrice: maxPrice ? Number(maxPrice) : undefined,
        intervalMs,
        initialDisplayCount: Number(initialDisplayCount),
        monitorUpdates
      })
      if (!added) return
      onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="新增监控" onClose={onClose}>
      <form className="add-monitor" onSubmit={(event) => void submit(event)}>
        <label>
          商品关键词
          <input
            value={keyword}
            autoFocus
            onChange={(event) => setKeyword(event.target.value)}
            placeholder={mode === 'category' ? '输入标题关键词，留空监控整个分类' : '输入商品关键词，如 ぬいぐるみ'}
          />
        </label>
        <SearchFields mode={mode} category={category} setMode={setMode} setCategory={setCategory} />
        <label className="exclude-field">
          <span className="exclude-field-title">
            排除词
            <button
              className="exclude-help-button"
              type="button"
              aria-label="查看屏蔽词使用方法"
              title="查看屏蔽词使用方法"
              onClick={() => setShowExcludeHelp((value) => !value)}
            >
              ?
            </button>
          </span>
          <input
            value={excludeKeyword}
            onChange={(event) => setExcludeKeyword(event.target.value)}
            placeholder="例：故障、仅盒"
          />
        </label>
        {showExcludeHelp && (
          <p className="help">用逗号、顿号或换行分隔，例如「故障、仅盒」。标题命中任意一个词，就不会显示或推送。</p>
        )}
        <div className="field-grid">
          <label>
            最低价（日元）{Number(minPrice) > 0 && <Yuan yen={Number(minPrice)} />}
            <input
              type="number"
              min="0"
              value={minPrice}
              onChange={(event) => setMinPrice(event.target.value)}
              placeholder="不限"
            />
          </label>
          <label>
            最高价（日元）{Number(maxPrice) > 0 && <Yuan yen={Number(maxPrice)} />}
            <input
              type="number"
              min="0"
              value={maxPrice}
              onChange={(event) => setMaxPrice(event.target.value)}
              placeholder="不限"
            />
          </label>
          <label>
            检查间隔
            <select value={intervalMs} onChange={(event) => setIntervalMs(Number(event.target.value))}>
              <IntervalOptions />
            </select>
          </label>
          <label>
            首次展示
            <select value={initialDisplayCount} onChange={(event) => setInitialDisplayCount(event.target.value)}>
              {[1, 2, 3, 4, 5].map((count) => (
                <option key={count} value={count}>
                  {count} 条
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="monitor-updates-check">
          <input type="checkbox" checked={monitorUpdates} onChange={(event) => setMonitorUpdates(event.target.checked)} />
          监控旧商品编辑
        </label>
        <div className="modal-actions">
          <button type="button" className="text-button" onClick={onClose}>
            取消
          </button>
          <button className="primary" disabled={!valid || busy}>
            {busy ? '添加中…' : '开始监控'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

export function MonitorWorkspace({
  snapshot,
  action,
  setNotice
}: {
  snapshot: AppSnapshot
  action: Action
  setNotice: (message: string) => void
}): JSX.Element {
  const [modal, setModal] = useState<'add' | 'bulk' | 'transfer'>()
  const [refreshing, setRefreshing] = useState(false)
  const [itemFilter, setItemFilter] = useViewChoice<string>('selectedTask', 'all')
  const [pendingRemoval, setPendingRemoval] = useState<Subscription | null>(null)
  const [draggingSubscriptionId, setDraggingSubscriptionId] = useState<string | undefined>()
  const [dragOverSubscriptionId, setDragOverSubscriptionId] = useState<string | undefined>()

  const slots = useMemo(() => countSpeedSlots(snapshot.subscriptions), [snapshot.subscriptions])
  const itemCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of snapshot.recentItems) counts.set(item.subscriptionId, (counts.get(item.subscriptionId) ?? 0) + 1)
    return counts
  }, [snapshot.recentItems])

  const filteredItems = useMemo(() => {
    return itemFilter === 'all'
      ? snapshot.globalRecentItems
      : snapshot.recentItems.filter((item) => item.subscriptionId === itemFilter)
  }, [snapshot.recentItems, snapshot.globalRecentItems, itemFilter])

  useEffect(() => {
    if (itemFilter !== 'all' && !snapshot.subscriptions.some((item) => item.id === itemFilter)) setItemFilter('all')
  }, [snapshot.subscriptions, itemFilter])

  async function reorderSubscription(sourceId: string, targetId: string): Promise<void> {
    if (sourceId === targetId) return
    const from = snapshot.subscriptions.findIndex((item) => item.id === sourceId)
    const to = snapshot.subscriptions.findIndex((item) => item.id === targetId)
    if (from < 0 || to < 0) return
    const ordered = [...snapshot.subscriptions]
    const [moved] = ordered.splice(from, 1)
    ordered.splice(to, 0, moved)
    if (await action(window.mercariPulse.reorderSubscriptions(ordered.map((item) => item.id))))
      setNotice('已调整监控任务排序')
  }

  const refresh = async () => {
    setRefreshing(true)
    try {
      const { requested, skipped } = await window.mercariPulse.checkAllNow()
      setNotice(requested ? `已刷新 ${requested} 个任务，跳过 ${skipped} 个` : '没有可立即刷新的任务')
    } catch (error) {
      setNotice(String(error))
    } finally {
      setRefreshing(false)
    }
  }
  const selected = snapshot.subscriptions.find((task) => task.id === itemFilter)
  const remove = (clean: boolean) => {
    if (pendingRemoval) void action(window.mercariPulse.removeSubscription(pendingRemoval.id, clean))
    setPendingRemoval(null)
  }
  const add = () => setModal('add')
  const { subscriptionHeightMode, subscriptionVisibleCount } = snapshot.settings
  const fixedHeight = subscriptionHeightMode === 'fixed'
  return (
    <div className="workspace">
      <aside className="tasks">
        <div className="rail-heading">
          <h1>监控任务</h1>
          <span className="counter">{snapshot.subscriptions.length}</span>
          <button
            className="icon-button"
            disabled={refreshing || !snapshot.subscriptions.length}
            onClick={() => void refresh()}
            title="统一刷新"
          >
            <RefreshCw className={refreshing ? 'spin' : ''} />
          </button>
          <button className="icon-button" onClick={() => setModal('bulk')} title="统一管理">
            <SlidersHorizontal />
          </button>
        </div>
        <div className="task-buttons">
          <button className="primary new-task" onClick={add}><Plus />新增监控</button>
          <button className="secondary-button" onClick={() => setModal('transfer')} title="导入或导出关键词配置">
            <ArrowLeftRight />导入 / 导出
          </button>
        </div>
        <button className="all-tasks" aria-pressed={itemFilter === 'all'} onClick={() => setItemFilter('all')}>
          <Layers />
          全部动态<span>{snapshot.globalRecentItems.length}</span>
        </button>
        <div className="rail-scroll">
          <div
            className={fixedHeight ? 'subscription-grid fixed' : 'subscription-grid'}
            style={{ '--task-limit': subscriptionVisibleCount } as CSSProperties}
          >
            {!snapshot.subscriptions.length && <p className="rail-empty">还没有监控任务</p>}
            {snapshot.subscriptions.map((item) => (
              <SubscriptionCard
                key={item.id}
                selected={itemFilter === item.id}
                select={() => setItemFilter(item.id)}
                count={itemCounts.get(item.id) ?? 0}
                item={item}
                initialSyncing={snapshot.initialSyncingSubscriptionIds.includes(item.id)}
                dragging={draggingSubscriptionId === item.id}
                dropTarget={dragOverSubscriptionId === item.id && draggingSubscriptionId !== item.id}
                onDragStart={(id) => {
                  setDraggingSubscriptionId(id)
                  setDragOverSubscriptionId(undefined)
                }}
                onDragEnter={setDragOverSubscriptionId}
                onDragEnd={() => {
                  setDraggingSubscriptionId(undefined)
                  setDragOverSubscriptionId(undefined)
                }}
                onDrop={(targetId) => {
                  const sourceId = draggingSubscriptionId
                  setDraggingSubscriptionId(undefined)
                  setDragOverSubscriptionId(undefined)
                  if (sourceId) void reorderSubscription(sourceId, targetId)
                }}
                ultraFastAtCapacity={
                  (!item.enabled || speedTier(item.intervalMs) !== 'ultra') &&
                  slots.ultra >= speedLimit(snapshot.settings.maxUltraFastSubscriptions)
                }
                fastAtCapacity={
                  (!item.enabled || speedTier(item.intervalMs) !== 'fast') &&
                  slots.fast >= speedLimit(snapshot.settings.maxFastSubscriptions)
                }
                onChange={(id, patch) => void action(window.mercariPulse.updateSubscription(id, patch))}
                onResync={async (id) => {
                  if (await action(window.mercariPulse.resyncInitialResults(id))) setNotice('正在重新同步该关键词的初始结果')
                }}
                onCheck={(id) => void action(window.mercariPulse.checkNow(id))}
                onDelete={(id) => {
                  const subscription = snapshot.subscriptions.find((value) => value.id === id)
                  if (subscription) setPendingRemoval(subscription)
                }}
              />
            ))}
          </div>
        </div>
      </aside>
      <Catalog
        items={filteredItems}
        allTasks={itemFilter === 'all'}
        title={selected?.keyword || '商品动态'}
        favorites={snapshot.favorites}
        action={action}
        onAdd={add}
        hasTasks={!!snapshot.subscriptions.length}
      />
      {modal === 'add' && (
        <AddMonitor
          defaultInterval={snapshot.settings.defaultIntervalMs}
          onClose={() => setModal(undefined)}
          onAdd={async (input) => {
            const ok = await action(window.mercariPulse.addSubscription(input))
            if (ok) setItemFilter('all')
            return ok
          }}
        />
      )}
      {modal === 'transfer' && (
        <Modal title="导入 / 导出" onClose={() => setModal(undefined)}>
          <KeywordTransfer />
        </Modal>
      )}
      {modal === 'bulk' && (
        <Modal title="统一管理" onClose={() => setModal(undefined)}>
          <KeywordTransfer />
          <div className="task-height-control">
            <label>
              任务列表高度
              <select
                value={subscriptionHeightMode}
                onChange={(event) => void action(window.mercariPulse.updateSettings({
                  subscriptionHeightMode: event.target.value === 'fixed' ? 'fixed' : 'auto'
                }))}
              >
                <option value="auto">自动适应窗口高度</option>
                <option value="fixed">自定义条数</option>
              </select>
            </label>
            <label>
              可见任务上限
              <select
                disabled={!fixedHeight}
                value={fixedHeight ? subscriptionVisibleCount : ''}
                onChange={(event) => void action(window.mercariPulse.updateSettings({
                  subscriptionVisibleCount: Number(event.target.value)
                }))}
              >
                {!fixedHeight && <option value="">随窗口调整</option>}
                {Array.from({ length: maxVisibleTasks }, (_, i) => <option key={i} value={i + 1}>{i + 1} 条</option>)}
              </select>
            </label>
          </div>
          <BulkSubscriptionManager
            count={snapshot.subscriptions.length}
            onApply={async (patch) => {
              const success = await action(window.mercariPulse.updateAllSubscriptions(patch))
              if (success) {
                setNotice(`已更新 ${snapshot.subscriptions.length} 个监控任务`)
                setModal(undefined)
              }
              return success
            }}
          />
        </Modal>
      )}
      {pendingRemoval && (
        <Modal title="取消监控" onClose={() => setPendingRemoval(null)}>
          <p>停止监控“{pendingRemoval.keyword}”后，要保留已有的商品动态吗？</p>
          <div className="modal-actions">
            <button className="text-button" onClick={() => remove(false)}>
              保留动态
            </button>
            <button className="danger-button" onClick={() => remove(true)}>
              取消并清理动态
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
