// Entry of the HTML panel. Orca wraps this module in a page and injects
// `window.orca` before it runs; everything else is ordinary DOM code.
import { startApp, type App } from './panel/app'
import { frameApi } from './panel/bridge'

/** Starts the panel, or explains why no supported host bridge was found. */
export function boot(): App | null {
  const frame = frameApi()
  if (!frame) {
    document.body.textContent = 'Podpost 需要在 Orca、独立本地面板（podpost panel）或 MCP Apps 宿主中打开：页面没有拿到面板桥。'
    return null
  }
  return startApp(frame)
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => void boot(), { once: true })
  else void boot()
}
