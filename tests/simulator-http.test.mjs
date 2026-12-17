import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { simulatorFetch } from '../scripts/simulator-http.mjs'

it('times out simulator requests that never send headers or never finish their body', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/partial') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.write('incomplete')
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const origin = `http://127.0.0.1:${server.address().port}`
    const [noHeaders, partialBody] = await Promise.allSettled([
      simulatorFetch(origin, '/silent', {}, 500),
      simulatorFetch(origin, '/partial', {}, 500).then(response => response.text()),
    ])
    expect(noHeaders).toMatchObject({ status: 'rejected', reason: { name: 'TimeoutError' } })
    expect(partialBody).toMatchObject({ status: 'rejected', reason: { name: expect.stringMatching(/^(Abort|Timeout)Error$/) } })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
