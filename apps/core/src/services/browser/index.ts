import { assetService } from '../AssetService'
import { browserRunnerSupervisor } from './BrowserRunnerSupervisor'
import { WebBrowseService } from './WebBrowseService'

export { browserRunnerSupervisor } from './BrowserRunnerSupervisor'
export { readBrowserSettings, BROWSER_SETTING_KEYS } from './BrowserSettings'
export {
  WebBrowseService,
  WEB_BROWSE_CAPABILITY_ID,
  WEB_BROWSE_CAPABILITY_VERSION,
} from './WebBrowseService'

let singleton: WebBrowseService | null = null

export function getWebBrowseService(): WebBrowseService {
  singleton ??= new WebBrowseService({ runner: browserRunnerSupervisor, assets: assetService })
  return singleton
}
