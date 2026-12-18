import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { chargeStore, validOrderId } from './charge-store.js'
import { Mppx, tron } from '@trondao/tron-mpp-sdk/server'
import { createChargeAdapter, createTronWebTransport, type TronTransport } from '@trondao/tron-mpp-sdk/tronweb'
import type { ServerConfig } from './config.js'
import { createTronWeb } from './tron.js'
import { submittedPayment } from './payment-http.js'

export async function createAppServer(config: ServerConfig, transport: TronTransport = createTronWebTransport(createTronWeb({ ...config, privateKey: config.relayerPrivateKey }), { chainId: config.chainId })) {
  const adapter = createChargeAdapter(transport, {
    timeoutMs: config.transactionTimeoutMs, pollIntervalMs: config.pollIntervalMs, minConfirmations: config.minConfirmations,
  })
  const store = chargeStore(join(config.chargeStateDir, 'server.sqlite'))
  const chargeMethod = tron.charge({
    adapter, chainId: config.chainId, currency: config.tokenAddress, recipient: config.recipientAddress,
    credentialTypes: [config.credentialType], ...(config.permit2 ? { permit2: config.permit2 } : {}), store,
  })
  try {
    await chargeMethod.ready
  } catch (error) {
    store.close()
    throw error
  }
  const payment = Mppx.create({ secretKey: config.mppSecretKey, methods: [chargeMethod],
    requiresAuth: config.paymentHeader === 'Payment-Authorization' })
  const server = createServer(async (request, response) => {
    const startedAt = performance.now()
    const authorization = submittedPayment(request, config.paymentHeader)
    try {
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
      response.once('finish', () => {
        console.log(`${new Date().toISOString()} ${request.method ?? 'UNKNOWN'} ${url.pathname} -> ${response.statusCode}` +
          ` authorization=${authorization ? 'present' : 'absent'}` +
          ` receipt=${response.hasHeader('payment-receipt') ? 'present' : 'absent'}` +
          ` durationMs=${Math.round(performance.now() - startedAt)}`)
      })
      if (request.method === 'GET' && url.pathname === '/health') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ status: 'ok', network: 'nile', chainId: config.chainId, currency: config.tokenAddress,
          credentialType: config.credentialType, ...(config.permit2 ? { permit2: config.permit2 } : {}) }))
        return
      }
      const receiptOnly = request.method === 'GET' && url.pathname === '/premium/receipt'
      if (!receiptOnly && (request.method !== 'GET' || url.pathname !== '/premium')) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'Not found' }))
        return
      }
      const selected = url.searchParams.getAll('orderId')
      if (selected.length > 1 || (selected.length && !validOrderId(selected[0]))) {
        response.writeHead(400).end('Invalid order ID.')
        return
      }
      // Bare /premium clients echo their server-issued order in the signed challenge.
      let echoed: unknown
      if (!selected.length && authorization) {
        try {
          const submitted = new Request('http://localhost/premium', { headers: { [config.paymentHeader]: authorization } })
          echoed = payment.transport.getCredential(submitted)?.challenge.request.externalId
        } catch { /* The SDK returns the protocol error for malformed credentials. */ }
      }
      const externalId = selected[0] ?? (validOrderId(echoed) ? echoed : randomUUID())
      const receiptKey = authorization
        ? `app:charge:receipt:${externalId}:${createHash('sha256').update(authorization).digest('hex')}` : undefined
      if (receiptOnly) {
        response.setHeader('Cache-Control', 'no-store')
        // This lookup bypasses the paid handler. Accept only the original single credential.
        const otherField = config.paymentHeader === 'Authorization' ? 'Payment-Authorization' : 'Authorization'
        if (authorization && (request.headersDistinct[config.paymentHeader.toLowerCase()]?.join(', ') !== authorization ||
          submittedPayment(request, otherField))) {
          response.writeHead(400).end('Send only the original payment credential.')
          return
        }
        const receipt = receiptKey && await store.get(receiptKey)
        if (typeof receipt !== 'string') { response.writeHead(404).end(); return }
        response.writeHead(200, { 'payment-receipt': receipt, 'content-type': 'application/json' })
        response.end(JSON.stringify({ message: 'Recovered the receipt for the original payment.', orderId: externalId }))
        return
      }
      const paidRoute = Mppx.toNodeListener(payment.charge({
        amount: config.paymentAmountAtomic, description: 'TRC-20 charge integration test', externalId,
      }))
      const result = await paidRoute(request, response)
      if (result.status !== 200) return
      // The Node listener defers the header until writeHead. Save the verified
      // receipt before sending success so a lost response remains recoverable.
      const receipt = result.withReceipt(new Response(null)).headers.get('payment-receipt')
      if (!receiptKey || typeof receipt !== 'string') throw new Error('Missing verified charge receipt.')
      await store.put(receiptKey, receipt)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        message: 'TRC-20 payment verified. Premium content unlocked.', network: 'nile', currency: config.tokenAddress,
        paymentReceiptAttached: response.hasHeader('payment-receipt'),
      }))
    } catch {
      console.error('Charge request failed.')
      if (!response.headersSent) {
        response.removeHeader('payment-receipt')
        response.writeHead(500, { 'content-type': 'application/json' })
      }
      if (!response.writableEnded) response.end(JSON.stringify({ error: 'Internal server error' }))
    }
  })
  server.once('close', () => store.close())
  return server
}
