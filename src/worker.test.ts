import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { buildStatus, pagesStatus, parseEnvToken, parseWorkflow, projectHints, readEnvToken, parseWrangler, setHttp, stripJsonc } from './cloudflare'
import { healthOf, parseProjectSetting, repoFromRemote } from './model'

const ACC = 'acc1'
const ok = (result: unknown) => ({ status: 200, json: { success: true, errors: [], result } })

const deployment = (id: string, stage: string, status: string, env: 'production' | 'preview', branch: string) => ({
  id,
  short_id: id.slice(0, 8),
  url: `https://${id}.site.pages.dev`,
  environment: env,
  created_on: '2026-12-18T10:00:00Z',
  latest_stage: { name: stage, status, started_on: '2026-12-18T10:00:00Z', ended_on: status === 'active' ? null : '2026-12-18T10:02:00Z' },
  deployment_trigger: { type: 'github:push', metadata: { branch, commit_hash: 'abcdef1234', commit_message: 'Fix it\n\nbody' } }
})

test('saves a token only after Cloudflare accepts it, finds the Pages project, lists and rolls back', async () => {
  const seen: string[] = []
  setHttp(async (method, url, token) => {
    const path = url.replace('https://api.cloudflare.com/client/v4/', '')
    seen.push(`${method} ${path}`)
    if (token !== 'good') return { status: 401, json: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] } }
    if (path.startsWith('accounts?')) return ok([{ id: ACC, name: 'Acme' }])
    if (path === `accounts/${ACC}/pages/projects/site`)
      return ok({ name: 'site', subdomain: 'site.pages.dev', domains: ['site.pages.dev', 'acme.dev'], production_branch: 'main', canonical_deployment: { id: 'd2' } })
    if (path.startsWith(`accounts/${ACC}/pages/projects/site/deployments?`))
      return ok([deployment('d1', 'build', 'active', 'preview', 'feat'), deployment('d2', 'deploy', 'success', 'production', 'main')])
    if (path === `accounts/${ACC}/pages/projects/site/deployments/d2/rollback`) return ok({})
    return { status: 404, json: { success: false, errors: [{ code: 7003, message: 'Not found' }] } }
  })
  const host = mockHost({ settings: { project: 'pages/site' } })
  const worker = await mountWorker(main, { host, events: ['workspace.changed'] })

  const bad = await worker.request('cf.addToken', { token: 'bad' })
  assert.equal(bad.ok, false)
  assert.equal(host.data().secrets.apiTokens, undefined)

  const good = await worker.request('cf.addToken', { token: 'good' })
  assert.ok(good.ok && good.data.label === 'Acme')
  assert.deepEqual(JSON.parse(host.data().secrets.apiTokens as string).map((t: { token: string }) => t.token), ['good'])

  const ctx = await worker.request('cf.context')
  assert.equal(ctx.target?.kind, 'pages')
  assert.equal(ctx.target?.url, 'https://acme.dev')
  assert.equal(ctx.source, 'setting')
  assert.equal(ctx.tokenSource, 'saved')
  assert.equal(ctx.target?.tokenRef, `saved:${good.ok ? good.data.id : ''}`)
  assert.equal(JSON.stringify(ctx).includes('"good"'), false)

  const list = await worker.request('cf.deployments', { target: ctx.target! })
  assert.ok(list.ok)
  if (list.ok) {
    assert.equal(list.data.length, 2)
    assert.equal(list.data[0].status, 'building')
    assert.equal(list.data[1].live, true)
    assert.equal(list.data[1].message, 'Fix it')
    assert.equal(list.data[1].dashboardUrl, `https://dash.cloudflare.com/${ACC}/pages/view/site/d2`)
  }
  const rb = await worker.request('cf.action', { target: ctx.target!, kind: 'pages', id: 'd2', action: 'rollback' })
  assert.deepEqual(rb, { ok: true, data: null })
  assert.ok(seen.includes(`POST accounts/${ACC}/pages/projects/site/deployments/d2/rollback`))
  await worker.deactivate()
})

