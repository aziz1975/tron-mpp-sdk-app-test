import { Receipt } from 'mppx'

import { createPaymentClientMethod } from './payment-client.js'
import { jsonForDisplay } from './display.js'
import { loadClientConfig } from './config.js'
import { assertTronNetwork } from './tron.js'

const config = loadClientConfig()
await assertTronNetwork(config)
const client = createPaymentClientMethod(config)
try {
  const { id, response, cached } = await client.purchase('client', process.argv[2])
  console.log(`Charge order: ${id}${cached ? ' (saved result)' : ''}`)
  const body: unknown = await response.json()

  console.log(`HTTP status: ${response.status}`)
  console.log(`Payment-Receipt: ${response.headers.has('payment-receipt') ? 'present' : 'missing'}`)
  console.log('Response:', jsonForDisplay(body))

  if (response.ok && response.headers.has('payment-receipt')) {
    console.log(`Confirmed TRC-20 transaction: ${Receipt.fromResponse(response).reference}`)
  }

  if (!response.ok) process.exitCode = 1
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Charge request failed.')
  process.exitCode = 1
} finally { client.close() }
