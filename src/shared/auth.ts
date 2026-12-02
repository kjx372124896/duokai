export interface ClientUser {
  id: string
  username: string
  displayName: string
  role: string
}
export interface AuthState {
  status: 'signedOut' | 'authenticated' | 'offline' | 'deviceBound' | 'pending'
  serverUrl: string
  deviceLabel: string
  user?: ClientUser
  message?: string
  changeStatus?: 'pending' | 'approved' | 'rejected'
}
