// Cloudflare API v4 access for the worker: Pages deployments, Worker deployments and Workers Builds.
// https://developers.cloudflare.com/api/
import { execFile } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import type { Deployment, DeploymentDetail, Stage, Status, Target, VersionInfo } from './model'

const API = 'https://api.cloudflare.com/client/v4'
const DASH = 'https://dash.cloudflare.com'

export type Http = (
  method: 'GET' | 'POST',
  url: string,
  token: string,
  body?: unknown
) => Promise<{ status: number; json: unknown }>

/** Swapped out in tests. */
export let http: Http = async (method, url, token, body) => {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000)
  })
  const text = await res.text()
  let json: unknown = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { errors: [{ message: text.slice(0, 200) }] }
  }
  return { status: res.status, json }
}

export function setHttp(next: Http): void {
  http = next
}

export class CloudflareError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number
  ) {
    super(message)
  }
}

type Envelope<T> = { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] }

async function call<T>(token: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const { status, json } = await http(method, `${API}/${path}`, token, body)
  const env = (json ?? {}) as Envelope<T>
  if (status >= 400 || env.success === false) {
    const first = env.errors?.[0]
    throw new CloudflareError(first?.message ?? `HTTP ${status}`, status >= 400 ? status : 400, first?.code)
  }
  return env.result as T
}

const enc = encodeURIComponent
const ms = (iso: string | null | undefined): number | null => (iso ? Date.parse(iso) || null : null)

// ---- token ----------------------------------------------------------------------------------------

/** Wrangler keeps its `wrangler login` OAuth token here (newest location first). */
function wranglerConfigPaths(): string[] {
  const home = homedir()
  return [
    `${home}/Library/Preferences/.wrangler/config/default.toml`,
    `${process.env.XDG_CONFIG_HOME || `${home}/.config`}/.wrangler/config/default.toml`,
    `${home}/.wrangler/config/default.toml`
  ]
}

/** A token from the environment, or wrangler's OAuth token while it has not expired. */
export function ambientToken(now = Date.now()): { token: string; source: 'env' | 'wrangler' } | null {
  const env = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN
  if (env) return { token: env.trim(), source: 'env' }
  for (const path of wranglerConfigPaths()) {
    let toml: string
    try {
      toml = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    const token = /^oauth_token\s*=\s*"([^"]+)"/m.exec(toml)?.[1]
    const expires = ms(/^expiration_time\s*=\s*"([^"]+)"/m.exec(toml)?.[1])
    if (token && (!expires || expires > now + 60_000)) return { token, source: 'wrangler' }
    return null
  }
  return null
}

export function ambientAccountId(): string | null {
  const v = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID
  return v ? v.trim() : null
}

export type Account = { id: string; name: string }

export async function listAccounts(token: string): Promise<Account[]> {
  const items = await call<{ id: string; name: string }[]>(token, 'GET', 'accounts?per_page=50')
  return (items ?? []).map((a) => ({ id: a.id, name: a.name }))
}

/** Checks a token and names what it can see. Account-scoped tokens may not list accounts. */
export async function checkToken(token: string, accountHint: string | null): Promise<string> {
  try {
    const accounts = await listAccounts(token)
    if (accounts.length) return accounts.length === 1 ? accounts[0].name : `${accounts[0].name} +${accounts.length - 1}`
  } catch (error) {
    if (error instanceof CloudflareError && error.status === 401) throw error
  }
  try {
    const v = await call<{ status?: string }>(token, 'GET', 'user/tokens/verify')
    if (v?.status && v.status !== 'active') throw new CloudflareError(`The token is ${v.status}.`, 401)
    return 'API token'
  } catch (error) {
    if (!accountHint) throw error
  }
  const v = await call<{ status?: string }>(token, 'GET', `accounts/${enc(accountHint)}/tokens/verify`)
  if (v?.status && v.status !== 'active') throw new CloudflareError(`The token is ${v.status}.`, 401)
  return 'Account token'
}

