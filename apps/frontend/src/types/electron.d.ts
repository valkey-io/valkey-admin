export interface ElectronNavigation {
  onNavigate: (callback: (route: string) => void) => void
}

export interface ValkeyAdminRuntime {
  wsToken: string
  wsHost?: string
  wsPort?: number
}

declare global {
  interface Window {
    electronNavigation: ElectronNavigation
    valkeyAdminRuntime?: ValkeyAdminRuntime
  }
}
