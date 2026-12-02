export function captureAlimamaSession(options: {
  cdpPort: number
  background: boolean
}): Promise<{ platformMemberId: string | null }>