// ---- finding the project ---------------------------------------------------------------------------

type ApiPagesProject = {
  name: string
  subdomain?: string
  domains?: string[]
  production_branch?: string
  source?: { type?: string; config?: { owner?: string; repo_name?: string; production_branch?: string } }
  canonical_deployment?: { id?: string } | null
  latest_deployment?: { id?: string } | null
}
type ApiScript = { id: string; tag?: string; modified_on?: string }

function pagesTarget(p: ApiPagesProject, account: Account): Target {
  const owner = p.source?.config?.owner
  const repo = p.source?.config?.repo_name
  const custom = (p.domains ?? []).find((d) => !d.endsWith('.pages.dev'))
  const host = custom ?? p.subdomain
  return {
    kind: 'pages',
    name: p.name,
    accountId: account.id,
    accountName: account.name || undefined,
    tokenRef: '',
    url: host ? `https://${host}` : undefined,
    productionBranch: p.production_branch ?? p.source?.config?.production_branch,
    repo: owner && repo ? `${owner}/${repo}` : undefined
  }
}

async function findPages(token: string, account: Account, name: string): Promise<Target | null> {
  try {
    return pagesTarget(await call<ApiPagesProject>(token, 'GET', `accounts/${enc(account.id)}/pages/projects/${enc(name)}`), account)
  } catch (error) {
    if (error instanceof CloudflareError && (error.status === 404 || error.code === 8000007)) return null
    throw error
  }
}

async function findWorker(token: string, account: Account, name: string): Promise<Target | null> {
  const scripts = await call<ApiScript[]>(token, 'GET', `accounts/${enc(account.id)}/workers/scripts`)
  const s = (scripts ?? []).find((x) => x.id === name)
  if (!s) return null
  const sub = await call<{ subdomain?: string }>(token, 'GET', `accounts/${enc(account.id)}/workers/subdomain`).catch(() => null)
  return {
    kind: 'worker',
    name: s.id,
    accountId: account.id,
    accountName: account.name || undefined,
    tokenRef: '',
    tag: s.tag,
    url: sub?.subdomain ? `https://${s.id}.${sub.subdomain}.workers.dev` : undefined
  }
}

async function findPagesByRepo(token: string, account: Account, repo: string): Promise<Target | null> {
  const projects = await call<ApiPagesProject[]>(token, 'GET', `accounts/${enc(account.id)}/pages/projects?per_page=100`)
  const want = repo.toLowerCase()
  const hit = (projects ?? []).find((p) => `${p.source?.config?.owner}/${p.source?.config?.repo_name}`.toLowerCase() === want)
  return hit ? pagesTarget(hit, account) : null
}

/**
 * Looks the project up in each account the token can use: by name and kind when known (setting or
 * wrangler config), else a Pages project connected to the workspace's repository.
 */
export async function findTarget(
  token: string,
  accounts: Account[],
  want: { kind: 'pages' | 'worker' | null; name: string | null; repo: string | null }
): Promise<Target | null> {
  let lastError: unknown = null
  for (const account of accounts.slice(0, 10)) {
    try {
      if (want.name) {
        if (want.kind !== 'worker') {
          const p = await findPages(token, account, want.name)
          if (p) return p
        }
        if (want.kind !== 'pages') {
          const w = await findWorker(token, account, want.name)
          if (w) return w
        }
      } else if (want.repo) {
        const p = await findPagesByRepo(token, account, want.repo)
        if (p) return p
      }
    } catch (error) {
      // A token scoped to one product 403s on the other; keep looking, report it if nothing matches.
      lastError = error
    }
  }
  if (lastError instanceof CloudflareError && lastError.status === 401) throw lastError
  return null
}

// ---- Pages ------------------------------------------------------------------------------------------

