// Shared shapes and status helpers for the panel and the worker. No Node, no `orca` runtime.

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

/** What the panel shows: a Cloudflare Pages project or a Worker script. */
export type Target = {
  kind: 'pages' | 'worker'
  name: string
  accountId: string
  accountName?: string
  /** The Worker script's tag, which the Workers Builds API keys on. */
  tag?: string
  /** pages.dev / workers.dev address, or the first custom domain. */
  url?: string
  productionBranch?: string
  /** `owner/repo` of the connected Git repository, when there is one. */
  repo?: string
  /** Which token found it: `ws:<workspace path>`, `saved:<id>`, `env` or `wrangler`. Never the token itself. */
  tokenRef: string
}

export type TokenSource = 'workspace' | 'saved' | 'env' | 'wrangler'
/** A token saved in the panel, as the panel sees it. */
export type SavedToken = { id: string; label: string }

export type ProjectContext = {
  target: Target | null
  branch: string | null
  /** Where the target came from: the setting, a wrangler config, a deploy workflow, or the Git remote. */
  source: 'setting' | 'wrangler' | 'workflow' | 'repo' | 'none'
  workspaceName?: string
  /** Any token to try: the workspace's env file, a saved one, the environment or wrangler. */
  hasToken: boolean
  /** The token the target was found with. */
  tokenSource?: TokenSource
  /** What that token is: account name(s) for a saved token, the file name for a workspace token. */
  tokenLabel?: string
  /** Tokens saved in the panel. */
  tokens: SavedToken[]
  /** The workspace env file holding a token, when there is one. */
  workspaceTokenFile?: string
  /** The last 4 characters of that token, to tell it apart. Never the whole token. */
  workspaceTokenHint?: string
  /** That token is already one of the saved tokens. */
  workspaceTokenSaved?: boolean
  error?: string
}

export type Status = 'queued' | 'building' | 'deploying' | 'success' | 'failure' | 'canceled' | 'skipped'

/** One row of the deployments or builds table. */
export type Deployment = {
  id: string
  shortId: string
  /** A Pages deployment, a Workers Builds build, or a Worker deployment (what traffic goes to). */
  kind: 'pages' | 'build' | 'worker'
  status: Status
  /** The current stage: queued, initialize, clone_repo, build, deploy (Pages) or the build phase. */
  stage: string | null
  environment: 'production' | 'preview' | null
  branch: string
  commit: string
  message: string
  author: string
  trigger: string
  createdAt: number
  endedAt: number | null
  /** The deployment's own preview address. */
  url: string | null
  dashboardUrl: string
  /** Serving production traffic right now. */
  live: boolean
  /** Worker deployments: the versions and the share of traffic each gets. */
  versions?: { id: string; percentage: number }[]
}

export type Stage = { name: string; status: string; startedAt: number | null; endedAt: number | null }

export type VersionInfo = { id: string; number: number | null; percentage: number; message: string; author: string; source: string; createdAt: number | null }

export type DeploymentDetail = {
  deployment: Deployment
  stages: Stage[]
  /** The build log's last lines, oldest first. Empty for Worker deployments. */
  log: string[]
  versions: VersionInfo[]
}

export type Result<T> = { ok: true; data: T } | { ok: false; error: string }

export function isActive(status: Status): boolean {
  return status === 'queued' || status === 'building' || status === 'deploying'
}

export function stateOf(status: Status): string {
  switch (status) {
    case 'success':
      return 'deployed'
    case 'failure':
      return 'failed'
    default:
      return status
  }
}

export function toneOf(status: Status): Tone {
  if (status === 'success') return 'success'
  if (status === 'failure') return 'danger'
  if (isActive(status)) return 'warning'
  return 'neutral'
}

export function glyphOf(status: Status): string {
  switch (status) {
    case 'success':
      return '✓'
    case 'failure':
      return '✗'
    case 'building':
    case 'deploying':
      return '●'
    case 'queued':
      return '○'
    case 'canceled':
      return '⊘'
    case 'skipped':
      return '–'
  }
}

export function stageLabel(stage: string | null): string {
  if (!stage) return ''
  return stage.replace(/_/g, ' ')
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '—'
  const s = Math.round(seconds)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  if (m < 60) return rem ? `${m}m ${rem}s` : `${m}m`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

export function spanSeconds(start: number | null, end: number | null): number | null {
  if (!start || !end) return null
  return Math.max(0, (end - start) / 1000)
}

/** `owner/repo` from a GitHub or GitLab remote URL (the hosts Pages and Workers Builds connect to). */
export function repoFromRemote(url: string): string | null {
  const t = url.trim()
  const m =
    /^(?:git@|ssh:\/\/git@)(?:github\.com|gitlab\.com)[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(t) ??
    /^(?:https?|git):\/\/(?:[^@/\s]+@)?(?:github\.com|gitlab\.com)\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(t)
  return m ? `${m[1]}/${m[2]}` : null
}

/** The project setting: `pages/name`, `worker/name` (or `workers/`), or a bare name to look up as either. */
export function parseProjectSetting(value: string): { kind: 'pages' | 'worker' | null; name: string } | null {
  const v = value.trim()
  if (!v) return null
  const m = /^(?:(pages|workers?)[/:])?([A-Za-z0-9][A-Za-z0-9_-]{0,62})$/i.exec(v)
  if (!m) return null
  const kind = m[1] ? (m[1].toLowerCase() === 'pages' ? 'pages' : 'worker') : null
  return { kind, name: m[2] }
}

export type Health = {
  key: string
  total: number
  succeeded: number
  failed: number
  /** 0–100 over finished runs, or null when none finished. */
  successRate: number | null
  medianSeconds: number | null
  p95Seconds: number | null
  perDay: number | null
  /** Newest first, at most 12. */
  recent: { id: string; status: Status }[]
}

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[i]
}

/** Pass rate, durations and cadence per environment, from the deployments we already have. */
export function healthOf(list: Deployment[]): Health[] {
  const groups = new Map<string, Deployment[]>()
  for (const d of list) {
    const key = d.environment ?? 'all'
    groups.set(key, [...(groups.get(key) ?? []), d])
  }
  const order = ['production', 'preview', 'all']
  return [...groups.entries()]
    .sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
    .map(([key, items]) => {
      const sorted = [...items].sort((a, b) => b.createdAt - a.createdAt)
      const finished = sorted.filter((d) => d.status === 'success' || d.status === 'failure')
      const succeeded = finished.filter((d) => d.status === 'success').length
      const durations = sorted
        .filter((d) => d.status === 'success')
        .map((d) => spanSeconds(d.createdAt, d.endedAt))
        .filter((s): s is number => s !== null)
        .sort((a, b) => a - b)
      const spanDays = sorted.length > 1 ? (sorted[0].createdAt - sorted[sorted.length - 1].createdAt) / 86_400_000 : 0
      return {
        key,
        total: sorted.length,
        succeeded,
        failed: finished.length - succeeded,
        successRate: finished.length ? Math.round((succeeded / finished.length) * 100) : null,
        medianSeconds: percentile(durations, 50),
        p95Seconds: percentile(durations, 95),
        perDay: spanDays >= 1 ? sorted.length / spanDays : null,
        recent: sorted.slice(0, 12).map((d) => ({ id: d.id, status: d.status }))
      }
    })
}
