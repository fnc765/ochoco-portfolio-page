import test from 'node:test'
import assert from 'node:assert/strict'
import { timingSafeEqual } from 'node:crypto'
import { onRequestPost as collect } from '../../ohatsui/functions/api/collect.js'
import { onRequestGet as fetchTweet } from '../../ohatsui/functions/api/fetch-tweet.js'
import * as avatars from '../../ohatsui/functions/api/avatars.js'
import * as avatar from '../../ohatsui/functions/api/avatars/[id].js'
import { onRequestGet as list } from '../../ohatsui/functions/api/candidates.js'
import * as candidate from '../../ohatsui/functions/api/candidates/[id].js'
import { onRequestGet as check } from '../../ohatsui/functions/api/check-today.js'
import { onRequestGet as refresh } from '../../ohatsui/functions/api/refresh-today.js'

crypto.subtle.timingSafeEqual ??= timingSafeEqual

const keys = {
  COLLECT_SECRET: 'fixture-admin',
  OHATSUI_CHECK_SECRET: 'fixture-check',
  OHATSUI_REFRESH_SECRET: 'fixture-refresh',
  OHATSUI_PRUNE_SECRET: 'fixture-prune',
}
const id = '0123456789abcdef'
const manifest = { count: 1, updated_at: 'private', items: [{ id, filename: 'private.jpg' }] }
function call(handler, role, env = keys, query = '') {
  const headers = role ? { Authorization: 'Bearer fixture-' + role } : {}
  const request = new Request('https://example.invalid/api/fixture' + query, { headers })
  return handler({ request, env, params: { id } })
}

const routes = [
  ['collect', collect, ['admin']],
  ['fetch-tweet', fetchTweet, ['admin']],
  ['list avatars', avatars.onRequestGet, ['admin']],
  ['add avatar', avatars.onRequestPost, ['admin']],
  ['read avatar', avatar.onRequestGet, ['admin']],
  ['delete avatar', avatar.onRequestDelete, ['admin']],
  ['list candidates', list, ['admin', 'prune']],
  ['read candidate', candidate.onRequestGet, ['admin', 'prune']],
  ['delete candidate', candidate.onRequestDelete, ['admin', 'prune']],
  ['daily check', check, ['check']],
  ['refresh counts', refresh, ['refresh']],
]
for (const [name, handler, allowed] of routes) {
  test(name + ' rejects unrelated credentials before accessing data', async () => {
    const env = {
      ...keys,
      get DB() { assert.fail('unexpected DB access') },
      get IMAGES() { assert.fail('unexpected R2 access') },
    }
    for (const role of ['', 'unknown', 'admin', 'check', 'refresh', 'prune']) {
      if (allowed.includes(role)) continue
      const response = await call(handler, role, env)
      assert.equal(response.status, 401, role)
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
    assert.equal((await call(handler, allowed[0], {})).status, 503)
    const reused = { ...keys, OHATSUI_PRUNE_SECRET: keys.COLLECT_SECRET }
    assert.equal((await call(handler, 'admin', reused)).status, 503)
  })
}

test('missing job secrets never enable admin fallback for scheduled endpoints', async () => {
  const adminOnly = { COLLECT_SECRET: keys.COLLECT_SECRET, IMAGES: { get: async () => null } }
  for (const handler of [check, refresh]) assert.equal((await call(handler, 'admin', adminOnly)).status, 503)
  assert.equal((await call(list, 'prune', adminOnly)).status, 401)
  assert.equal((await call(list, 'admin', adminOnly)).status, 200)
  assert.equal((await call(avatars.onRequestGet, 'admin', adminOnly)).status, 200)
})

test('cleanup can list IDs, read thumbnails and remove candidates, without full images or metadata', async () => {
  const reads = [], deletes = [], writes = new Map()
  const IMAGES = {
    async get(key) {
      reads.push(key)
      if (key === 'candidates/manifest.json') return Response.json(manifest)
      if (key === 'candidates/dismissed.json') return null
      return new Response(key)
    },
    async delete(key) { deletes.push(key) },
    async put(key, data) { writes.set(key, JSON.parse(data)) },
  }
  const env = { ...keys, IMAGES }
  assert.deepEqual(await (await call(list, 'admin', env)).json(), manifest)
  assert.deepEqual(await (await call(list, 'prune', env)).json(), { items: [{ id }] })
  assert.equal(await (await call(candidate.onRequestGet, 'prune', env)).text(), 'candidates/thumb/' + id + '.jpg')
  assert.equal((await call(candidate.onRequestGet, 'prune', env, '?variant=full')).status, 403)
  assert.equal(reads.some(path => path.includes('/full/')), false)
  assert.equal((await call(candidate.onRequestGet, 'admin', env, '?variant=full')).status, 200)
  assert.equal((await call(candidate.onRequestDelete, 'prune', env)).status, 200)
  assert.deepEqual(deletes, ['candidates/thumb/' + id + '.jpg', 'candidates/full/' + id + '.jpg'])
  assert.deepEqual(writes.get('candidates/manifest.json').items, [])
  assert.deepEqual(writes.get('candidates/dismissed.json').ids, [id])
})

test('dry runs authenticate and query the DB without third-party calls or writes', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('offline fixture') })
  const DB = {
    prepare(sql) {
      assert.match(sql, /^SELECT /)
      return { bind: () => ({ all: async () => ({ results: [{ id: 1, type: 'ohachoco' }] }) }) }
    },
  }
  const env = { ...keys, DB }
  assert.equal((await (await call(check, 'check', env)).json()).found, true)
  const dry = await call(refresh, 'refresh', env, '?dry_run=true')
  assert.deepEqual(await dry.json(), { updated: [], dry_run: true })
  assert.equal(fetch.mock.callCount(), 0)
})