type ApiStage = { name: string; status: string; started_on?: string | null; ended_on?: string | null }
type ApiPagesDeployment = {
  id: string
  short_id?: string
  url?: string
  environment?: 'production' | 'preview'
  created_on: string
  modified_on?: string
  is_skipped?: boolean
  latest_stage?: ApiStage
  stages?: ApiStage[]
  deployment_trigger?: { type?: string; metadata?: { branch?: string; commit_hash?: string; commit_message?: string } }
  source?: { type?: string }
  aliases?: string[] | null
}

export function pagesStatus(d: Pick<ApiPagesDeployment, 'latest_stage' | 'is_skipped'>): { status: Status; stage: string | null } {
  const stage = d.latest_stage?.name ?? null
  const st = d.latest_stage?.status ?? 'idle'
  if (d.is_skipped || st === 'skipped') return { status: 'skipped', stage }
  if (st === 'failure') return { status: 'failure', stage }
  if (st === 'canceled') return { status: 'canceled', stage }
  if (stage === 'deploy') return { status: st === 'success' ? 'success' : 'deploying', stage }
  if (stage === 'queued' || (stage === 'initialize' && st === 'idle')) return { status: 'queued', stage }
  return { status: 'building', stage }
}

export function toPagesDeployment(t: Target, d: ApiPagesDeployment, liveId: string | null): Deployment {
  const { status, stage } = pagesStatus(d)
  const meta = d.deployment_trigger?.metadata ?? {}
  const ended = status === 'success' || status === 'failure' || status === 'canceled' || status === 'skipped'
  return {
    id: d.id,
    shortId: d.short_id ?? d.id.slice(0, 8),
    kind: 'pages',
    status,
    stage,
    environment: d.environment ?? null,
    branch: meta.branch ?? '',
    commit: meta.commit_hash ?? '',
    message: (meta.commit_message ?? '').split('\n')[0],
    author: '',
    trigger: d.deployment_trigger?.type === 'ad_hoc' ? 'direct upload' : d.deployment_trigger?.type ?? d.source?.type ?? '',
    createdAt: ms(d.created_on) ?? 0,
    endedAt: ended ? ms(d.latest_stage?.ended_on) ?? ms(d.modified_on) : null,
    url: d.url ?? null,
    dashboardUrl: `${DASH}/${t.accountId}/pages/view/${enc(t.name)}/${d.id}`,
    live: d.id === liveId
  }
}

const pagesBase = (t: Target) => `accounts/${enc(t.accountId)}/pages/projects/${enc(t.name)}`

export async function pagesDeployments(token: string, t: Target): Promise<Deployment[]> {
  const [project, list] = await Promise.all([
    call<ApiPagesProject>(token, 'GET', pagesBase(t)).catch(() => null),
    call<ApiPagesDeployment[]>(token, 'GET', `${pagesBase(t)}/deployments?per_page=25`)
  ])
  const liveId = project?.canonical_deployment?.id ?? null
  return (list ?? []).map((d) => toPagesDeployment(t, d, liveId)).sort((a, b) => b.createdAt - a.createdAt)
}

const toStage = (s: ApiStage): Stage => ({ name: s.name, status: s.status, startedAt: ms(s.started_on), endedAt: ms(s.ended_on) })

export async function pagesDetail(token: string, t: Target, id: string): Promise<DeploymentDetail> {
  const [d, project, logs] = await Promise.all([
    call<ApiPagesDeployment>(token, 'GET', `${pagesBase(t)}/deployments/${enc(id)}`),
    call<ApiPagesProject>(token, 'GET', pagesBase(t)).catch(() => null),
    call<{ data?: { line: string; ts?: string }[] }>(token, 'GET', `${pagesBase(t)}/deployments/${enc(id)}/history/logs`).catch(() => null)
  ])
  return {
    deployment: toPagesDeployment(t, d, project?.canonical_deployment?.id ?? null),
    stages: (d.stages ?? []).map(toStage),
    log: (logs?.data ?? []).slice(-300).map((l) => l.line),
    versions: []
  }
}

