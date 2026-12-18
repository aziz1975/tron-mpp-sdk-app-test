import { Receipt } from 'mppx'

import { createPaymentClientMethod } from './payment-client.js'
import { responseTextForDisplay } from './display.js'
import { loadClientConfig } from './config.js'
import { assertTronNetwork } from './tron.js'
import { paymentHeaders } from './payment-http.js'

const config = loadClientConfig()
await assertTronNetwork(config)
const client = createPaymentClientMethod(config)
try {
  const { id, url, authorization, response: acceptedResponse } = await client.purchase('replay', process.argv[2])
  console.log(`Charge order: ${id}`)
  console.log(`First submission: ${acceptedResponse.status}`)
  console.log('First response:', responseTextForDisplay(await acceptedResponse.text()))

  if (acceptedResponse.status !== 200) {
    throw new Error('The first credential submission was not accepted.')
  }
  console.log(`Confirmed TRC-20 transaction: ${Receipt.fromResponse(acceptedResponse).reference}`)

  const replayResponse = await fetch(url, { headers: paymentHeaders(authorization), redirect: 'error' })
  console.log(`Replay submission: ${replayResponse.status}`)
  console.log('Replay response:', responseTextForDisplay(await replayResponse.text()))

  if (replayResponse.status !== 402 || replayResponse.headers.has('payment-receipt')) {
    throw new Error(`Expected replay rejection with HTTP 402 and no receipt, received ${replayResponse.status}.`)
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Charge request failed.')
  process.exitCode = 1
} finally { client.close() }
