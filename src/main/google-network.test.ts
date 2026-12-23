import { describe, expect, it, vi } from 'vitest'
import { googleSystemFetch } from './google-network'

const endpoint = 'https://oauth2.googleapis.com/token'

describe('Google 独立网络会话', () => {
  it('首次请求才初始化系统代理，在准备完成前不发出任何请求', async () => {
    let finishProxySetup!: () => void
    const ready = new Promise<void>(resolve => { finishProxySetup = resolve })
    const channel = { setProxy: vi.fn(() => ready), fetch: vi.fn(async () => Response.json({})) }
    const send = googleSystemFetch(channel)
    expect(channel.setProxy).not.toHaveBeenCalled()
    const body = new URLSearchParams({ grant_type: 'authorization_code' })
    const signal = new AbortController().signal
    const jobs = [
      send(endpoint, { method: 'POST', body, signal }),
      send('https://www.googleapis.com/oauth2/v3/certs', { method: 'GET', redirect: 'manual' })
    ]
    expect(channel.setProxy).toHaveBeenCalledExactlyOnceWith({ mode: 'system' })
    expect(channel.fetch).not.toHaveBeenCalled()
    finishProxySetup()
    await Promise.all(jobs)
    expect(channel.fetch).toHaveBeenCalledWith(endpoint, {
      method: 'POST', body, signal, credentials: 'omit', redirect: 'error', cache: 'no-store'
    })
    expect(channel.fetch).toHaveBeenCalledWith('https://www.googleapis.com/oauth2/v3/certs',
      expect.objectContaining({ method: 'GET', redirect: 'error', credentials: 'omit' }))
  })

  it('代理初始化失败不直连，下次操作可以重新初始化，失败的 POST 不自动重放', async () => {
    const channel = {
      setProxy: vi.fn().mockRejectedValueOnce(new Error('proxy not ready')).mockResolvedValue(undefined),
      fetch: vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(Response.json({}))
    }
    const send = googleSystemFetch(channel)
    await expect(send(endpoint, { method: 'POST' })).rejects.toThrow('proxy not ready')
    expect(channel.fetch).not.toHaveBeenCalled()
    await expect(send(endpoint, { method: 'POST' })).rejects.toThrow('timeout')
    expect(channel.fetch).toHaveBeenCalledOnce()
    expect((await send(endpoint, { method: 'POST' })).ok).toBe(true)
    expect(channel.setProxy).toHaveBeenCalledTimes(2)
    expect(channel.fetch).toHaveBeenCalledTimes(2)
  })
})
