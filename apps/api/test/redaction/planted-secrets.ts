// Synthetic secrets. Token-like values are built from pieces so that secret scanners ignore this file.
const PASSWORD = 'hunter' + '2-Synthetic'
const RANDOM = 'a1B2c3D4e5F6' + 'g7H8i9J0k1L2' + 'm3N4o5P6q7R8'
const HEX = 'a1b2c3d4e5f60718' + '293a4b5c6d7e8f90'
const JWT = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiIxMjM0NTYifQ', 'c2lnbmF0dXJl' + '-_x'].join('.')
const KEY_BODY = 'MIIEvQIBADANBgkq' + 'hkiG9w0BAQEFAASC'
const BEGIN = '-----BEGIN ' + 'PRIVATE KEY-----'
const END = '-----END ' + 'PRIVATE KEY-----'

const token = (name: string, secret: string) => ({ name, text: `using ${secret} now`, secret })

/** Kept in text that people write: a query whose name says nothing about a secret, and a fragment. */
const KEPT_IN_WRITTEN = ['a URL query', 'a URL fragment']

export const PLANTED: { name: string; text: string; secret: string }[] = [
  { name: 'a private key', text: `${BEGIN}\n${KEY_BODY}\n${END}\nafter`, secret: KEY_BODY },
  { name: 'a private key that was cut off', text: `${BEGIN}\n${KEY_BODY}\nMIIE`, secret: KEY_BODY },
  { name: 'a Postgres connection string', text: `postgresql://app:${PASSWORD}@db/x`, secret: PASSWORD },
  { name: 'a Redis connection string', text: `redis://:${PASSWORD}@cache:6379`, secret: PASSWORD },
  { name: 'a Basic header', text: 'Authorization: Basic ' + 'YXBwOmh1bnRlcg==', secret: 'YXBwOmh1bnRlcg' },
  { name: 'a Bearer header', text: `Authorization: Bearer ${RANDOM}`, secret: RANDOM },
  { name: 'a Bearer token on its own', text: `sent Bearer ${RANDOM}`, secret: RANDOM },
  { name: 'a password', text: `password=${PASSWORD}`, secret: PASSWORD },
  { name: 'a JSON API key', text: `{"api_key":"${PASSWORD}","status":503}`, secret: PASSWORD },
  { name: 'a quoted client secret', text: `client_secret: '${PASSWORD}'`, secret: PASSWORD },
  { name: 'an environment variable', text: `DB_PASSWORD=${PASSWORD}`, secret: PASSWORD },
  { name: 'a JWT', text: `jwt ${JWT} rejected`, secret: JWT },
  token('an AWS key', 'AKIA' + 'ABCDEFGH12345678'),
  token('a GitHub token', 'ghp_' + RANDOM),
  token('a Stripe key', 'sk_live_' + RANDOM),
  token('a Slack token', 'xoxb-' + '123456789012-' + RANDOM),
  token('a Google key', 'AIza' + RANDOM.slice(0, 35)),
  token('a SendGrid key', 'SG' + `.${RANDOM.slice(0, 22)}.${(RANDOM + RANDOM).slice(0, 43)}`),
  token('a Shopify access token', 'shpat' + `_${HEX}`),
  token('a Shopify shared secret', 'shpss' + `_${HEX}`),
  token('a Shopify custom app token', 'shpca' + `_${HEX}`),
  token('a Shopify private app token', 'shppa' + `_${HEX}`),
  token('a Hugging Face token', 'hf' + `_${RANDOM.slice(0, 30)}`),
  token('a DigitalOcean personal token', 'dop' + `_v1_${HEX}${HEX}`),
  token('a DigitalOcean OAuth token', 'doo' + `_v1_${HEX}${HEX}`),
  token('a DigitalOcean refresh token', 'dor' + `_v1_${HEX}${HEX}`),
  token('an OpsPilot key', 'opk_' + '0123456789abcdef_' + RANDOM + 'S9-_t0U'),
  { name: 'an email address', text: 'user jane.doe+test@example.com not found', secret: 'jane.doe+test@example.com' },
  { name: 'a card number with spaces', text: 'card 4111 1111 1111 1111 declined', secret: '4111 1111 1111 1111' },
  { name: 'a card number with dashes', text: 'card 4111-1111-1111-1111 declined', secret: '4111-1111-1111-1111' },
  { name: 'a card number without separators', text: 'card 4111111111111111 declined', secret: '4111111111111111' },
  { name: 'a select', text: "SELECT *\nFROM users\nWHERE nickname = 'planted-name'", secret: 'planted-name' },
  { name: 'an insert', text: "insert into users\n(nickname) values ('planted-name')", secret: 'planted-name' },
  { name: 'an update', text: "update users\nset nickname = 'planted-name'\nwhere id = 1", secret: 'planted-name' },
  { name: 'a delete', text: "delete from users\nwhere nickname = 'planted-name'", secret: 'planted-name' },
  { name: 'URL credentials', text: `https://u:${PASSWORD}@host/a?reset=1#top`, secret: PASSWORD },
  { name: 'a URL query', text: 'https://host/a?reset=planted-code#top', secret: 'planted-code' },
  { name: 'a URL fragment', text: 'https://host/a?reset=1#planted-code', secret: 'planted-code' },
  { name: 'a request query', text: 'GET /reset?code=planted-code HTTP/1.1', secret: 'planted-code' },
  { name: 'a name split by a control character', text: `pass\u0000word=${PASSWORD}`, secret: PASSWORD },
  { name: 'a name split by half of a surrogate pair', text: `pass\ud800word=${PASSWORD}`, secret: PASSWORD },
]

/** What `scrubWritten` must remove. */
export const PLANTED_IN_WRITTEN = PLANTED.filter(({ name }) => !KEPT_IN_WRITTEN.includes(name))