test('the refresh job can still update only the counters of today’s posts', async t => {
  const writes = []
  const DB = {
    prepare(sql) {
      if (sql.startsWith('SELECT')) {
        return { bind: () => ({ all: async () => ({ results: [{ id: 7, tweet_id: '1234' }] }) }) }
      }
      assert.match(sql, /^UPDATE tweets SET like_count = \?1, retweet_count = \?2 WHERE id = \?3$/)
      return { bind: (...args) => ({ run: async () => writes.push(args) }) }
    },
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ tweet: { likes: 2, retweets: 1 } }))
  const response = await call(refresh, 'refresh', { ...keys, DB })
  assert.equal(response.status, 200)
  assert.deepEqual(writes, [[2, 1, 7]])
})

test('partial refresh preserves old counts, reports upstream failures and accepts real zeroes', async t => {
  const rows = Array.from({length: 6}, (_, id) => ({id, tweet_id: String(id), text: 'private'}))
  const writes = []
  const DB = {
    prepare(sql) {
      if (sql.startsWith('SELECT ')) return { bind: () => ({ all: async () => ({ results: rows }) }) }
      assert.match(sql, /^UPDATE tweets /)
      return { bind: (...args) => ({ run: async () => writes.push(args) }) }
    },
  }
  const responses = [
    Response.json({ tweet: { likes: 0, retweets: 0 } }),
    new Response('private', { status: 503 }),
    new Response('bad json'),
    Response.json({ tweet: { likes: 7 } }),
    Response.json({ tweet: { likes: -1, retweets: 2 } }),
    Response.json({ tweet: { favorites: 8, reposts: 3 } }),
  ]
  t.mock.method(globalThis, 'fetch', async () => responses.shift())
  const response = await call(refresh, 'refresh', { ...keys, DB })
  assert.equal(response.status, 502)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { error: 'Engagement fetch failed', failed: 4 })
  assert.deepEqual(writes, [[0, 0, 0], [8, 3, 5]])
  rows.length = 0
  const empty = await call(refresh, 'refresh', { ...keys, DB })
  assert.equal(empty.status, 200)
  assert.deepEqual((await empty.json()).updated, [])
})
