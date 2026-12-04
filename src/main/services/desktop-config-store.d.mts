export function readDesktopConfigStore(options: {
  isPackaged: boolean
  configDirectory: string
  userDataDirectory: string
  environment?: Record<string, string | undefined>
}): Record<string, string>
