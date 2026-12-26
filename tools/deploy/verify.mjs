import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

export async function verify(env, request = fetch, wait = delay) {
  const { DEPLOYMENT_URL: url, PAGES_ENVIRONMENT: environment, GITHUB_SHA: revision } = env
  if (environment !== 'production' || !/^https:\/\/[a-f0-9]{8}\.ochoco-portfolio\.pages\.dev\/?$/.test(url) ||
      !/^[a-f0-9]{40}$/.test(revision)) throw Error('Expected this production deployment URL and revision')

  const release = env.GITHUB_RUN_ID + '-' + env.GITHUB_RUN_ATTEMPT
  const checks = [
    ['/print-photo/version.json', async response => {
      const version = await response.json()
      return version.revision === revision && version.release === release
    }],
    ['/api/tweets', async response => {
      const rows = await response.json()
      return Array.isArray(rows) && rows.length > 0 && typeof rows[0]?.tweet_id === 'string'
    }],
    ['/mini-ar/', async response => (await response.text()).includes('./dist/app.js')],
    ['/mini-ar/dist/app.js', async response => /javascript/.test(response.headers.get('content-type'))],
    ['/mini-ar/models/sailor.glb', async response => Buffer.from(await response.arrayBuffer()).toString('ascii', 0, 4) === 'glTF'],
  ]
  for (const [path, matches] of checks) {
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await request(new URL(path, url), {
          redirect: 'error', signal: AbortSignal.timeout(15000), cache: 'no-store',
        })
        if (response.status === 200 && await matches(response)) break
      } catch {
        // No response bodies, tweet contents or request details in public CI logs.
      }
      if (attempt === 4) throw Error('Deployment check failed for ' + path)
      await wait(5000)
    }
  }
  console.log('Verified production release ' + revision)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await verify(process.env)
