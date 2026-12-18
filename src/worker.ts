// The plugin's worker: answers the panel and, because the plugin has a status bar item, keeps
// running while enabled, polling the focused workspace's latest Cloudflare deployment.
//
// Each Cloudflare account has its own token, so a project's token is chosen per workspace: the
// workspace's own env file first, then each token saved in the panel, then the environment and
// `wrangler login`. The first token that finds the project is remembered on the target as a
// reference (`tokenRef`), never the token itself, and every later call for that target uses it.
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
  projectHints,
  readEnvToken,
  remoteUrl,
  workerBuilds,
  workerDeployments,
  workerDetail,
  type Account,
  type ProjectHint
} from './cloudflare'
import {
  fixtureBuilds,
  fixtureContext,
  fixtureDetail,
  fixturePagesDeployments,
  fixtureWorkerDeployments
} from './fixtures'
import type { Deployment, ProjectContext, Result, SavedToken, Target, TokenSource } from './model'
import { glyphOf, isActive, parseProjectSetting, repoFromRemote, stateOf } from './model'

const STATUS_ITEM = 'cf-status'
const TOKENS_KEY = 'apiTokens'
const LEGACY_TOKEN_KEY = 'apiToken'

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

// ---- tokens ----------------------------------------------------------------------------------------

type StoredToken = SavedToken & { token: string }

/** Saved tokens, oldest first. A token saved by 0.1.0 (one key) is moved into the list. */
async function savedTokens(orca: OrcaWorkerApi): Promise<StoredToken[]> {
  const raw = await orca.secrets.get(TOKENS_KEY).catch(() => null)
  let list: StoredToken[] = []
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    if (Array.isArray(parsed))
      list = parsed.filter((t): t is StoredToken => Boolean(t && typeof t.id === 'string' && typeof t.token === 'string' && typeof t.label === 'string'))
  } catch {
    /* unreadable: start over */
  }
  const legacy = await orca.secrets.get(LEGACY_TOKEN_KEY).catch(() => null)
  if (legacy) {
    if (!list.some((t) => t.token === legacy)) list.push({ id: newId(), label: 'Saved token', token: legacy })
    await orca.secrets.set(TOKENS_KEY, JSON.stringify(list))
    await orca.secrets.delete(LEGACY_TOKEN_KEY).catch(() => {})
  }
  return list
}

async function writeTokens(orca: OrcaWorkerApi, list: StoredToken[]): Promise<void> {
  if (list.length) await orca.secrets.set(TOKENS_KEY, JSON.stringify(list))
  else await orca.secrets.delete(TOKENS_KEY)
}