// ---- Workers Builds ------------------------------------------------------------------------------

type ApiBuild = {
  build_uuid: string
  status?: string
  build_outcome?: string | null
  created_on: string
  initializing_on?: string | null
  running_on?: string | null
  stopped_on?: string | null
  build_trigger_metadata?: {
    branch?: string
    commit_hash?: string
    commit_message?: string
    author?: string
    build_trigger_source?: string
  }
}

export function buildStatus(b: Pick<ApiBuild, 'status' | 'build_outcome'>): Status {
  const s = (b.status ?? '').toLowerCase()
  if (s === 'queued' || s === 'initializing') return 'queued'
  if (s === 'running') return 'building'
  switch ((b.build_outcome ?? '').toLowerCase()) {
    case 'success':
      return 'success'
    case 'fail':
    case 'failure':
    case 'failed':
    case 'terminated':
      return 'failure'
    case 'skipped':
      return 'skipped'
    default:
      return 'canceled'
  }
}

function toBuild(t: Target, b: ApiBuild): Deployment {
  const meta = b.build_trigger_metadata ?? {}
  const status = buildStatus(b)
  const branch = meta.branch ?? ''
  return {
    id: b.build_uuid,
    shortId: b.build_uuid.slice(0, 8),
    kind: 'build',
    status,
    stage: (b.status ?? '').toLowerCase() || null,
    environment: t.productionBranch ? (branch === t.productionBranch ? 'production' : 'preview') : null,
    branch,
    commit: meta.commit_hash ?? '',
    message: (meta.commit_message ?? '').split('\n')[0],
    author: meta.author ?? '',
    trigger: meta.build_trigger_source ?? '',
    createdAt: ms(b.created_on) ?? 0,
    endedAt: ms(b.stopped_on),
    url: null,
    dashboardUrl: `${DASH}/${t.accountId}/workers/services/view/${enc(t.name)}/production/builds/${b.build_uuid}`,
    live: false
  }
}

/** Workers Builds (Git-connected Workers). An empty list when the Worker isn't connected. */
export async function workerBuilds(token: string, t: Target): Promise<Deployment[]> {
  if (!t.tag) return []
  try {
    const list = await call<ApiBuild[]>(token, 'GET', `accounts/${enc(t.accountId)}/builds/workers/${enc(t.tag)}/builds?per_page=25`)
    return (list ?? []).map((b) => toBuild(t, b)).sort((a, b) => b.createdAt - a.createdAt)
  } catch (error) {
    if (error instanceof CloudflareError && (error.status === 404 || error.status === 403)) return []
    throw error
  }
}

export async function buildDetail(token: string, t: Target, id: string): Promise<DeploymentDetail> {
  const [b, logs] = await Promise.all([
    call<ApiBuild>(token, 'GET', `accounts/${enc(t.accountId)}/builds/builds/${enc(id)}`),
    call<{ lines?: [number | string, string][] }>(token, 'GET', `accounts/${enc(t.accountId)}/builds/builds/${enc(id)}/logs`).catch(() => null)
  ])
  const stages: Stage[] = [
    { name: 'queued', status: 'success', startedAt: ms(b.created_on), endedAt: ms(b.initializing_on) ?? ms(b.running_on) },
    { name: 'initialize', status: b.initializing_on ? 'success' : 'idle', startedAt: ms(b.initializing_on), endedAt: ms(b.running_on) },
    { name: 'build & deploy', status: b.running_on ? (b.stopped_on ? (buildStatus(b) === 'success' ? 'success' : 'failure') : 'active') : 'idle', startedAt: ms(b.running_on), endedAt: ms(b.stopped_on) }
  ]
  return { deployment: toBuild(t, b), stages, log: (logs?.lines ?? []).slice(-300).map((l) => l[1]), versions: [] }
}

// ---- Worker deployments -----------------------------------------------------------------------------

