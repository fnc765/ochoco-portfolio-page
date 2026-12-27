import assert from 'node:assert/strict'
import test from 'node:test'
import { preflight } from './preflight.mjs'
import { verify } from './verify.mjs'

const database = { name: 'ohatui-tweets', uuid: '12345678-1234-1234-1234-123456789abc' }
const env = { CF_ACCOUNT_ID: 'a'.repeat(32), CF_API_TOKEN: 'fixture-only' }
const production = {
  compatibility_date: '2024-09-23T00:00:00Z', compatibility_flags: [], placement: { mode: 'off' },
  d1_databases: { DB: { id: database.uuid } },
  r2_buckets: { IMAGES: { name: 'ohatui-images' } },
  env_vars: {
    COLLECT_SECRET: { type: 'secret_text' }, OHATSUI_CHECK_SECRET: { type: 'secret_text' },
    OHATSUI_REFRESH_SECRET: { type: 'secret_text' }, OHATSUI_PRUNE_SECRET: { type: 'secret_text' },
  },
}
const project = {
  name: 'ochoco-portfolio', production_branch: 'main',
  deployment_configs: { production, preview: { ...production, env_vars: {} } },
}
const success = result => Response.json({ success: true, result })

test('preserves existing production bindings, flags shared previews, never copies secrets', async () => {
  const paths = []
  const { config, reviewPreview } = await preflight(env, (url, options) => {
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.Authorization, 'Bearer ' + env.CF_API_TOKEN)
    paths.push(url)
    return success(paths.length === 1 ? project : database)
  })
  const root = 'https://api.cloudflare.com/client/v4/accounts/' + env.CF_ACCOUNT_ID
  assert.deepEqual(paths, [root + '/pages/projects/ochoco-portfolio', root + '/d1/database/' + database.uuid])
  assert.equal(reviewPreview, true)
  assert.ok(config.includes('database_id = "' + database.uuid + '"'))
  assert.match(config, /bucket_name = "ohatui-images"/)
  assert.deepEqual(config.match(/^\[.*$/gm), ['[[env.production.d1_databases]]', '[[env.production.r2_buckets]]'])
  assert.doesNotMatch(config, /preview|_SECRET|fixture-only|__DATABASE_ID__/)
})

test('every API credential must be a production-only secret', async () => {
  for (const key of Object.keys(production.env_vars)) {
    for (const type of ['missing', 'plain_text', 'preview']) {
      const fixture = structuredClone(project)
      const { production, preview } = fixture.deployment_configs
      if (type === 'missing') delete production.env_vars[key]
      if (type === 'plain_text') production.env_vars[key].type = type
      if (type === 'preview') preview.env_vars[key] = production.env_vars[key]
      await assert.rejects(preflight(env, () => success(fixture)), new RegExp(key))
    }
  }
})

test('a reviewed D1 pin needs no D1 API permissions', async () => {
  const clean = { ...project, deployment_configs: { production } }
  const { reviewPreview } = await preflight({ ...env, CF_D1_DATABASE_ID: database.uuid }, () => success(clean))
  assert.equal(reviewPreview, false)
  await assert.rejects(preflight({ ...env, CF_D1_DATABASE_ID: 'unexpected' }, () => success(clean)), /reviewed ID/)
})

test('missing, mismatched or extra bindings stop deployment', async () => {
  for (const bad of [
    { d1_databases: {} }, { r2_buckets: { IMAGES: { name: 'other' } } },
    { d1_databases: { DB: { id: 'unvalidated' } } }, { env_vars: {} },
    { env_vars: { COLLECT_SECRET: { type: 'plain_text' } } }, { kv_namespaces: { OTHER: {} } },
    { compatibility_flags: ['url_standard'] }, { new_resource: { BINDING: {} } },
    { d1_databases: { ...production.d1_databases, OTHER: {} } },
  ]) {
    const result = { ...project, deployment_configs: { production: { ...production, ...bad } } }
    await assert.rejects(preflight(env, () => success(result)), /production/)
  }
  await assert.rejects(preflight(env, () => success({ ...project, production_branch: 'other' })), /branch/)
  await assert.rejects(preflight(env, url => success(url.includes('/d1/') ? { ...database, name: 'other' } : project)), /D1/)
  await assert.rejects(preflight(env, () => new Response('private response')), /^Error: Cloudflare metadata unavailable\.[^.]*\.$/)
  await assert.rejects(preflight({ ...env, CF_ACCOUNT_ID: '' }, () => assert.fail()), /credentials/)
})

const release = {
  GITHUB_SHA: 'b'.repeat(40), GITHUB_RUN_ID: '13', GITHUB_RUN_ATTEMPT: '2',
  PAGES_ENVIRONMENT: 'production', DEPLOYMENT_URL: 'https://abcd1234.ochoco-portfolio.pages.dev',
}
function fixture(url, options) {
  assert.equal(url.origin, release.DEPLOYMENT_URL)
  assert.equal(options.headers, undefined)
  assert.equal(options.redirect, 'error')
  switch (url.pathname) {
    case '/print-photo/version.json': return Response.json({ revision: release.GITHUB_SHA, release: '13-2' })
    case '/api/avatars':
    case '/api/check-today': return new Response('', { status: 401 })
    case '/api/tweets': return Response.json([{ tweet_id: '1' }])
    case '/mini-ar/': return new Response('<script defer src="./dist/app.js"></script>')
    case '/mini-ar/dist/app.js': return new Response('', { headers: { 'Content-Type': 'text/javascript' } })
    case '/mini-ar/models/sailor.glb': return new Response('glTF')
    default: assert.fail('unrecognized path')
  }
}

test('checks only the reported release without credentials and retries propagation', async () => {
  let calls = 0
  await verify(release, (...args) => ++calls === 1 ? new Response('', { status: 503 }) : fixture(...args), () => {})
  assert.equal(calls, 8)
})

test('never falls back to latest, an alias or a different origin', async () => {
  for (const bad of ['', 'https://ochoco-portfolio.pages.dev', release.DEPLOYMENT_URL + '.example.invalid',
    release.DEPLOYMENT_URL + '/another-path', release.DEPLOYMENT_URL + '?query']) {
    await assert.rejects(verify({ ...release, DEPLOYMENT_URL: bad }, () => assert.fail()), /production/)
  }
  await assert.rejects(verify({ ...release, PAGES_ENVIRONMENT: 'preview' }, () => assert.fail()), /production/)
})

test('rejects stale revisions, empty DBs and a 200 HTML fallback in place of AR assets', async () => {
  for (const [path, reply] of [
    ['/print-photo/version.json', () => Response.json({ revision: release.GITHUB_SHA, release: '13-1' })],
    ['/print-photo/version.json', () => Response.json({ revision: 'other', release: '13-2' })],
    ['/api/check-today', () => new Response('', { status: 503 })],
    ['/api/check-today', () => Response.json({})],
    ['/api/avatars', () => Response.json({})],
    ['/api/tweets', () => Response.json([])],
    ['/mini-ar/models/sailor.glb', () => new Response('<html>fallback</html>')],
  ]) {
    const request = (url, opts) => url.pathname === path ? reply() : fixture(url, opts)
    await assert.rejects(verify(release, request, () => {}), { message: 'Deployment check failed for ' + path })
  }
})
