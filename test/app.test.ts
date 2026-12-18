import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chargeStore } from '../src/charge-store.js'
import { once } from 'node:events'
import { createAppServer } from '../src/app.js'
import { createPaymentClientMethod } from '../src/payment-client.js'
import { paymentHeaders } from '../src/payment-http.js'
import { test } from 'node:test'
import { Challenge, Credential, Receipt } from 'mppx'
import { Mppx } from '@trondao/tron-mpp-sdk/client'
import { normalizeAddress } from '@trondao/tron-mpp-sdk'
import { simulatedTransport, serverConfig, clientConfig, fixture, token, recipient, chainId, payer } from './helpers.js'

test('charge server startup rejects an invalid token contract', async () => {
  const { transport } = simulatedTransport()
  transport.checkToken = async () => { throw new Error('Invalid token contract') }
  await assert.rejects(createAppServer(serverConfig(), transport), /Invalid token contract/)
})

test('TRC-20 charge app HTTP integration', async t => {
  const f = await fixture(); t.after(f.close)
  await t.test('health, routing and atomic token challenge', async () => {
    assert.deepEqual(await (await fetch(`${f.url}/health`)).json(), { status: 'ok', network: 'nile', chainId, currency: token, credentialType: 'transaction' })
    for (const [path, method] of [['/missing', 'GET'], ['/premium', 'POST'], ['/health', 'POST']] as const) {
      assert.equal((await fetch(`${f.url}${path}`, { method })).status, 404)
    }
    const c = await f.challenge()
    assert.equal(c.request.amount, '1000000')
    assert.equal(normalizeAddress(c.request.currency), token)
    assert.equal(normalizeAddress(c.request.recipient), recipient)
    assert.equal(c.request.methodDetails.chainId, chainId)
    assert.deepEqual(c.request.methodDetails.credentialTypes, ['transaction'])
    assert(!('asset' in c.request.methodDetails))
  })
  await t.test('client signs without broadcasting; server submits once and returns a receipt', async () => {
    const before = f.counters.broadcasts
    const header = await f.method.createCredential({ challenge: await f.challenge() })
    assert.equal(f.counters.broadcasts, before)
    assert.equal((Credential.deserialize(header).payload as { type: string }).type, 'transaction')
    const response = await f.submit(header)
    assert.equal(response.status, 200)
    assert.equal(f.counters.broadcasts, before + 1)
    assert.equal((await response.json()).paymentReceiptAttached, true)
    const receipt = Receipt.fromResponse(response)
    assert.equal(receipt.status, 'success')
    assert.equal(receipt.method, 'tron')
    assert.match(receipt.reference, /^[0-9a-f]{64}$/)
  })
  await t.test('automatic 402 -> signed transfer -> paid fetch', async () => {
    const client = Mppx.create({ methods: [f.method], polyfill: false })
    const response = await client.fetch(`${f.url}/premium`)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).currency, token)
    assert(response.headers.has('Payment-Receipt'))
  })
  await t.test('sequential and concurrent credential replay never deliver twice', async () => {
    for (const concurrent of [false, true]) {
      const header = await f.method.createCredential({ challenge: await f.challenge() })
      const before = f.counters.broadcasts
      const responses = concurrent ? await Promise.all([f.submit(header), f.submit(header)]) : [await f.submit(header), await f.submit(header)]
      assert.equal(responses.filter(r => r.status === 200).length, 1)
      for (const response of responses) assert([200, 402, 503].includes(response.status))
      // A concurrent loser may see an in-flight 503; once settled it is a definitive replay.
      assert.equal((await f.submit(header)).status, 402)
      assert.equal(f.counters.broadcasts, before + 1)
    }
  })
  await t.test('changed challenge terms and source reject before broadcasting', async () => {
    for (const mutation of ['amount', 'recipient', 'token', 'source', 'challenge']) {
      const header = await f.method.createCredential({ challenge: await f.challenge() })
      const changed = Credential.deserialize(header)
      if (mutation === 'amount') changed.challenge.request.amount = '2'
      if (mutation === 'recipient') changed.challenge.request.recipient = token
      if (mutation === 'token') changed.challenge.request.currency = recipient
      if (mutation === 'source') changed.source = `did:pkh:tron:${chainId}:${recipient}`
      if (mutation === 'challenge') changed.challenge.id += 'tampered'
      const before = f.counters.broadcasts
      assert.equal((await f.submit(Credential.serialize(changed))).status, 402)
      assert.equal(f.counters.broadcasts, before)
      assert.equal((await f.submit(header)).status, 200)
    }
  })
  for (const condition of ['pending', 'rpcFailure', 'confirmations'] as const) {
    await t.test(`recovers ${condition} without broadcasting a second payment`, async () => {
      const header = await f.method.createCredential({ challenge: await f.challenge() })
      if (condition === 'confirmations') f.flags.currentBlock = 98
      else f.flags[condition] = true
      const before = f.counters.broadcasts
      const response = await f.submit(header)
      assert.equal(response.status, 503)
      assert(!response.headers.has('Payment-Receipt'))
      if (condition === 'confirmations') f.flags.currentBlock = 100
      else f.flags[condition] = false
      assert.equal((await f.submit(header)).status, 200)
      assert.equal(f.counters.broadcasts, before + 1)
    })
  }
  for (const condition of ['failed', 'wrongAmount', 'wrongRecipient', 'wrongPayer', 'wrongToken', 'missingLog'] as const) {
    await t.test(`rejects definitive ${condition} evidence`, async () => {
      const header = await f.method.createCredential({ challenge: await f.challenge() })
      f.flags[condition] = true
      const response = await f.submit(header)
      assert.equal(response.status, 402)
      assert(!response.headers.has('Payment-Receipt'))
      f.flags[condition] = false
      assert.equal((await f.submit(header)).status, 402)
    })
  }
})