test('tries each saved token and uses the one whose account has the project', async () => {
  const used: string[] = []
  setHttp(async (method, url, token) => {
    const path = url.replace('https://api.cloudflare.com/client/v4/', '')
    used.push(`${token} ${method} ${path}`)
    const acc = token === 'tokA' ? 'accA' : 'accB'
    if (path.startsWith('accounts?')) return ok([{ id: acc, name: token === 'tokA' ? 'Client A' : 'Client B' }])
    if (path === 'accounts/accB/pages/projects/shop') return ok({ name: 'shop', subdomain: 'shop.pages.dev', canonical_deployment: null })
    if (path.startsWith('accounts/accB/pages/projects/shop/deployments')) return ok([])
    if (path.endsWith('/workers/scripts')) return ok([])
    return { status: 404, json: { success: false, errors: [{ code: 8000007, message: 'Project not found' }] } }
  })
  const host = mockHost({
    settings: { project: 'shop' },
    secrets: { apiTokens: JSON.stringify([{ id: 'a', label: 'Client A', token: 'tokA' }, { id: 'b', label: 'Client B', token: 'tokB' }]) }
  })
  const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
  const ctx = await worker.request('cf.context')
  assert.equal(ctx.target?.accountId, 'accB')
  assert.equal(ctx.target?.tokenRef, 'saved:b')
  assert.equal(ctx.tokenLabel, 'Client B')
  assert.deepEqual(ctx.tokens, [{ id: 'a', label: 'Client A' }, { id: 'b', label: 'Client B' }])
  used.length = 0
  const list = await worker.request('cf.deployments', { target: ctx.target! })
  assert.ok(list.ok)
  assert.ok(used.length > 0 && used.every((u) => u.startsWith('tokB ')))
  await worker.deactivate()
})

test('maps Pages stages and Workers Builds outcomes to one status', () => {
  assert.equal(pagesStatus({ latest_stage: { name: 'queued', status: 'active' } }).status, 'queued')
  assert.equal(pagesStatus({ latest_stage: { name: 'build', status: 'active' } }).status, 'building')
  assert.equal(pagesStatus({ latest_stage: { name: 'deploy', status: 'active' } }).status, 'deploying')
  assert.equal(pagesStatus({ latest_stage: { name: 'deploy', status: 'success' } }).status, 'success')
  assert.equal(pagesStatus({ latest_stage: { name: 'build', status: 'failure' } }).status, 'failure')
  assert.equal(pagesStatus({ latest_stage: { name: 'build', status: 'canceled' } }).status, 'canceled')
  assert.equal(buildStatus({ status: 'running', build_outcome: null }), 'building')
  assert.equal(buildStatus({ status: 'stopped', build_outcome: 'fail' }), 'failure')
  assert.equal(buildStatus({ status: 'stopped', build_outcome: 'success' }), 'success')
})

test('reads wrangler configs and remotes', () => {
  assert.deepEqual(parseWrangler('wrangler.toml', 'name = "api"\nmain = "src/index.ts"\n[vars]\nname = "nope"\n'), { name: 'api', kind: 'worker', accountId: null })
  assert.deepEqual(
    parseWrangler('wrangler.jsonc', '{\n // site\n "name": "site", /* x */ "pages_build_output_dir": "./dist",\n "account_id": "a1", "routes": ["https://x.dev/*"],\n}'),
    { name: 'site', kind: 'pages', accountId: 'a1' }
  )
  assert.equal(stripJsonc('{"u": "https://a//b"} // c'), '{"u": "https://a//b"} ')
  assert.equal(repoFromRemote('git@github.com:acme/site.git'), 'acme/site')
  assert.equal(repoFromRemote('https://gitlab.com/acme/site'), 'acme/site')
  assert.equal(repoFromRemote('https://bitbucket.org/acme/site'), null)
  assert.deepEqual(parseProjectSetting('worker/my-api'), { kind: 'worker', name: 'my-api' })
  assert.deepEqual(parseProjectSetting('site'), { kind: null, name: 'site' })
  assert.equal(parseProjectSetting('a/b/c'), null)
  assert.deepEqual(parseEnvToken('FOO=1\nexport CLOUDFLARE_API_TOKEN="abc123" # dev\nCLOUDFLARE_ACCOUNT_ID=acc9 # x\n'), { token: 'abc123', accountId: 'acc9' })
  assert.deepEqual(parseEnvToken('# CLOUDFLARE_API_TOKEN=nope\nCLOUDFLARE_API_TOKEN=\n'), { token: null, accountId: null })
})

