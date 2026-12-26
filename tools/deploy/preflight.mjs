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
  if (!uuid.test(id) || production.r2_buckets?.IMAGES?.name !== 'ohatui-images') {
    throw Error('Expected production DB and IMAGES bindings')
  }
  if (production.env_vars?.COLLECT_SECRET?.type !== 'secret_text') {
    throw Error('Register COLLECT_SECRET as a production secret before deploying')
  }
  if (Object.keys(production.d1_databases).length !== 1 || Object.keys(production.r2_buckets).length !== 1 ||
      Object.values(production.env_vars).some(v => v?.type !== 'secret_text') ||
      ['kv_namespaces', 'durable_object_namespaces', 'services', 'queue_producers', 'hyperdrive_bindings']
        .some(key => Object.keys(production[key] ?? {}).length)) {
    throw Error('Additional production bindings require a template review')
  }
  // A reviewed pin lets a Pages-only token skip the D1 metadata lookup.
  if (pinned) {
    if (pinned !== id) throw Error('Production DB does not match the reviewed ID')
  } else {
    const database = await read('/d1/database/' + id)
    if (database.uuid !== id || database.name !== 'ohatui-tweets') throw Error('Unexpected D1 database')
  }
  const reviewPreview = Object.values(preview?.d1_databases ?? {}).some(db => db?.id === id) ||
    Object.values(preview?.r2_buckets ?? {}).some(bucket => bucket?.name === 'ohatui-images') ||
    Boolean(preview?.env_vars?.COLLECT_SECRET)

  const template = await readFile(new URL('wrangler.toml.template', import.meta.url), 'utf8')
  return { config: template.replace('__DATABASE_ID__', id), reviewPreview }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { config, reviewPreview } = await preflight(process.env)
  if (reviewPreview) console.warn('::warning::Review existing preview connections and secret names separately.')
  await writeFile('pages-stage/wrangler.toml', config, { flag: 'wx' })
}
