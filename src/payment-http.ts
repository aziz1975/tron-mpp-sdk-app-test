import type { IncomingMessage } from 'node:http'
import { Constants, Credential } from 'mppx'
import { Charge } from '@trondao/tron-mpp-sdk'
import { Mppx } from '@trondao/tron-mpp-sdk/client'

const { authorization, paymentAuthorization } = Constants.Headers
export type PaymentHeader = typeof authorization | typeof paymentAuthorization

export function loadPaymentHeader(): PaymentHeader {
  const field = process.env.MPP_PAYMENT_HEADER?.trim() || authorization
  if (field !== authorization && field !== paymentAuthorization) {
    throw new Error('MPP_PAYMENT_HEADER must be Authorization or Payment-Authorization.')
  }
  return field
}

// Check the raw request before schema parsing can discard duplicate expiry fields.
export function validateChargeOffer(challenge: { request: Record<string, unknown>; expires?: string | undefined }) {
  if (Object.hasOwn(challenge.request, 'expires')) throw new Error('Charge request must not contain expires.')
  Charge.assertChallengeActive(challenge)
  Charge.RequestSchema.parse(challenge.request)
}

// Use the SDK's offer filtering without installing a fetch wrapper or signing.
const { transport } = Mppx.create({ methods: [], polyfill: false })
export async function paymentChallenge(response: Response, intent: 'charge' | 'session') {
  if (response.status !== 402) throw new Error(`Expected a ${intent} challenge, received HTTP ${response.status}.`)
  const offers = await transport.getChallenges(response)
  const challenge = offers.find(offer => offer.method === 'tron' && offer.intent === intent)
  if (!challenge) throw new Error(`No supported TRON ${intent} challenge.`)
  if (intent === 'charge') validateChargeOffer(challenge)
  return challenge
}

// Always follow the signed challenge, including when resuming an older journal.
export function paymentHeaders(credential: string) {
  const { header } = Credential.deserialize(credential).challenge
  if (header !== undefined && header !== paymentAuthorization) throw new Error('Unsupported payment header.')
  return { [header ?? authorization]: credential }
}

export function submittedPayment(request: IncomingMessage, field: PaymentHeader) {
  const values = request.headersDistinct[field.toLowerCase()] ?? []
  return Credential.extractPaymentScheme(values.join(', '))
}
