import { APPEARANCE_BOOTSTRAP_SCRIPT } from './appearance-bootstrap-script'

export function AppearanceBootstrap() {
  return (
    <script
      id="sara-appearance-bootstrap"
      dangerouslySetInnerHTML={{ __html: APPEARANCE_BOOTSTRAP_SCRIPT }}
    />
  )
}