type ApiWorkerDeployment = {
  id: string
  created_on: string
  source?: string
  strategy?: string
  author_email?: string
  annotations?: Record<string, string>
  versions?: { version_id: string; percentage: number }[]
}
type ApiVersion = {
  id: string
  number?: number
  metadata?: { author_email?: string; created_on?: string; source?: string }
  annotations?: Record<string, string>
}

const scriptBase = (t: Target) => `accounts/${enc(t.accountId)}/workers/scripts/${enc(t.name)}`

function toWorkerDeployment(t: Target, d: ApiWorkerDeployment, live: boolean): Deployment {
  const createdAt = ms(d.created_on) ?? 0
  const versions = (d.versions ?? []).map((v) => ({ id: v.version_id, percentage: v.percentage }))
  return {
    id: d.id,
    shortId: d.id.slice(0, 8),
    kind: 'worker',
    status: 'success',
    stage: null,
    environment: 'production',
    branch: '',
    commit: '',
    message: d.annotations?.['workers/message'] ?? (versions.length > 1 ? `Gradual: ${versions.map((v) => `${v.percentage}%`).join(' / ')}` : ''),
    author: d.author_email ?? '',
    trigger: d.annotations?.['workers/triggered_by'] ?? d.source ?? '',
    createdAt,
    endedAt: createdAt,
    url: t.url ?? null,
    dashboardUrl: `${DASH}/${t.accountId}/workers/services/view/${enc(t.name)}/production/deployments`,
    live,
    versions
  }
}

export async function workerDeployments(token: string, t: Target): Promise<Deployment[]> {
  const r = await call<{ deployments?: ApiWorkerDeployment[] }>(token, 'GET', `${scriptBase(t)}/deployments`)
  const sorted = [...(r?.deployments ?? [])].sort((a, b) => (ms(b.created_on) ?? 0) - (ms(a.created_on) ?? 0))
  return sorted.map((d, i) => toWorkerDeployment(t, d, i === 0))
}

export async function workerDetail(token: string, t: Target, id: string): Promise<DeploymentDetail> {
  const list = await workerDeployments(token, t)
  const d = list.find((x) => x.id === id)
  if (!d) throw new CloudflareError('That deployment is no longer in the Worker’s history.', 404)
  const versions = await Promise.all(
    (d.versions ?? []).map(async (v): Promise<VersionInfo> => {
      const info = await call<ApiVersion>(token, 'GET', `${scriptBase(t)}/versions/${enc(v.id)}`).catch(() => null)
      return {
        id: v.id,
        number: info?.number ?? null,
        percentage: v.percentage,
        message: info?.annotations?.['workers/message'] ?? '',
        author: info?.metadata?.author_email ?? '',
        source: info?.metadata?.source ?? '',
        createdAt: ms(info?.metadata?.created_on)
      }
    })
  )
  return { deployment: d, stages: [], log: [], versions }
}

// ---- actions ------------------------------------------------------------------------------------------

export async function deploymentAction(token: string, t: Target, kind: Deployment['kind'], id: string, action: 'retry' | 'rollback'): Promise<void> {
  if (kind === 'pages') {
    await call(token, 'POST', `${pagesBase(t)}/deployments/${enc(id)}/${action}`)
    return
  }
  if (kind === 'worker' && action === 'rollback') {
    const d = (await workerDeployments(token, t)).find((x) => x.id === id)
    if (!d?.versions?.length) throw new CloudflareError('That deployment is no longer in the Worker’s history.', 404)
    await call(token, 'POST', `${scriptBase(t)}/deployments`, {
      strategy: 'percentage',
      versions: d.versions.map((v) => ({ version_id: v.id, percentage: v.percentage })),
      annotations: { 'workers/message': `Rollback to deployment ${d.shortId} from Orca` }
    })
    return
  }
  throw new CloudflareError(`Can't ${action} this kind of deployment here.`, 400)
}

// ---- workspace → project ---------------------------------------------------------------------------

