export type SearchMode = 'normal' | 'web' | 'category'

export interface SearchOptions {
  searchMode?: SearchMode
  categoryId?: number
}

export const modeNames = { normal: '普通模式', web: '官网参数', category: '分类监控' } as const

export function parseCategory(value: string): number | undefined {
  let input = value.trim()
  if (input.startsWith('https://')) {
    try {
      const url = new URL(input)
      if (url.origin !== 'https://jp.mercari.com' || url.pathname !== '/search' || url.searchParams.getAll('category_id').length !== 1) return
      input = url.searchParams.get('category_id') ?? ''
    } catch { return }
  }
  if (/^[1-9]\d*$/.test(input) && Number.isSafeInteger(Number(input))) return Number(input)
}

export function validateMode(input: SearchOptions) {
  const searchMode = input.searchMode ?? 'normal'
  if (!Object.hasOwn(modeNames, searchMode)) throw new Error('不支持此搜索模式')
  const categoryId = searchMode === 'category' ? input.categoryId : undefined
  if (searchMode === 'category' && (!Number.isSafeInteger(categoryId) || !categoryId || categoryId <= 0)) {
    throw new Error('请输入有效的煤炉分类 ID 或分类链接')
  }
  return { searchMode, categoryId }
}

export function titleMatches(name: string, keyword: string): boolean {
  const normalized = name.normalize('NFKC').toLowerCase()
  return keyword.normalize('NFKC').toLowerCase().trim().split(/\s+/).every(term => normalized.includes(term))
}