function newId(): string {
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

type Candidate = { ref: string; token: string; source: TokenSource; label: string; accountHint: string | null }

/** Every token worth trying for a workspace, in order. */
async function candidates(orca: OrcaWorkerApi, wsPath: string | null): Promise<Candidate[]> {
  const out: Candidate[] = []
  const ws = wsPath ? readEnvToken(wsPath) : null
  if (ws && wsPath) out.push({ ref: `ws:${wsPath}`, token: ws.token, source: 'workspace', label: ws.file, accountHint: ws.accountId })
  for (const t of await savedTokens(orca)) out.push({ ref: `saved:${t.id}`, token: t.token, source: 'saved', label: t.label, accountHint: null })
  const amb = ambientToken()
  if (amb) out.push({ ref: amb.source, token: amb.token, source: amb.source, label: amb.source === 'env' ? 'CLOUDFLARE_API_TOKEN' : 'wrangler login', accountHint: null })
  // The same token in two places only needs trying once.
  return out.filter((c, i) => out.findIndex((o) => o.token === c.token) === i)
}

/** The token a target was found with. */
async function tokenFor(orca: OrcaWorkerApi, ref: string): Promise<string | null> {
  if (ref.startsWith('ws:')) return readEnvToken(ref.slice(3))?.token ?? null
  if (ref.startsWith('saved:')) return (await savedTokens(orca)).find((t) => `saved:${t.id}` === ref)?.token ?? null
  const amb = ambientToken()
  return amb && amb.source === ref ? amb.token : null
}

async function withToken<T>(orca: OrcaWorkerApi, target: Target, fn: (t: string) => Promise<T>): Promise<Result<T>> {
  const t = await tokenFor(orca, target.tokenRef)
  if (!t) return { ok: false as const, error: 'The token this project was found with is gone. Refresh, or add a token in the panel.' }
  try {
    return { ok: true as const, data: await fn(t) }
  } catch (error) {
    return { ok: false as const, error: friendlyError(error) }
  }
}

// ---- project -------------------------------------------------------------------------------------

/** Resolved targets keyed by workspace + settings + tokens, so the poll doesn't search accounts every time. */
type Located = { target: Target | null; source: ProjectContext['source']; error?: string; transient?: boolean }
const targetCache = new Map<string, Located>()

async function accountsFor(t: string, hint: string | null): Promise<Account[]> {
  if (hint) return [{ id: hint, name: '' }]
  return listAccounts(t)
}

export async function resolveContext(orca: OrcaWorkerApi): Promise<ProjectContext> {
  const fx = await fixtureMode(orca)
  if (fx) return fixtureContext(fx)
  const settings = await readSettings(orca)
  const ctx = await orca.host.call('workspace.readContext').catch(() => null)
  const branch = ctx?.branch ? ctx.branch.replace(/^refs\/heads\//, '') : null

  let wsPath: string | null = null
  let remoteHost = false
  if (ctx?.workspaceId) {
    const list = await orca.host.call('workspace.list').catch(() => null)
    const ws = list?.workspaces.find((w) => w.id === ctx.workspaceId)
    remoteHost = Boolean(ws && ws.hostId && ws.hostId !== 'local')
    wsPath = ws && !remoteHost ? ws.path : null
  }
  const cands = await candidates(orca, wsPath)
  const saved = await savedTokens(orca)
  const tokens = saved.map(({ id, label }) => ({ id, label }))
  const wsToken = wsPath ? readEnvToken(wsPath) : null
  const base = {
    branch,
    hasToken: cands.length > 0,
    tokens,
    workspaceName: ctx?.displayName,
    ...(wsToken
      ? { workspaceTokenFile: wsToken.file, workspaceTokenHint: wsToken.token.slice(-4), workspaceTokenSaved: saved.some((t) => t.token === wsToken.token) }
      : {})
  }
  const fromSetting = parseProjectSetting(settings.project)
  if (settings.project.trim() && !fromSetting)
    return { ...base, target: null, source: 'setting', error: `The project setting "${settings.project}" should look like pages/my-site or worker/my-api.` }
  if (!cands.length) return { ...base, target: null, source: fromSetting ? 'setting' : 'none' }

  const key = [ctx?.workspaceId ?? '', settings.project, settings.accountId, ...cands.map((c) => `${c.ref}:${c.token.slice(-6)}`)].join('|')
  let hit = targetCache.get(key)
  if (!hit) {
    hit = await locate()
    // Don't remember network or auth failures; do remember "nothing here" so the poll stays cheap.
    if (!hit.transient) targetCache.set(key, hit)
  }
  const used = hit.target ? cands.find((c) => c.ref === hit.target?.tokenRef) : undefined
  return { ...base, target: hit.target, source: hit.source, error: hit.error, tokenSource: used?.source, tokenLabel: used?.label }

  async function locate(): Promise<Located> {
    let hints: ProjectHint[] = []
    let hintAccount: string | null = null
    let repo: string | null = null
    if (fromSetting) hints = [{ kind: fromSetting.kind, name: fromSetting.name, from: 'setting' }]
    else {
      if (!ctx?.workspaceId) return { target: null, source: 'none', error: 'Focus a workspace, or set a project in Settings → Plugins → Cloudflare Deploys.' }
      if (remoteHost) return { target: null, source: 'none', error: 'This workspace is on a remote host; set the project in Settings.' }
      if (wsPath) {
        ;({ hints, accountId: hintAccount } = projectHints(wsPath))
        const remote = await remoteUrl(wsPath)
        repo = remote ? repoFromRemote(remote) : null
      }
      if (!hints.length && !repo)
        return { target: null, source: 'none', error: `"${ctx.displayName}" has no wrangler config, no Cloudflare deploy workflow and no GitHub or GitLab remote. Set a project in Settings.` }
    }
    const sourceOf = (h: ProjectHint | null): ProjectContext['source'] =>
      fromSetting ? 'setting' : !h ? 'repo' : h.from.includes('wrangler') ? 'wrangler' : 'workflow'
    const wants: { hint: ProjectHint | null; kind: ProjectHint['kind']; name: string | null; repo: string | null }[] = [
      ...hints.map((h) => ({ hint: h, kind: h.kind, name: h.name, repo: null })),
      ...(repo && !fromSetting ? [{ hint: null, kind: 'pages' as const, name: null, repo }] : [])
    ]
    const failures: string[] = []
    let transient = false
    for (const c of cands) {
      try {
        const accounts = await accountsFor(c.token, settings.accountId || c.accountHint || hintAccount || ambientAccountId() || null)
        for (const w of accounts.length ? wants : []) {
          const target = await findTarget(c.token, accounts, w)
          if (target) return { target: { ...target, tokenRef: c.ref }, source: sourceOf(w.hint) }
        }
      } catch (error) {
        const msg = friendlyError(error)
        if (!/401|403|permission/i.test(msg)) transient = true
        failures.push(`${c.label}: ${msg}`)
      }
    }
    const looked = [...hints.map((h) => `"${h.name}" (${h.from})`), ...(repo && !fromSetting ? [`a Pages project connected to ${repo}`] : [])]
    const tried = cands.length === 1 ? `the token (${cands[0].label})` : `${cands.length} tokens`
    return {
      target: null,
      source: fromSetting ? 'setting' : hints.length ? sourceOf(hints[0]) : 'repo',
      error: `Couldn't find ${looked.join(' or ')} with ${tried}. Add the token for that Cloudflare account, or set the project in Settings.${failures.length ? `\n${failures.join('\n')}` : ''}`,
      transient
    }
  }
}

async function setStatus(orca: OrcaWorkerApi, params: Record<string, unknown>): Promise<void> {
  await orca.host.call('statusBar.update', { id: STATUS_ITEM, ...params } as never).catch(() => {})
}

async function fetchDeployments(orca: OrcaWorkerApi, target: Target): Promise<Result<Deployment[]>> {
  const fx = await fixtureMode(orca)
  if (fx) return { ok: true as const, data: fx === 'pages' ? fixturePagesDeployments : fixtureWorkerDeployments }
  return withToken(orca, target, (t) => (target.kind === 'pages' ? pagesDeployments(t, target) : workerDeployments(t, target)))
}

async function fetchBuilds(orca: OrcaWorkerApi, target: Target): Promise<Result<Deployment[]>> {
  if (target.kind !== 'worker') return { ok: true as const, data: [] }
  if (await fixtureMode(orca)) return { ok: true as const, data: fixtureBuilds }
  return withToken(orca, target, (t) => workerBuilds(t, target))
}

export default function activate(orca: OrcaWorkerApi): void {
  // Orca accepts only plain JSON: drop fields left undefined.
  orca.panels.handle('cf.context', async () => JSON.parse(JSON.stringify(await resolveContext(orca))))

  async function addToken(value: string, accountHint: string | null, suffix = '') {
    try {
      const list = await savedTokens(orca)
      if (list.some((t) => t.token === value)) return { ok: false as const, error: 'That token is already saved.' }
      const settings = await readSettings(orca)
      const label = (await checkToken(value, settings.accountId || accountHint || ambientAccountId())) + suffix
      const saved = { id: newId(), label, token: value }
      await writeTokens(orca, [...list, saved])
      targetCache.clear()
      orca.panels.post('cf.tokenChanged', { hasToken: true })
      void poll()
      return { ok: true as const, data: { id: saved.id, label } }
    } catch (error) {
      return { ok: false as const, error: friendlyError(error) }
    }
  }

  orca.panels.handle('cf.addToken', async ({ token: raw }) => {
    const value = raw.trim()
    if (!value) return { ok: false as const, error: 'Paste a token first.' }
    return addToken(value, null)
  })

  orca.panels.handle('cf.saveWorkspaceToken', async () => {
    const ctx = await orca.host.call('workspace.readContext').catch(() => null)
    const list = ctx?.workspaceId ? await orca.host.call('workspace.list').catch(() => null) : null
    const ws = list?.workspaces.find((w) => w.id === ctx?.workspaceId)
    const found = ws && (!ws.hostId || ws.hostId === 'local') ? readEnvToken(ws.path) : null
    if (!found) return { ok: false as const, error: 'This workspace has no token in its env files.' }
    return addToken(found.token, found.accountId, ` (from ${found.file})`)
  })

  orca.panels.handle('cf.removeToken', async ({ id }) => {
    await writeTokens(orca, (await savedTokens(orca)).filter((t) => t.id !== id))
    targetCache.clear()
    orca.panels.post('cf.tokenChanged', { hasToken: true })
    void poll()
    return { ok: true as const, data: null }
  })

  orca.panels.handle('cf.deployments', ({ target }) => fetchDeployments(orca, target))
  orca.panels.handle('cf.builds', ({ target }) => fetchBuilds(orca, target))

  orca.panels.handle('cf.detail', async ({ target, kind, id }) => {
    if (await fixtureMode(orca)) return { ok: true as const, data: fixtureDetail(kind, id) }
    return withToken(orca, target, (t) => (kind === 'pages' ? pagesDetail(t, target, id) : kind === 'build' ? buildDetail(t, target, id) : workerDetail(t, target, id)))
  })

  orca.panels.handle('cf.action', async ({ target, kind, id, action }) => {
    if (await fixtureMode(orca)) return { ok: true as const, data: null }
    const result = await withToken(orca, target, (t) => deploymentAction(t, target, kind, id, action))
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

  void schedule()
  void poll()
}

export function deactivate(): void {
  if (timer) clearInterval(timer)
  timer = undefined
  targetCache.clear()
}
