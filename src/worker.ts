// The plugin's worker: answers the panel and, because the plugin has a status bar item, keeps
// running while enabled, polling the focused workspace's latest Cloudflare deployment.
import type { OrcaWorkerApi } from 'orca/worker'
import {
  ambientAccountId,
  ambientToken,
  buildDetail,
  checkToken,
  deploymentAction,
  findTarget,
  friendlyError,
  listAccounts,
  pagesDeployments,
  pagesDetail,
  readWrangler,
  remoteUrl,
  workerBuilds,
  workerDeployments,
  workerDetail,
  type Account
} from './cloudflare'
import {
  fixtureBuilds,
  fixtureContext,
  fixtureDetail,
  fixturePagesDeployments,
  fixtureWorkerDeployments
} from './fixtures'
import type { Deployment, ProjectContext, Result, Target } from './model'
import { glyphOf, isActive, parseProjectSetting, repoFromRemote, stateOf } from './model'

const STATUS_ITEM = 'cf-status'
const TOKEN_KEY = 'apiToken'

let timer: ReturnType<typeof setInterval> | undefined

type Settings = { project: string; accountId: string; refreshSeconds: number; notify: boolean }

async function readSettings(orca: OrcaWorkerApi): Promise<Settings> {
  const all = (await orca.settings.get().catch(() => ({}))) as Record<string, unknown>
  const num = Number(all.refreshSeconds)
  return {
    project: typeof all.project === 'string' ? all.project : '',
    accountId: typeof all.accountId === 'string' ? all.accountId.trim() : '',
    refreshSeconds: Number.isFinite(num) && num >= 15 ? num : 60,
    notify: all.notify !== false
  }
}

/** `true` serves the Pages sample, `'worker'` the Worker sample. */
async function fixtureMode(orca: OrcaWorkerApi): Promise<'pages' | 'worker' | null> {
  const v = await orca.storage.get('fixture').catch(() => null)
  return v === true ? 'pages' : v === 'worker' ? 'worker' : null
}

async function token(orca: OrcaWorkerApi): Promise<{ token: string; source: 'secret' | 'env' | 'wrangler' } | null> {
  const stored = await orca.secrets.get(TOKEN_KEY).catch(() => null)
  return stored ? { token: stored, source: 'secret' } : ambientToken()
}

async function withToken<T>(orca: OrcaWorkerApi, fn: (t: string) => Promise<T>): Promise<Result<T>> {
  const t = await token(orca)
  if (!t) return { ok: false as const, error: 'No Cloudflare API token. Add one in the panel.' }
  try {
    return { ok: true as const, data: await fn(t.token) }
  } catch (error) {
    return { ok: false as const, error: friendlyError(error) }
  }
}

/** Resolved targets keyed by workspace + settings + token, so the poll doesn't search accounts every time. */
type Located = { target: Target | null; source: ProjectContext['source']; error?: string; transient?: boolean }
const targetCache = new Map<string, Located>()
let cachedUser: { token: string; label: string } | null = null

async function accountsFor(t: string, hint: string | null): Promise<Account[]> {
  if (hint) return [{ id: hint, name: '' }]
  return listAccounts(t)
}

