'use strict'

function actionTransports(env = process.env) {
  return {
    port: env.PORT?.trim() || '',
    streamId: env.STREAM_ID?.trim() || '',
    wakuUrl: env.WAKU_REST_URL?.trim() || ''
  }
}

module.exports = { actionTransports }
