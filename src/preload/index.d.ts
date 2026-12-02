import type { DesktopApi } from '../shared/types'

declare global {
  interface Window {
    shopApi: DesktopApi
  }
}

export {}
