function readSecret(name: string) {
  const value = process.env[name]?.trim()
  if (!value || Buffer.byteLength(value, 'utf8') < 32) {
    throw new Error(`${name} must contain at least 32 UTF-8 bytes.`)
  }
  return value
}

export function loadChallengeKeys() {
  const current = readSecret('MPP_SECRET_KEY')
  if (!process.env.MPP_PREVIOUS_SECRET_KEY?.trim()) return current
  const previous = readSecret('MPP_PREVIOUS_SECRET_KEY')
  if (previous === current) throw new Error('MPP_PREVIOUS_SECRET_KEY must differ from MPP_SECRET_KEY.')
  return [current, previous] as const
}

export function validateOperatorSecret(secret: string, keys: readonly (string | undefined)[]) {
  if (!secret || secret.length < 32 || !/^[a-zA-Z0-9._~+/-]+=*$/.test(secret)) {
    throw new Error('MPP_OPERATOR_SECRET must be a bearer token of at least 32 characters.')
  }
  if (keys.includes(secret)) throw new Error('MPP_OPERATOR_SECRET must differ from both challenge keys.')
}

export function loadOperatorSecret() {
  const secret = readSecret('MPP_OPERATOR_SECRET')
  validateOperatorSecret(secret, [process.env.MPP_SECRET_KEY?.trim(), process.env.MPP_PREVIOUS_SECRET_KEY?.trim()])
  return secret
}
