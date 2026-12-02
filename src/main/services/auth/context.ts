let accountId: string | null = null
export function setAccountId(value: string | null): void {
  accountId = value
}
export function currentAccountId(): string {
  if (!accountId) throw new Error('请先登录客户端账号。')
  return accountId
}