test('alternate payment field, duplicate rejection and translated description', async t => {
  const f = await fixture({ paymentHeader: 'Payment-Authorization' })
  t.after(f.close)
  const challenge = await f.challenge()
  assert.equal(challenge.header, 'Payment-Authorization')
  const signed = await f.method.createCredential({ challenge })
  const second = await f.method.createCredential({ challenge: await f.challenge() })
  const wrong = await f.submit(signed)
  assert.equal(wrong.status, 402)
  assert(!wrong.headers.has('Payment-Receipt'))
  const duplicate = await fetch(`${f.url}/premium`, { headers: { 'Payment-Authorization': `${signed}, ${second}` } })
  assert.equal(duplicate.status, 400)
  assert(!duplicate.headers.has('Payment-Receipt'))
  const missing = await fetch(`${f.url}/missing`, { headers: paymentHeaders(signed) })
  assert.equal(missing.status, 404)
  assert(!missing.headers.has('WWW-Authenticate'))
  assert(!missing.headers.has('Payment-Receipt'))
  assert.equal(f.counters.broadcasts, 0)
  const echo = Credential.deserialize(signed)
  echo.challenge.description = 'Translated display text'
  const paid = await fetch(`${f.url}/premium`, { headers: { Authorization: 'Bearer app', ...paymentHeaders(Credential.serialize(echo)) } })
  assert.equal(paid.status, 200)
  assert.equal(Receipt.Schema.parse(Receipt.fromResponse(paid)).challengeId, challenge.id)
  const ambiguous = await fetch(`${f.url}/premium/receipt`, {
    headers: { 'Payment-Authorization': Credential.serialize(echo), Authorization: second },
  })
  assert.equal(ambiguous.status, 400)
  assert(!ambiguous.headers.has('Payment-Receipt'))
  assert.equal(f.counters.broadcasts, 1)
})

test('an unsupported header never reaches the wallet or gets saved as a usable offer', async t => {
  const f = await fixture({ paymentHeader: 'Payment-Authorization' })
  t.after(f.close)
  const original = globalThis.fetch
  const mock = t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
    const response = await original(...args)
    const offer = response.headers.get('www-authenticate')!
    return new Response(null, { status: 402, headers: { 'www-authenticate': offer.replace('Payment-Authorization', 'X-Payment') } })
  })
  await assert.rejects(f.client.purchase('client'), /No supported TRON charge challenge/)
  assert.equal(mock.mock.callCount(), 1)
  assert.equal(f.counters.signatures, 0)
  assert.equal(f.counters.broadcasts, 0)
  mock.mock.restore()
  assert.equal((await f.client.purchase('client')).response.status, 200)
})

