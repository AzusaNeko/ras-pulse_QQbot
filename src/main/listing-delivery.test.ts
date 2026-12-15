import { expect, it } from 'vitest'
import type { MercariItem, QQBotTarget } from '../shared/types'
import { groupActivity, planListing, type DeliveryHistory } from './listing-delivery'
import { defaultState } from './store'

const listing: MercariItem = {
  id: 'm1', name: 'AB camera', price: 500, thumbnail: '', url: '', status: 'on_sale',
  keyword: 'A', subscriptionId: 'a', detectedAt: 1000, updatedAt: 10, discoveryType: 'new'
}

function target(id: string, keywords: string[], type: QQBotTarget['type'] = 'group'): QQBotTarget {
  return {
    id, targetId: id, type, enabled: true, label: id, botId: 'bot',
    keywords: keywords.map(keyword => ({ keyword, excludeKeywords: [] }))
  }
}

it('reserves only eligible destinations, including delayed targets, per version', () => {
  const history: DeliveryHistory = {}
  const settings = structuredClone(defaultState.settings)
  const filtered = target('filtered', ['A', 'B'])
  filtered.keywords[0].excludeKeywords.push('camera')
  settings.qqBots = [{
    id: 'bot', enabled: true, appId: '123', commandPanelIds: {},
    targets: [target('both', ['A','B']), target('both', ['B'], 'c2c'), target('B-only', ['B']),
      filtered, { ...target('disabled', ['A']), enabled: false }, { ...target('unbound', ['A']), label: '' }]
  }]
  settings.bark.enabled = true
  settings.bark.devices = [{ id: '1', name: '1', enabled: true }, { id: '2', name: '2', enabled: false }]
  const a = planListing(history, listing, settings, false)
  expect(a.desktop).toBe(false)
  expect(a.devices.map(d => d.id)).toEqual(['1'])
  expect(a.bots[0].targets.map(t => t.targetId)).toEqual(['both'])
  settings.bark.devices[1].enabled = true
  const b = planListing(history, { ...listing, keyword: 'B' }, settings, true)
  expect(b.announce).toBe(false)
  expect(b.desktop).toBe(true)
  expect(b.devices.map(d => d.id)).toEqual(['2'])
  expect(b.bots[0].targets.map(t => t.type + '/' + t.targetId)).toEqual(['c2c/both', 'group/B-only', 'group/filtered'])
  const replay = planListing(history, listing, settings, true)
  expect(replay).toEqual({ announce: false, desktop: false, devices: [], bots: [] })
  const edit = { ...listing, discoveryType: 'updated' as const, updatedAt: 11, price: 400 }
  const changed = planListing(history, edit, settings, true)
  expect(changed.desktop).toBe(true)
  expect(changed.devices).toHaveLength(2)
  expect(changed.bots[0].targets).toHaveLength(1)
  expect(planListing(history, { ...edit, updatedAt: 10 }, settings, true)).toEqual(replay)
})

it('groups before applying the feed cap and keeps the newest version and all labels', () => {
  const items = [
    { ...listing }, { ...listing, id: 'm2' }, { ...listing, id: 'm3' },
    { ...listing, keyword: 'B', subscriptionId: 'b', updatedAt: 12, price: 400 }
  ]
  const cards = groupActivity(items, 2)
  expect(cards.map(x => x.id)).toEqual(['m1','m2'])
  expect(cards[0]).toMatchObject({ price: 400, matchedKeywords: ['A','B'] })
  expect(items[0].price).toBe(500)
})
