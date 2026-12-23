export type GoogleFetch = (url: string, init: RequestInit) => Promise<Response>

// A dedicated non-persistent Chromium session follows Windows proxy/PAC
// settings without sharing Mercari routing, browser cookies or cached data.
export function googleSystemFetch(channel: Pick<Electron.Session, 'setProxy' | 'fetch'>): GoogleFetch {
  let configured: Promise<void> | undefined
  return async (url, init) => {
    configured ??= channel.setProxy({ mode: 'system' }).catch(error => {
      configured = undefined
      throw error
    })
    await configured
    return channel.fetch(url, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store' })
  }
}
