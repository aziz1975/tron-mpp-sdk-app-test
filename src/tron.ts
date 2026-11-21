import { TronWeb } from 'tronweb'

export function createTronWeb(options: { fullHost: string; privateKey?: string | undefined; tronProApiKey?: string | undefined }): TronWeb {
  return new TronWeb({
    fullHost: options.fullHost,
    ...(options.privateKey ? { privateKey: options.privateKey } : {}),
    ...(options.tronProApiKey ? { headers: { 'TRON-PRO-API-KEY': options.tronProApiKey } } : {}),
  })
}

export async function assertTronNetwork(config: { fullHost: string; tronProApiKey?: string | undefined; chainId: number }): Promise<void> {
  const tronWeb = createTronWeb(config)
  const expected = `0x${config.chainId.toString(16)}`
  let response: { result?: unknown } | null
  try {
    response = await tronWeb.fullNode.request('jsonrpc', { jsonrpc: '2.0', method: 'eth_chainId', params: [], id: 1 }, 'post')
  } catch {
    throw new Error(`Could not verify TRON_FULL_HOST with eth_chainId. Use a TRON node that reports chain ID ${expected}.`)
  }
  const actual = response?.result
  if (typeof actual !== 'string' || !/^0x[0-9a-f]+$/i.test(actual)) {
    throw new Error(`TRON_FULL_HOST did not report a valid chain ID. Expected ${expected}.`)
  }
  if (BigInt(actual) !== BigInt(config.chainId)) {
    throw new Error(`TRON_FULL_HOST reports chain ID ${actual}. Expected ${expected}.`)
  }
}