export function remoteUrl(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['remote', 'get-url', 'origin'], { cwd, timeout: 5000 }, (error, stdout) =>
      resolve(error ? null : String(stdout).trim() || null)
    )
  })
}

export type WranglerHint = { name: string; kind: 'pages' | 'worker' | null; accountId: string | null }

/** Removes // and /* *\/ comments and trailing commas from JSONC, leaving strings alone. */
export function stripJsonc(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j + 1
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 2
    } else {
      out += c
      i++
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

/** The project a wrangler config deploys: its top-level name, and Pages vs Worker. */
export function parseWrangler(file: string, text: string): WranglerHint | null {
  let name: unknown
  let account: unknown
  let pagesDir: unknown
  let main: unknown
  if (file.endsWith('.toml')) {
    const top = text.split(/^\s*\[/m)[0]
    const get = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm').exec(top)?.[1]
    name = get('name')
    account = get('account_id')
    pagesDir = get('pages_build_output_dir')
    main = get('main')
  } else {
    try {
      const json = JSON.parse(stripJsonc(text)) as Record<string, unknown>
      ;({ name, account_id: account, pages_build_output_dir: pagesDir, main } = json)
    } catch {
      return null
    }
  }
  if (typeof name !== 'string' || !name) return null
  return {
    name,
    kind: typeof pagesDir === 'string' ? 'pages' : typeof main === 'string' ? 'worker' : null,
    accountId: typeof account === 'string' ? account : null
  }
}

export type EnvToken = { token: string; accountId: string | null; file: string }

/** `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID`) from a dotenv file's text. */
export function parseEnvToken(text: string): { token: string | null; accountId: string | null } {
  const get = (key: string) => {
    const m = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=[ \\t]*(.*)$`, 'm').exec(text)
    if (!m) return null
    let v = m[1].trim()
    if (/^["']/.test(v)) v = v.slice(1, v.indexOf(v[0], 1) < 0 ? undefined : v.indexOf(v[0], 1))
    else v = v.replace(/\s+#.*$/, '')
    return v.trim() || null
  }
  return { token: get('CLOUDFLARE_API_TOKEN') ?? get('CF_API_TOKEN'), accountId: get('CLOUDFLARE_ACCOUNT_ID') ?? get('CF_ACCOUNT_ID') }
}

/** Where a project keeps its token: the env files wrangler and deploy scripts read, then the files
 *  some projects keep their GitHub Actions secrets in. */
export const ENV_TOKEN_FILES = [
  '.env.local',
  '.dev.vars',
  '.env',
  '.github-secret.env',
  'github-secret.env',
  '.github-secrets.env',
  'github-secrets.env'
] as const

/** The project's own token, from the first of ENV_TOKEN_FILES that has one. */
export function readEnvToken(dir: string): EnvToken | null {
  for (const file of ENV_TOKEN_FILES) {
    try {
      const { token, accountId } = parseEnvToken(readFileSync(`${dir}/${file}`, 'utf8'))
      if (token) return { token, accountId, file }
    } catch {
      /* not there */
    }
  }
  return null
}

export function readWrangler(dir: string): WranglerHint | null {
  for (const file of ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml']) {
    try {
      const hint = parseWrangler(file, readFileSync(`${dir}/${file}`, 'utf8'))
      if (hint) return hint
    } catch {
      /* not there */
    }
  }
  return null
}

export function friendlyError(error: unknown): string {
  if (error instanceof CloudflareError) {
    if (error.status === 401) return 'Cloudflare rejected the token (401). Set a new API token.'
    if (error.status === 403) return 'The token lacks permission for this (403). It needs Cloudflare Pages and Workers Scripts access.'
    if (error.status === 404) return 'Not found on Cloudflare, or the token cannot see it.'
    if (error.status === 429) return 'Cloudflare rate limit reached; try again shortly.'
    return error.message
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/timeout|aborted/i.test(message)) return 'Cloudflare did not answer in time.'
  if (/fetch failed|ENOTFOUND|ECONNREFUSED/i.test(message)) return 'Could not reach api.cloudflare.com.'
  return message
}

// ---- deploy workflows ---------------------------------------------------------------------------------

/** Every KEY=value in a project's env files (the first file to define a key wins). */
export function readEnvVars(dir: string): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const file of ENV_TOKEN_FILES) {
    let text: string
    try {
      text = readFileSync(`${dir}/${file}`, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      const m = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(.*)$/.exec(line)
      if (!m || m[1] in vars) continue
      let v = m[2].trim()
      if (/^["']/.test(v)) {
        const end = v.indexOf(v[0], 1)
        v = v.slice(1, end < 0 ? undefined : end)
      } else v = v.replace(/\s+#.*$/, '')
      if (v.trim()) vars[m[1]] = v.trim()
    }
  }
  return vars
}

export type ProjectHint = { kind: 'pages' | 'worker' | null; name: string; from: string }

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/

/**
 * Resolves a workflow value to the project names it can stand for, best first: a literal;
 * `${{ secrets.X || 'default' }}` (also vars., env., matrix.); `$X`, `${X}` or `${X:-default}`.
 * Variables are looked up in the project's env files, then in the workflow's own definitions
 * (`X: value`, `X=value`, `{ x: value }` in a matrix), following references a few levels deep.
 */
export function resolveValues(raw: string, vars: Record<string, string>, workflow: string, depth = 3, at = workflow.length): string[] {
  const v = raw.trim().replace(/^(["'])(.*)\1$/, '$2').trim()
  if (depth < 0 || !v) return []
  const out: string[] = []
  const add = (names: string[]) => names.forEach((n) => out.includes(n) || out.push(n))
  const lookup = (key: string, all: boolean): string[] => {
    const found: string[] = []
    if (vars[key] && NAME_RE.test(vars[key])) found.push(vars[key])
    const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // The definition nearest above the use first (a file can set the same name per job), then the rest.
    const defs = [
      ...workflow.matchAll(new RegExp(`^[ \\t]*(?:export[ \\t]+|-[ \\t]*)?${k}[ \\t]*[:=][ \\t]*(.+?)[ \\t]*(?:#.*)?$`, 'gm')),
      ...workflow.matchAll(new RegExp(`[{,][ \\t]*${k}[ \\t]*:[ \\t]*([^,}\\n]+)`, 'g'))
    ].sort((a, b) => {
      const da = (a.index ?? 0) <= at ? at - (a.index ?? 0) : Infinity
      const db = (b.index ?? 0) <= at ? at - (b.index ?? 0) : Infinity
      return da === db ? (a.index ?? 0) - (b.index ?? 0) : da - db
    })
    if (all) defs.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    for (const m of defs) {
      if (m[1] === raw.trim()) continue
      for (const n of resolveValues(m[1], vars, workflow, depth - 1, m.index ?? at)) if (!found.includes(n)) found.push(n)
      if (found.length && !all) break
    }
    return found
  }
  const gh = /^\$\{\{\s*(.+?)\s*\}\}$/.exec(v)
  if (gh) {
    for (const part of gh[1].split('||').map((x) => x.trim())) {
      const ref = /^(secrets|vars|env|matrix|inputs)\.([A-Za-z_][A-Za-z0-9_-]*)$/.exec(part)
      if (ref) add(lookup(ref[2], ref[1] === 'matrix'))
      else if (/^'[^']*'$/.test(part) && NAME_RE.test(part.slice(1, -1))) add([part.slice(1, -1)])
    }
    return out
  }
  const sh = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?[-=]([^}]*))?\}$/.exec(v) ?? /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(v)
  if (sh) {
    add(lookup(sh[1], false))
    if (sh[2] !== undefined) add(resolveValues(sh[2], vars, workflow, depth - 1, at))
    return out
  }
  return NAME_RE.test(v) ? [v] : []
}