export async function resolveContext(orca: OrcaWorkerApi): Promise<ProjectContext> {
  const fx = await fixtureMode(orca)
  if (fx) return fixtureContext(fx)
  const tok = await token(orca)
  const settings = await readSettings(orca)
  const ctx = await orca.host.call('workspace.readContext').catch(() => null)
  const branch = ctx?.branch ? ctx.branch.replace(/^refs\/heads\//, '') : null
  const base = {
    branch,
    hasToken: Boolean(tok),
    tokenSource: tok?.source,
    user: tok && cachedUser?.token === tok.token ? cachedUser.label : undefined,
    workspaceName: ctx?.displayName
  }
  const fromSetting = parseProjectSetting(settings.project)
  if (settings.project.trim() && !fromSetting)
    return { ...base, target: null, source: 'setting', error: `The project setting "${settings.project}" should look like pages/my-site or worker/my-api.` }
  if (!tok) return { ...base, target: null, source: fromSetting ? 'setting' : 'none' }

  const key = [ctx?.workspaceId ?? '', settings.project, settings.accountId, tok.token.slice(-8)].join('|')
  let hit = targetCache.get(key)
  if (!hit) {
    hit = await locate(tok.token, settings, fromSetting, ctx?.workspaceId ?? null, ctx?.displayName ?? '')
    // Don't remember network or auth failures; do remember "nothing here" so the poll stays cheap.
    if (!hit.transient) targetCache.set(key, hit)
  }
  return { ...base, target: hit.target, source: hit.source, error: hit.error }

  async function locate(
    t: string,
    s: Settings,
    want: ReturnType<typeof parseProjectSetting>,
    workspaceId: string | null,
    displayName: string
  ): Promise<Located> {
    let wrangler: ReturnType<typeof readWrangler> = null
    let repo: string | null = null
    if (!want) {
      if (!workspaceId) return { target: null, source: 'none', error: 'Focus a workspace, or set a project in Settings → Plugins → Cloudflare Deploys.' }
      const list = await orca.host.call('workspace.list').catch(() => null)
      const ws = list?.workspaces.find((w) => w.id === workspaceId)
      if (ws && ws.hostId && ws.hostId !== 'local')
        return { target: null, source: 'none', error: 'This workspace is on a remote host; set the project in Settings.' }
      if (ws) {
        wrangler = readWrangler(ws.path)
        const remote = wrangler ? null : await remoteUrl(ws.path)
        repo = remote ? repoFromRemote(remote) : null
      }
      if (!wrangler && !repo)
        return { target: null, source: 'none', error: `"${displayName}" has no wrangler config and no GitHub or GitLab remote. Set a project in Settings.` }
    }
    const source: ProjectContext['source'] = want ? 'setting' : wrangler ? 'wrangler' : 'repo'
    try {
      const accounts = await accountsFor(t, s.accountId || ambientAccountId() || wrangler?.accountId || null)
      if (!accounts.length) return { target: null, source, error: 'The token cannot see any Cloudflare account. Set the account ID in Settings.' }
      const target = await findTarget(t, accounts, {
        kind: want?.kind ?? wrangler?.kind ?? null,
        name: want?.name ?? wrangler?.name ?? null,
        repo
      })
      if (target) return { target, source }
      const what = want ? `"${want.name}"` : wrangler ? `"${wrangler.name}" (from wrangler config)` : `a Pages project connected to ${repo}`
      return { target: null, source, error: `Couldn't find ${what} in ${accounts.length === 1 ? 'the account' : `${accounts.length} accounts`}. Check the token's permissions, or set the project in Settings.` }
    } catch (error) {
      return { target: null, source, error: friendlyError(error), transient: true }
    }
  }
}

async function setStatus(orca: OrcaWorkerApi, params: Record<string, unknown>): Promise<void> {
  await orca.host.call('statusBar.update', { id: STATUS_ITEM, ...params } as never).catch(() => {})
}

async function fetchDeployments(orca: OrcaWorkerApi, target: Target): Promise<Result<Deployment[]>> {
  const fx = await fixtureMode(orca)
  if (fx) return { ok: true as const, data: fx === 'pages' ? fixturePagesDeployments : fixtureWorkerDeployments }
  return withToken(orca, (t) => (target.kind === 'pages' ? pagesDeployments(t, target) : workerDeployments(t, target)))
}

async function fetchBuilds(orca: OrcaWorkerApi, target: Target): Promise<Result<Deployment[]>> {
  if (target.kind !== 'worker') return { ok: true as const, data: [] }
  if (await fixtureMode(orca)) return { ok: true as const, data: fixtureBuilds }
  return withToken(orca, (t) => workerBuilds(t, target))
}

export default function activate(orca: OrcaWorkerApi): void {
  // Orca accepts only plain JSON: drop fields left undefined.
  orca.panels.handle('cf.context', async () => JSON.parse(JSON.stringify(await resolveContext(orca))))

  orca.panels.handle('cf.setToken', async ({ token: raw }) => {
    const value = raw.trim()
    if (!value) return { ok: false as const, error: 'Paste a token first.' }
    try {
      const settings = await readSettings(orca)
      const label = await checkToken(value, settings.accountId || ambientAccountId())
      await orca.secrets.set(TOKEN_KEY, value)
      cachedUser = { token: value, label }
      targetCache.clear()
      orca.panels.post('cf.tokenChanged', { hasToken: true })
      void poll()
      return { ok: true as const, data: { user: label } }
    } catch (error) {
      return { ok: false as const, error: friendlyError(error) }
    }
  })

  orca.panels.handle('cf.clearToken', async () => {
    await orca.secrets.delete(TOKEN_KEY).catch(() => {})
    cachedUser = null
    targetCache.clear()
    orca.panels.post('cf.tokenChanged', { hasToken: Boolean(ambientToken()) })
    void poll()
    return { ok: true as const, data: null }
  })

  orca.panels.handle('cf.deployments', ({ target }) => fetchDeployments(orca, target))
  orca.panels.handle('cf.builds', ({ target }) => fetchBuilds(orca, target))

  orca.panels.handle('cf.detail', async ({ target, kind, id }) => {
    if (await fixtureMode(orca)) return { ok: true as const, data: fixtureDetail(kind, id) }
    return withToken(orca, (t) => (kind === 'pages' ? pagesDetail(t, target, id) : kind === 'build' ? buildDetail(t, target, id) : workerDetail(t, target, id)))
  })

  orca.panels.handle('cf.action', async ({ target, kind, id, action }) => {
    if (await fixtureMode(orca)) return { ok: true as const, data: null }
    const result = await withToken(orca, (t) => deploymentAction(t, target, kind, id, action))
    if (result.ok) setTimeout(() => void poll(), 3000)
    return result.ok ? { ok: true as const, data: null } : result
  })

  orca.commands.register('cloudflare-deploys.refresh', async () => {
    targetCache.clear()
    await poll()
    return 'Refreshed Cloudflare deploy status.'
  })

  // ---- Status bar poll ---------------------------------------------------------------------
  let lastKey = ''
  let lastSignature = ''
  let lastStates = new Map<string, Deployment['status']>()
  let polling = false

  async function poll(): Promise<void> {
    if (polling) return
    polling = true
    try {
      const ctx = await resolveContext(orca)
      if (!ctx.hasToken) {
        await setStatus(orca, { text: 'Cloudflare: add token', icon: 'warning', tone: 'neutral', tooltip: 'Open the Cloudflare Deploys panel and add an API token.', visible: true })
        return
      }
      if (!ctx.target) {
        await setStatus(orca, { text: 'Cloudflare: no project', icon: 'cloud', tone: 'neutral', tooltip: ctx.error ?? 'No project', visible: true })
        return
      }
      const t = ctx.target
      // Builds say more than deployments for a Git-connected Worker (they can fail).
      const builds = t.kind === 'worker' ? await fetchBuilds(orca, t) : null
      const list = builds?.ok && builds.data.length ? builds : await fetchDeployments(orca, t)
      if (!list.ok) throw new Error(list.error)
      await updateStatusBar(ctx, t, list.data)

      const key = `${t.accountId}/${t.kind}/${t.name}`
      const signature = list.data.map((d) => `${d.id}:${d.status}:${d.live}`).join(',')
      if (key === lastKey && signature !== lastSignature) {
        orca.panels.post('cf.changed', { name: t.name })
        await notifyFinished(t, list.data)
      }
      lastKey = key
      lastSignature = signature
      lastStates = new Map(list.data.map((d) => [d.id, d.status]))
    } catch (error) {
      await setStatus(orca, { text: 'Cloudflare: error', icon: 'warning', tone: 'warning', tooltip: friendlyError(error), visible: true })
    } finally {
      polling = false
    }
  }

  async function updateStatusBar(ctx: ProjectContext, t: Target, list: Deployment[]): Promise<void> {
    if (!list.length) {
      await setStatus(orca, { text: 'Cloudflare: no deploys', icon: 'cloud', tone: 'neutral', tooltip: `${t.name} has no deployments yet`, visible: true })
      return
    }
    // The current branch's newest deployment, else the project's newest.
    const mine = ctx.branch ? list.filter((d) => d.branch === ctx.branch) : []
    const d = (mine.length ? mine : list)[0]
    const tone = d.status === 'success' ? 'success' : d.status === 'failure' ? 'danger' : isActive(d.status) ? 'warning' : 'neutral'
    const icon = d.status === 'success' ? 'check' : d.status === 'failure' ? 'error' : isActive(d.status) ? 'play' : 'cloud'
    const label = d.kind === 'worker' ? (d.live ? 'live' : 'deployed') : d.status === 'success' && d.live ? 'live' : stateOf(d.status)
    const tooltip = [
      `${t.kind === 'pages' ? 'Pages' : 'Worker'} ${t.name}${d.branch ? ` @ ${d.branch}` : ''}`,
      `${glyphOf(d.status)} ${stateOf(d.status)}${d.stage && isActive(d.status) ? ` (${d.stage.replace(/_/g, ' ')})` : ''} · ${d.shortId}`,
      d.message
    ]
      .filter(Boolean)
      .join('\n')
    await setStatus(orca, { text: `Cloudflare ${label}`, icon, tone, tooltip: tooltip.slice(0, 900), visible: true })
  }

  async function notifyFinished(t: Target, list: Deployment[]): Promise<void> {
    if (!(await readSettings(orca)).notify) return
    for (const d of list) {
      const before = lastStates.get(d.id)
      if (before && isActive(before) && !isActive(d.status)) {
        await orca.host
          .call('notifications.show', {
            title: `${t.name} ${stateOf(d.status)}`,
            body: [d.environment, d.branch, d.message].filter(Boolean).join(' · ').slice(0, 200)
          })
          .catch(() => {})
      }
    }
  }

  async function schedule(): Promise<void> {
    if (timer) clearInterval(timer)
    const { refreshSeconds } = await readSettings(orca)
    timer = setInterval(() => void poll(), refreshSeconds * 1000)
  }

  orca.events.on('workspace.changed', () => void poll())
  orca.settings.onDidChange(() => {
    targetCache.clear()
    void schedule()
    void poll()
  })

  // Learn which account(s) the token sees, for the panel header.
  void token(orca).then(async (t) => {
    if (!t) return
    try {
      const settings = await readSettings(orca)
      cachedUser = { token: t.token, label: await checkToken(t.token, settings.accountId || ambientAccountId()) }
    } catch {
      /* the panel shows the error when it calls */
    }
  })

  void schedule()
  void poll()
}

export function deactivate(): void {
  if (timer) clearInterval(timer)
  timer = undefined
  targetCache.clear()
}