test('charge rejects malformed credentials and invalid payloads before broadcast', async t => {
  const f = await fixture(); t.after(f.close)
  const challenge = await f.challenge()
  const signed = await f.method.createCredential({ challenge })
  const envelope = JSON.parse(Buffer.from(signed.slice('Payment '.length), 'base64url').toString())
  envelope.challenge.description = '??????'
  const raw = JSON.stringify(envelope)
  const standard = Buffer.from(raw).toString('base64').replace(/=+$/, '')
  assert.match(standard, /\//)
  const padded = Buffer.from(raw + (raw.length % 3 === 0 ? ' ' : '')).toString('base64').replaceAll('+', '-').replaceAll('/', '_')
  assert.match(padded, /=$/)
  const withPayload = (payload: unknown) => Buffer.from(JSON.stringify({ ...envelope, payload })).toString('base64url')
  for (const [encoded, problem] of [
    [standard, 'malformed-credential'], [padded, 'malformed-credential'],
    [withPayload(null), 'malformed-credential'], [withPayload({}), 'invalid-payload'],
    [withPayload({ type: 'hash', hash: 'ab'.repeat(32) }), 'invalid-payload'],
  ] as const) {
    const response = await f.submit(`Payment ${encoded}`)
    assert.equal(response.status, 402)
    assert.equal((await response.json()).type, `https://paymentauth.org/problems/${problem}`)
    assert(response.headers.has('www-authenticate'))
    assert(!response.headers.has('payment-receipt'))
    assert.equal(f.counters.broadcasts, 0)
  }
  assert.equal((await f.submit(signed)).status, 200)
})

test('charge rejects duplicate expiry before saving and refreshes a legacy unsigned order', async t => {
  const f = await fixture(); t.after(f.close)
  const id = 'legacy-order'
  const offer = Challenge.fromResponse(await fetch(`${f.url}/premium?orderId=${id}`))
  const challenge = Challenge.serialize({ ...offer, request: { ...offer.request, expires: offer.expires } })
  const mock = t.mock.method(globalThis, 'fetch', async () =>
    new Response(null, { status: 402, headers: { 'www-authenticate': challenge } }))
  await assert.rejects(f.client.purchase('client', id), /expires/)
  assert.equal(f.counters.signatures, 0)
  mock.mock.restore()

  const journal = chargeStore(join(f.client.config.chargeStateDir, 'client.sqlite'))
  t.after(journal.close)
  const orderKey = `app:charge:purchase:${JSON.stringify([f.url, chainId, payer])}:${id}`
  assert.equal(await journal.get(orderKey), null)
  await journal.put(orderKey, { challenge })
  const retry = await f.client.purchase('client')
  assert.equal(retry.id, id)
  assert.equal(retry.response.status, 200)
  assert.equal(f.counters.signatures, 1)
  assert.equal(f.counters.broadcasts, 1)
})

const restartCases = [
  { paymentHeader: 'Authorization', lostResponse: false },
  { paymentHeader: 'Authorization', lostResponse: true },
  { paymentHeader: 'Payment-Authorization', lostResponse: false },
  { paymentHeader: 'Payment-Authorization', lostResponse: true },
] as const
for (const { paymentHeader, lostResponse } of restartCases) {
  test(`a purchase survives both restarts with one broadcast (${paymentHeader}, lost success response: ${lostResponse})`, async t => {
    const sim = simulatedTransport(), config = { ...serverConfig(), paymentHeader }
    let server = await createAppServer(config, sim.transport)
    const listen = async (port: number) => {
      server.prependListener('request', (_req, res) => res.setHeader('connection', 'close'))
      server.listen(port, '127.0.0.1')
      await once(server, 'listening')
    }
    const stop = () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
    await listen(0)
    t.after(stop)
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const clientOptions = { ...clientConfig(), serverUrl: `http://127.0.0.1:${address.port}` }
    const first = createPaymentClientMethod(clientOptions, sim.transport)
    sim.flags.pending = true
    const pending = await first.purchase('client')
    first.close()
    assert.equal(pending.response.status, 503)
    assert.equal(Credential.deserialize(pending.authorization).challenge.request.externalId, pending.id)
    sim.flags.pending = false
    if (lostResponse) {
      // The origin accepted the request, but the client never saved the response.
      assert.equal((await fetch(pending.url, { headers: paymentHeaders(pending.authorization) })).status, 200)
    }
    await stop()
    const previous = config.mppSecretKey
    assert(typeof previous === 'string')
    const current = 'n'.repeat(32)
    server = await createAppServer({ ...config, mppSecretKey: [current, previous] }, sim.transport)
    await listen(address.port)
    const restarted = createPaymentClientMethod(clientOptions, sim.transport)
    t.after(restarted.close)
    const fresh = Challenge.fromResponse(await fetch(pending.url), { methods: [restarted.method] })
    assert.equal(fresh.request.externalId, pending.id)
    assert(Challenge.verify(fresh, { secretKey: current }))
    assert(!Challenge.verify(fresh, { secretKey: previous }))
    await assert.rejects(restarted.method.createCredential({ challenge: fresh }), { status: 503 })
    const retry = await restarted.purchase('client')
    assert.equal(retry.response.status, 200)
    assert.equal(retry.id, pending.id)
    assert.equal(retry.authorization, pending.authorization)
    assert.equal(Receipt.fromResponse(retry.response).externalId, retry.id)
    assert.equal((await restarted.purchase('client', retry.id)).cached, true)
    assert.equal((await fetch(retry.url, { headers: paymentHeaders(retry.authorization) })).status, 402)
    const foreign = new URL('/premium/receipt?orderId=another-order', retry.url)
    assert.equal((await fetch(foreign, { headers: paymentHeaders(retry.authorization) })).status, 404)
    assert.equal(sim.counters.signatures, 1)
    assert.equal(sim.counters.broadcasts, 1)
    const next = await restarted.purchase('client')
    assert.notEqual(next.id, retry.id)
    assert.equal(next.response.status, 200)
    assert.equal(sim.counters.broadcasts, 2)
  })
}
