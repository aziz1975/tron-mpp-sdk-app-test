import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Challenge, Receipt } from 'mppx'
import { normalizeAddress } from '@trondao/tron-mpp-sdk'
import { chargeStore, validOrderId } from './charge-store.js'
import { tron } from '@trondao/tron-mpp-sdk/client'
import { createChargeAdapter, createTronWebTransport, type TronTransport } from '@trondao/tron-mpp-sdk/tronweb'
import { loadClientConfig, type ClientConfig } from './config.js'
import { createTronWeb } from './tron.js'
import { paymentChallenge, paymentHeaders, validateChargeOffer } from './payment-http.js'

function canResumeUnsignedOffer(serialized: string) {
  try {
    validateChargeOffer(Challenge.deserialize(serialized))
    return true
  } catch {
    // Older journals may contain an expired or malformed offer. No funds were signed.
    return false
  }
}

export function createPaymentClientMethod(
  config: ClientConfig = loadClientConfig(),
  transport: TronTransport = createTronWebTransport(createTronWeb({ ...config, privateKey: config.payerPrivateKey }), { chainId: config.chainId }),
) {
  const adapter = createChargeAdapter(transport, {
    timeoutMs: config.transactionTimeoutMs, pollIntervalMs: config.pollIntervalMs, minConfirmations: config.minConfirmations,
  })
  const store = chargeStore(join(config.chargeStateDir, 'client.sqlite'))
  const method = tron.charge({
    paymentStore: store,
    adapter, chainIds: [config.chainId], currencies: [config.tokenAddress], recipients: [config.recipientAddress],
    maxAtomicAmount: config.maxAtomicAmount, credentialTypes: [config.credentialType],
    ...(config.permit2 ? { permit2: config.permit2 } : {}),
  })
  const scope = JSON.stringify([config.serverUrl, config.chainId, normalizeAddress(transport.payer!)])
  type Order = { challenge: string; authorization?: string; receipt?: string; body?: string }
  const orderKey = (id: string) => `app:charge:purchase:${scope}:${id}`
  async function purchase(command: 'client' | 'replay', requestedId?: string) {
    if (requestedId !== undefined && !validOrderId(requestedId)) throw new Error('Invalid order ID. Use 1–128 letters, digits, dots, underscores or hyphens, starting with a letter or digit.')
    const activeKey = `app:charge:active:${scope}:${command}`
    const newId = requestedId ?? randomUUID()
    const id = await store.update(activeKey, raw => raw === null
      ? { op: 'set', value: newId, result: newId } : { op: 'noop', result: requestedId ?? String(raw) })
    const key = orderKey(id)
    const url = new URL('/premium', config.serverUrl)
    url.searchParams.set('orderId', id)
    const clearActive = () => store.update(activeKey, raw => raw === id ? { op: 'delete', result: undefined } : { op: 'noop', result: undefined })
    try {
      let order = await store.get(key) as Order | null
      if (order?.receipt && order.authorization) {
        await clearActive()
        return { id, url, authorization: order.authorization, response: new Response(order.body, { headers: { 'payment-receipt': order.receipt } }), cached: true }
      }
      if (!order || (!order.authorization && !canResumeUnsignedOffer(order.challenge))) {
        const initial = await fetch(url, { redirect: 'error' })
        const challenge = await paymentChallenge(initial, 'charge')
        if (challenge.request.externalId !== id) throw new Error('Merchant challenge does not match this purchase.')
        const fresh: Order = { challenge: Challenge.serialize(challenge) }
        const previous = order?.challenge
        order = await store.update(key, raw => {
          const current = raw as Order | null
          return !current || (!current.authorization && current.challenge === previous)
            ? { op: 'set', value: fresh, result: fresh } : { op: 'noop', result: current }
        })
      }
      const challenge = Challenge.deserialize(order.challenge, { methods: [method] })
      let authorization = order.authorization
      let response: Response | undefined
      if (authorization) {
        const lookup = new URL(url)
        lookup.pathname = '/premium/receipt'
        const found = await fetch(lookup, { headers: paymentHeaders(authorization), redirect: 'error' })
        if (found.status !== 404) response = found
      }
      if (!response) {
        authorization = await method.createCredential({ challenge })
        const signed = authorization
        await store.update(key, raw => {
          const current = raw as Order
          if (current.challenge !== order.challenge) throw new Error('Purchase challenge changed. Retry this order.')
          return { op: 'set', value: { ...current, authorization: signed }, result: undefined }
        })
        response = await fetch(url, { headers: paymentHeaders(authorization), redirect: 'error' })
      }
      if (!authorization) throw new Error('Missing saved charge credential.')
      if (!response.ok && response.headers.has('payment-receipt')) throw new Error('Unexpected receipt on an unsuccessful charge.')
      if (response.ok) {
        const receipt = Receipt.Schema.parse(Receipt.fromResponse(response))
        if (receipt.status !== 'success' || receipt.method !== 'tron' || receipt.challengeId !== challenge.id || receipt.externalId !== id) throw new Error('Receipt does not match this purchase.')
        const body = await response.clone().text()
        await store.update(key, raw => ({ op: 'set', value: { ...(raw as Order), receipt: Receipt.serialize(receipt), body }, result: undefined }))
        await clearActive()
      }
      return { id, url, authorization, response, cached: false }
    } catch (cause) {
      throw new Error(`Charge order ${id}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    }
  }
  return { config, method, purchase, close: store.close }
}
