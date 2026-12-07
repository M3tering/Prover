'use strict'

function actionTransports(env = process.env) {
  function enabled(transport) {
    const name = `ACTION_${transport}_ENABLED`
    const value = env[name]?.trim().toLowerCase()
    if (!value || value === 'true') return true
    if (value === 'false') return false
    throw new Error(`${name} must be true or false`)
  }
  return {
    https: enabled('HTTPS'),
    streamr: enabled('STREAMR') && Boolean(env.STREAM_ID),
    waku: enabled('WAKU') && Boolean(env.WAKU_REST_URL)
  }
}

module.exports = { actionTransports }