/** Project names a CI config deploys: `pages deploy --project-name …`, `projectName: …`, `wrangler deploy --name …`. */
export function parseWorkflow(file: string, text: string, vars: Record<string, string>): ProjectHint[] {
  const hints: ProjectHint[] = []
  const add = (kind: ProjectHint['kind'], raws: string[], at: number) => {
    for (const raw of raws)
      for (const name of resolveValues(raw, vars, text, 3, at))
        if (!hints.some((h) => h.name === name)) hints.push({ kind, name, from: file })
  }
  const value = String.raw`("[^"]*"|'[^']*'|\$\{\{[^}]*\}\}|[^\s"']+)`
  // Walk the original lines (so positions match `text`), joining shell `\` continuations.
  const lines = text.split('\n')
  let offset = 0
  for (let i = 0; i < lines.length; i++) {
    const at = offset
    let line = lines[i]
    offset += lines[i].length + 1
    while (/\\\s*$/.test(line) && i + 1 < lines.length) {
      i++
      line = line.replace(/\\\s*$/, ' ') + lines[i].trim()
      offset += lines[i].length + 1
    }
    if (/pages\s+(?:deploy|publish)/.test(line)) {
      const named = new RegExp(`--project-name(?:=|\\s+)${value}`).exec(line)?.[1]
      // No --project-name: wrangler reads it from a config or the environment; try the usual variable names.
      add('pages', named ? [named] : ['$CLOUDFLARE_PAGES_PROJECT', '$CLOUDFLARE_PROJECT_NAME', '$PAGES_PROJECT', '$PROJECT_NAME', '$PROJECT'], at)
    } else if (/wrangler(?:@\S+)?\s+deploy|command:\s*deploy/.test(line)) {
      const named = new RegExp(`--name(?:=|\\s+)${value}`).exec(line)?.[1]
      if (named) add('worker', [named], at)
    }
    const pn = /^\s*projectName:\s*(.+?)\s*(?:#.*)?$/.exec(line)
    if (pn) add('pages', [pn[1]], at)
  }
  return hints
}

function listDir(dir: string): { name: string; isDirectory(): boolean; isFile(): boolean }[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * The projects a repository deploys, best guess first: wrangler configs at the root, then what its
 * GitHub workflows / CircleCI config deploy, then wrangler configs one folder down (frontend/, worker/…).
 */
export function projectHints(dir: string): { hints: ProjectHint[]; accountId: string | null } {
  const hints: ProjectHint[] = []
  let accountId: string | null = null
  const push = (h: ProjectHint) => {
    if (!hints.some((x) => x.name === h.name && (x.kind === h.kind || !x.kind || !h.kind))) hints.push(h)
  }
  const root = readWrangler(dir)
  if (root) {
    push({ kind: root.kind, name: root.name, from: 'wrangler config' })
    accountId = root.accountId
  }
  const vars = readEnvVars(dir)
  const ciFiles = listDir(`${dir}/.github/workflows`)
    .filter((e) => e.isFile() && /\.ya?ml$/.test(e.name))
    .map((e) => `.github/workflows/${e.name}`)
    .sort((a, b) => Number(/cloudflare|pages|deploy/i.test(b)) - Number(/cloudflare|pages|deploy/i.test(a)))
  for (const file of [...ciFiles, '.circleci/config.yml']) {
    let text: string
    try {
      text = readFileSync(`${dir}/${file}`, 'utf8')
    } catch {
      continue
    }
    for (const h of parseWorkflow(file, text, vars)) push(h)
  }
  for (const e of listDir(dir)) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue
    const sub = readWrangler(`${dir}/${e.name}`)
    if (sub) {
      push({ kind: sub.kind, name: sub.name, from: `${e.name}/wrangler config` })
      accountId ??= sub.accountId
    }
  }
  return { hints: hints.slice(0, 8), accountId: accountId ?? vars.CLOUDFLARE_ACCOUNT_ID ?? vars.CF_ACCOUNT_ID ?? null }
}