test('finds a project token in a github-secrets env file, after the usual env files', async () => {
  const { mkdtempSync, writeFileSync } = (await import('node:fs')) as unknown as {
    mkdtempSync(prefix: string): string
    writeFileSync(path: string, text: string): void
  }
  const dir = mkdtempSync('/tmp/cf-env-')
  assert.equal(readEnvToken(dir), null)
  writeFileSync(`${dir}/github-secrets.env`, 'CLOUDFLARE_API_TOKEN=fromSecrets\nCLOUDFLARE_ACCOUNT_ID=acc7\n')
  assert.deepEqual(readEnvToken(dir), { token: 'fromSecrets', accountId: 'acc7', file: 'github-secrets.env' })
  writeFileSync(`${dir}/.env`, 'OTHER=1\n')
  assert.equal(readEnvToken(dir)?.file, 'github-secrets.env')
  writeFileSync(`${dir}/.env.local`, 'CLOUDFLARE_API_TOKEN=local\n')
  assert.equal(readEnvToken(dir)?.file, '.env.local')
})

test('reads project names from deploy workflows', () => {
  const vars = { CLOUDFLARE_PROJECT_NAME: 'from-secrets' }
  const names = (yml: string, v: Record<string, string> = vars) => parseWorkflow('ci.yml', yml, v).map((h) => `${h.kind}:${h.name}`)
  assert.deepEqual(names('run: npx wrangler pages deploy dist --project-name "${{ secrets.CLOUDFLARE_PROJECT_NAME }}" --branch production'), ['pages:from-secrets'])
  assert.deepEqual(names('run: npx wrangler pages deploy dist --project-name ${{ secrets.CLOUDFLARE_PROJECT_NAME }}', {}), [])
  assert.deepEqual(names('run: wrangler pages deploy dist --project-name=lstunnel-x-platform --branch="${GITHUB_REF_NAME}"'), ['pages:lstunnel-x-platform'])
  assert.deepEqual(
    names('matrix:\n  include:\n    - { app: landing_web, project: edunex-landing }\n    - { app: admin_web, project: edunex-console }\nsteps:\n  - with:\n      command: pages deploy apps/${{ matrix.app }}/dist --project-name=${{ matrix.project }}'),
    ['pages:edunex-landing', 'pages:edunex-console']
  )
  assert.deepEqual(
    names("env:\n  PROJECT: ${{ secrets.CLOUDFLARE_PAGES_PROJECT || 'aegis' }}\nrun: npx wrangler pages deploy --branch main", {}),
    ['pages:aegis']
  )
  assert.deepEqual(
    names('vercel:\n  run: |\n    PROJECT_NAME="${VERCEL_NAME:-erp}"\npages:\n  run: |\n    PROJECT_NAME="${CLOUDFLARE_PAGES_PROJECT_NAME:-ops-console}"\n    wrangler pages deploy apps/ops/dist \\\n      --project-name "${PROJECT_NAME}" \\\n      --branch main', {}),
    ['pages:ops-console']
  )
  assert.deepEqual(names('run: npx wrangler deploy --name "$WORKER_NAME"\nenv:\n  WORKER_NAME: api-worker', {}), ['worker:api-worker'])
})

test('finds projects in workflows and in wrangler configs one folder down', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = (await import('node:fs')) as unknown as {
    mkdtempSync(prefix: string): string
    mkdirSync(path: string, o?: { recursive?: boolean }): void
    writeFileSync(path: string, text: string): void
  }
  const dir = mkdtempSync('/tmp/cf-hints-')
  mkdirSync(`${dir}/.github/workflows`, { recursive: true })
  mkdirSync(`${dir}/worker`)
  writeFileSync(`${dir}/github-secrets.env`, 'CLOUDFLARE_PROJECT_NAME=shop\nCLOUDFLARE_ACCOUNT_ID=acc1\n')
  writeFileSync(`${dir}/.github/workflows/deploy_cloudflare_pages.yml`, 'run: npx wrangler pages deploy dist --project-name "${{ secrets.CLOUDFLARE_PROJECT_NAME }}"\n')
  writeFileSync(`${dir}/worker/wrangler.toml`, 'name = "shop-api"\nmain = "src/index.ts"\n')
  const { hints, accountId } = projectHints(dir)
  assert.deepEqual(hints.map((h) => `${h.kind}:${h.name}`), ['pages:shop', 'worker:shop-api'])
  assert.equal(accountId, 'acc1')
})

test('computes health per environment', async () => {
  const { fixturePagesDeployments } = await import('./fixtures')
  const h = healthOf(fixturePagesDeployments)
  assert.deepEqual(h.map((g) => g.key), ['production', 'preview'])
  assert.equal(h[0].successRate, 100)
  assert.equal(h[1].successRate, 50)
})
