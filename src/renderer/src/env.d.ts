/// <reference types="vite/client" />

import type { MercariPulseApi } from '../../shared/types'

declare global {
  interface Window {
    qqBots: import('../../shared/types').QQApi
    mercariPulse: MercariPulseApi
  }
}

export {}
