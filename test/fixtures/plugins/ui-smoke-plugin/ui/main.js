const sessionId = document.documentElement.dataset.sessionId
const nonce = document.documentElement.dataset.bootstrapNonce

window.parent.postMessage(
  { message_type: 'SARA_PLUGIN_UI_READY', session_id: sessionId, nonce },
  '*'
)
