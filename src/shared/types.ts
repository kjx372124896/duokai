export type ProfilePathMode = 'default' | 'custom'
export type RuntimeStatus = 'not_started' | 'starting' | 'running' | 'closing' | 'error'

export interface StoreRecord {
  id: string
  storeName: string
  platform: string
  shopIdentifier: string | null
  profilePath: string
  profilePathMode: ProfilePathMode
  startUrl: string
  remark: string
  createdAt: string
  updatedAt: string
}

export interface StoreInput {
  storeName: string
  platform: string
  shopIdentifier?: string
  profilePathMode: ProfilePathMode
  customProfilePath?: string
  startUrl?: string
  remark?: string
}

export interface StoreUpdateInput {
  storeName: string
  platform: string
  shopIdentifier?: string
  startUrl: string
  remark: string
}

export interface AppSettings {
  defaultProfileRoot: string
  chromeExecutablePath: string
  defaultStartUrl: string
}

export interface ChromeInfo {
  path: string | null
  version: string | null
}

export interface StoreRuntimeState {
  storeId: string
  status: RuntimeStatus
  pid?: number
  port?: number
  message?: string
}

export type ChromeAction = 'launch' | 'close'

export type BatchChromeResult =
  { storeId: string; state: StoreRuntimeState } | { storeId: string; error: string }

export interface LaunchHistoryEntry {
  id: number
  storeId: string
  storeName: string | null
  action: string
  status: string
  createdAt: string
}

export interface DesktopApi {
  getUpdateState: () => Promise<import('./updates').UpdateState>
  checkForUpdates: () => Promise<import('./updates').UpdateState>
  downloadUpdate: () => Promise<import('./updates').UpdateState>
  cancelUpdateDownload: () => Promise<import('./updates').UpdateState>
  installUpdate: () => Promise<import('./updates').UpdateState>
  onUpdateChanged: (handler: (state: import('./updates').UpdateState) => void) => () => void
  getAuthState: () => Promise<import('./auth').AuthState>
  restoreAuth: () => Promise<import('./auth').AuthState>
  login: (username: string, password: string) => Promise<import('./auth').AuthState>
  logout: () => Promise<import('./auth').AuthState>
  retryConnection: () => Promise<import('./auth').AuthState>
  applyDeviceChange: (reason: string) => Promise<import('./auth').AuthState>
  pollDeviceChange: () => Promise<import('./auth').AuthState>
  onAuthChanged: (handler: (state: import('./auth').AuthState) => void) => () => void

  getCollectionState: () => Promise<import('./reports').CollectionState>
  startCollection: (
    range: import('./reports').ReportDateRange | string
  ) => Promise<import('./reports').CollectionBatch>
  retryCollection: (
    batchId: string,
    recreateUncertain?: boolean
  ) => Promise<import('./reports').CollectionBatch>
  stopCollection: () => Promise<void>
  checkReportDatabase: () => Promise<import('./reports').ReportDatabaseStatus>
  openReportDirectory: () => Promise<void>
  listStores: () => Promise<StoreRecord[]>
  createStore: (input: StoreInput) => Promise<StoreRecord>
  updateStore: (id: string, input: StoreUpdateInput) => Promise<StoreRecord>
  deleteStore: (id: string) => Promise<{ deleted: boolean; profileRetained: boolean }>
  chooseDirectory: () => Promise<string | null>
  chooseChromeExecutable: () => Promise<string | null>
  getSettings: () => Promise<AppSettings>
  setDefaultProfileRoot: (path: string) => Promise<AppSettings>
  setChromeExecutablePath: (path: string) => Promise<AppSettings>
  detectChrome: () => Promise<ChromeInfo>
  launchStore: (id: string) => Promise<StoreRuntimeState>
  closeStore: (id: string) => Promise<StoreRuntimeState>
  runChromeBatch: (action: ChromeAction, ids: string[]) => Promise<BatchChromeResult[]>
  getRuntimeStates: () => Promise<StoreRuntimeState[]>
  listLaunchHistory: () => Promise<LaunchHistoryEntry[]>
  openProfileDirectory: (id: string) => Promise<void>
}
