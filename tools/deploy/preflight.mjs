// Only read metadata. Never create a project or provision missing resources here.
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const projectName = 'ochoco-portfolio'
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

export async function preflight({ CF_ACCOUNT_ID: account, CF_API_TOKEN: token, CF_D1_DATABASE_ID: pinned }, request = fetch) {
  if (!/^[a-f0-9]{32}$/.test(account) || !token) throw Error('Missing or invalid Cloudflare credentials')
  async function read(path) {
    try {
      const response = await request('https://api.cloudflare.com/client/v4/accounts/' + account + path, {
        method: 'GET', headers: { Authorization: 'Bearer ' + token },
        redirect: 'error', signal: AbortSignal.timeout(15000),
      })
      if (response.ok) {
        const body = await response.json()
        if (body.success === true && body.result) return body.result
      }
    } catch {
      // API errors and malformed JSON can contain account data.
    }
    throw Error('Cloudflare metadata unavailable. Verify the account and token permissions.')
  }

  const project = await read('/pages/projects/' + projectName)
  if (project.name !== projectName || project.production_branch !== 'main') {
    throw Error('Unexpected Pages project or production branch')
  }
  const { production, preview } = project.deployment_configs ?? {}
  const id = production?.d1_databases?.DB?.id
  if (typeof id !== 'string' || !uuid.test(id) || production.r2_buckets?.IMAGES?.name !== 'ohatui-images' ||
      production.r2_buckets.IMAGES.jurisdiction) {
    throw Error('Expected production DB and IMAGES bindings')
  }
  for (const key of ['COLLECT_SECRET', 'OHATSUI_CHECK_SECRET', 'OHATSUI_REFRESH_SECRET', 'OHATSUI_PRUNE_SECRET']) {
    if (production.env_vars?.[key]?.type !== 'secret_text') throw Error('Missing production secret: ' + key)
    if (Object.hasOwn(preview?.env_vars ?? {}, key)) throw Error('Remove production credentials from preview: ' + key)
  }
  // Wrangler owns the deployed configuration. Stop on any populated binding group
  // not represented in the template, including types introduced after this script.
  const known = new Set(['d1_databases', 'r2_buckets', 'env_vars'])
  const extra = Object.entries(production).some(([key, value]) =>
    !known.has(key) && value && typeof value === 'object' && Object.keys(value).length &&
    !(key === 'placement' && value.mode === 'off' && Object.keys(value).length === 1))
  if (extra || Object.keys(production.d1_databases).length !== 1 || Object.keys(production.r2_buckets).length !== 1 ||
      Object.values(production.env_vars).some(v => v?.type !== 'secret_text')) {
    throw Error('Additional production settings require a template review')
  }
  // A reviewed pin lets a Pages-only token skip the D1 metadata lookup.
  if (pinned) {
    if (pinned !== id) throw Error('Production DB does not match the reviewed ID')
  } else {
    const database = await read('/d1/database/' + id)
    if (database.uuid !== id || database.name !== 'ohatui-tweets') throw Error('Unexpected D1 database')
  }
  const reviewPreview = Object.values(preview?.d1_databases ?? {}).some(db => db?.id === id) ||
    Object.values(preview?.r2_buckets ?? {}).some(bucket => bucket?.name === 'ohatui-images')

  const template = await readFile(new URL('wrangler.toml.template', import.meta.url), 'utf8')
  if (production.always_use_latest_compatibility_date ||
      (production.compatibility_date && !template.includes('compatibility_date = "' + production.compatibility_date.slice(0, 10) + '"'))) {
    throw Error('Review the Pages compatibility date before deploying')
  }
  return { config: template.replace('__DATABASE_ID__', id), reviewPreview }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { config, reviewPreview } = await preflight(process.env)
  const file = 'pages-stage/wrangler.toml'
  if (process.argv[2] === '--check') {
    if (config !== await readFile(file, 'utf8')) throw Error('Production configuration changed during deployment')
  } else {
    if (reviewPreview) console.warn('::warning::Review existing preview connections separately.')
    await writeFile(file, config, { flag: 'wx' })
  }
}
