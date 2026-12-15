import { expect, it } from 'vitest'
import { parseCategory } from '../shared/search-mode'

it('accepts a single numeric category or a Japanese Mercari search link only', () => {
  expect(parseCategory(' 1289 ')).toBe(1289)
  expect(parseCategory('https://jp.mercari.com/search?category_id=1289&status=on_sale')).toBe(1289)
  for (const input of ['-1', '3.8', '0', 'https://example.com/search?category_id=1', '1,2', 'https://jp.mercari.com/search?category_id=1&category_id=2']) {
    expect(parseCategory(input)).toBeUndefined()
  }
})
