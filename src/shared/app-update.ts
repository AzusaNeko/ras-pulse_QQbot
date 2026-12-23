export type UpdateAction = 'check' | 'download' | 'install'

export type AppUpdateState =
  | { phase: 'idle' | 'checking' | 'current' }
  | { phase: 'unsupported' | 'error'; message: string }
  | {
      phase: 'available' | 'downloading' | 'ready' | 'installing'
      version: string
      notes: string
      size?: number
      percent?: number
    }
