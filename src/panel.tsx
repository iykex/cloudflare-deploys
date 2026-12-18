// Cloudflare deploys for the focused workspace: Pages deployments or a Worker's deployments and
// builds, their health, and one deployment's stages and build log with retry and rollback.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  Link,
  on,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  set,
  shell,
  Skeleton,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  type PanelContext,
  type TableRow
} from 'orca'
import type { Deployment, DeploymentDetail, ProjectContext, Stage, Target } from './model'
import { formatDuration, glyphOf, healthOf, isActive, spanSeconds, stageLabel, stateOf, toneOf } from './model'

type Loadable<T> = { state: 'idle' | 'loading' } | { state: 'ok'; data: T } | { state: 'error'; error: string }

const TOKEN_URL = 'https://dash.cloudflare.com/profile/api-tokens'

const context = atom<ProjectContext | null>(null)
const deployments = atom<Loadable<Deployment[]>>({ state: 'idle' })
const builds = atom<Loadable<Deployment[]>>({ state: 'idle' })
const detail = atom<Loadable<DeploymentDetail>>({ state: 'idle' })
const selected = atom<{ kind: Deployment['kind']; id: string } | null>(null)
const busy = atom<string | null>(null)
const confirming = atom<string | null>(null)
const notice = atom<{ tone: 'success' | 'danger'; text: string } | null>(null)
const tokenDraft = atom('')
const tokenError = atom<string | null>(null)
const editingToken = atom(false)

const tab = atom('tab', 'deployments', { persist: 'plugin' })
const branchOnly = atom('branchOnly', false, { persist: 'plugin' })

const fail = (e: Error) => ({ ok: false as const, error: e.message })
const sameTarget = (a: Target | null | undefined, b: Target | null | undefined) =>
  Boolean(a && b && a.accountId === b.accountId && a.kind === b.kind && a.name === b.name)

// ---- data -------------------------------------------------------------------------------------

async function loadContext(): Promise<void> {
  const ctx = await plugin.request('cf.context', undefined, { timeoutMs: 60_000 }).catch(
    (e: Error): ProjectContext => ({ target: null, branch: null, source: 'none', hasToken: false, tokens: [], error: e.message })
  )
  const before = read(context)
  set(context, ctx)
  if (!sameTarget(before?.target, ctx.target)) {
    set(selected, null)
    set(builds, { state: 'idle' })
  }
  if (ctx.target && ctx.hasToken) await Promise.all([loadDeployments(), loadBuilds()])
}

async function loadDeployments(quiet = false): Promise<void> {
  const target = read(context)?.target
  if (!target) return
  if (!quiet || read(deployments).state !== 'ok') set(deployments, { state: 'loading' })
  const answer = await plugin.request('cf.deployments', { target }, { timeoutMs: 60_000 }).catch(fail)
  if (!sameTarget(read(context)?.target, target)) return
  set(deployments, answer.ok ? { state: 'ok', data: answer.data } : { state: 'error', error: answer.error })
}

async function loadBuilds(quiet = false): Promise<void> {
  const target = read(context)?.target
  if (!target || target.kind !== 'worker') return
  if (!quiet || read(builds).state !== 'ok') set(builds, { state: 'loading' })
  const answer = await plugin.request('cf.builds', { target }, { timeoutMs: 60_000 }).catch(fail)
  if (!sameTarget(read(context)?.target, target)) return
  set(builds, answer.ok ? { state: 'ok', data: answer.data } : { state: 'error', error: answer.error })
}

async function loadDetail(kind: Deployment['kind'], id: string, quiet = false): Promise<void> {
  const target = read(context)?.target
  if (!target) return
  if (!quiet) set(detail, { state: 'loading' })
  const answer = await plugin.request('cf.detail', { target, kind, id }, { timeoutMs: 60_000 }).catch(fail)
  if (read(selected)?.id !== id) return
  set(detail, answer.ok ? { state: 'ok', data: answer.data } : { state: 'error', error: answer.error })
}

function openDeployment(kind: Deployment['kind'], id: string): void {
  set(selected, { kind, id })
  set(notice, null)
  set(confirming, null)
  void loadDetail(kind, id)
}

function refreshAll(): void {
  const sel = read(selected)
  if (sel) void loadDetail(sel.kind, sel.id)
  void loadContext()
}

async function saveToken(): Promise<void> {
  set(busy, 'token')
  set(tokenError, null)
  const answer = await plugin.request('cf.addToken', { token: read(tokenDraft) }).catch(fail)
  set(busy, null)
  if (!answer.ok) {
    set(tokenError, answer.error)
    return
  }
  set(tokenDraft, '')
  set(editingToken, false)
  await loadContext()
}

/** Copies the workspace's env-file token into the saved tokens (in the worker: the panel never sees it). */
async function saveWorkspaceToken(): Promise<void> {
  set(busy, 'wsToken')
  set(tokenError, null)
  const answer = await plugin.request('cf.saveWorkspaceToken').catch(fail)
  set(busy, null)
  if (!answer.ok) set(tokenError, answer.error)
  await loadContext()
}

async function removeToken(id: string): Promise<void> {
  await plugin.request('cf.removeToken', { id }).catch(fail)
  await loadContext()
}

async function act(d: Deployment, action: 'retry' | 'rollback'): Promise<void> {
  const target = read(context)?.target
  if (!target) return
  set(confirming, null)
  set(busy, action)
  const answer = await plugin.request('cf.action', { target, kind: d.kind, id: d.id, action }).catch(fail)
  set(busy, null)
  const verb = action === 'retry' ? 'Retry started — a new deployment is on its way' : `Rolled production back to ${d.shortId}`
  set(notice, answer.ok ? { tone: 'success', text: `${verb}.` } : { tone: 'danger', text: answer.error })
  if (answer.ok) {
    void loadDetail(d.kind, d.id, true)
    void loadDeployments(true)
  }
}

function openUrl(url: string): void {
  void shell.openExternal(url).catch(() => {})
}

function dashboardUrl(t: Target): string {
  return t.kind === 'pages'
    ? `https://dash.cloudflare.com/${t.accountId}/pages/view/${encodeURIComponent(t.name)}`
    : `https://dash.cloudflare.com/${t.accountId}/workers/services/view/${encodeURIComponent(t.name)}/production`
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('cf.changed', (payload) => {
      if (payload.name !== read(context)?.target?.name) return
      void loadDeployments(true)
      void loadBuilds(true)
      const sel = read(selected)
      if (sel) void loadDetail(sel.kind, sel.id, true)
    }),
    plugin.on('cf.tokenChanged', () => void loadContext()),
    on('workspace.changed', () => void loadContext())
  )
  void loadContext()
}

// ---- views ------------------------------------------------------------------------------------

const SOURCE_TEXT: Record<string, string> = {
  workspace: 'the workspace’s token',
  saved: 'the saved token',
  env: 'Orca’s environment',
  wrangler: 'your wrangler login'
}

function TokenSetup() {
  const ctx = read(context)
  const err = read(tokenError)
  const tokens = ctx?.tokens ?? []
  const first = !ctx?.hasToken
  return (
    <Card
      title={first ? 'Connect Cloudflare' : 'Cloudflare tokens'}
      description="Each Cloudflare account needs its own API token. For each workspace the panel tries the project’s own env files first (.env.local, .dev.vars, .env, github-secrets.env and similar), then each token saved here, and uses the first one that finds the project."
    >
      <Stack gap="sm">
        {ctx?.workspaceTokenFile && (
          <Stack gap="xs">
            <Text size="sm" weight="medium">
              This workspace’s token
            </Text>
            <Row justify="between" align="center" gap="sm">
              <Stack gap="none">
                <Text size="sm" truncate>
                  <Code>{`••••${ctx.workspaceTokenHint ?? ''}`}</Code> from <Code>{ctx.workspaceTokenFile}</Code>
                </Text>
                <Text size="xs" muted>
                  {ctx.tokenSource === 'workspace'
                    ? `In use for ${ctx.target?.name ?? 'this project'}.`
                    : ctx.target
                      ? 'Found, but another token found this project first.'
                      : 'Found, but it couldn’t find this project.'}
                  {ctx.workspaceTokenSaved ? ' Also saved below.' : ''}
                </Text>
              </Stack>
              {!ctx.workspaceTokenSaved && (
                <Button size="sm" variant="outline" icon="add" disabled={read(busy) === 'wsToken'} onPress={saveWorkspaceToken}>
                  {read(busy) === 'wsToken' ? 'Checking…' : 'Save to Orca'}
                </Button>
              )}
            </Row>
          </Stack>
        )}
        {tokens.length > 0 && (
          <Stack gap="xs">
            <Text size="sm" weight="medium">
              Saved tokens
            </Text>
            {tokens.map((t) => (
              <Row justify="between" align="center" gap="sm">
                <Text size="sm" truncate>
                  {t.label}
                  {ctx?.target?.tokenRef === `saved:${t.id}` ? ' · in use here' : ''}
                </Text>
                <IconButton icon="delete" label={`Remove ${t.label}`} tooltip="Remove" variant="ghost" tone="danger" onPress={() => removeToken(t.id)} />
              </Row>
            ))}
          </Stack>
        )}
        <Text size="sm">
          Create one at <Link onPress={() => openUrl(TOKEN_URL)}>Cloudflare → My Profile → API Tokens</Link> with{' '}
          <Code>Cloudflare Pages: Edit</Code>, <Code>Workers Scripts: Edit</Code>, <Code>Workers CI: Read</Code> and{' '}
          <Code>Account Settings: Read</Code>. Tokens are kept in Orca's encrypted secrets.
        </Text>
        <Input
          label="API token"
          type="password"
          placeholder={tokens.length ? 'Add a token for another account' : 'Paste a Cloudflare API token'}
          value={read(tokenDraft)}
          invalid={Boolean(err)}
          onChange={(v) => set(tokenDraft, v)}
          onSubmit={() => void saveToken()}
        />
        {err && (
          <Text tone="danger" size="sm">
            {err}
          </Text>
        )}
        <Row gap="xs">
          <Button icon="add" disabled={!read(tokenDraft).trim() || read(busy) === 'token'} onPress={saveToken}>
            {read(busy) === 'token' ? 'Checking…' : 'Add token'}
          </Button>
          {!first && (
            <Button variant="ghost" onPress={() => set(editingToken, false)}>
              Done
            </Button>
          )}
        </Row>
        {first && (
          <Text muted size="xs">
            <Code>CLOUDFLARE_API_TOKEN</Code> in the project’s <Code>.env.local</Code>, in Orca's environment, or a current{' '}
            <Code>wrangler login</Code> also work.
          </Text>
        )}
      </Stack>
    </Card>
  )
}

function visible(list: Deployment[]): Deployment[] {
  const branch = read(context)?.branch
  return read(branchOnly) && branch ? list.filter((d) => d.branch === branch) : list
}

function Summary({ list }: { list: Deployment[] }) {
  const n = (f: (d: Deployment) => boolean) => list.filter(f).length
  const ok = n((d) => d.status === 'success')
  const bad = n((d) => d.status === 'failure')
  const active = n((d) => isActive(d.status))
  return (
    <Row gap="xs" wrap>
      <Badge tone={ok ? 'success' : 'neutral'}>{ok} deployed</Badge>
      <Badge tone={bad ? 'danger' : 'neutral'}>{bad} failed</Badge>
      <Badge tone={active ? 'warning' : 'neutral'}>{active} in progress</Badge>
    </Row>
  )
}

function rowsOf(list: Deployment[]): TableRow[] {
  return list.map((d) => ({
    key: `${d.kind}:${d.id}`,
    cells: {
      state: `${glyphOf(d.status)} ${isActive(d.status) && d.stage ? stageLabel(d.stage) : stateOf(d.status)}`,
      env: d.live ? '● live' : d.environment ?? '',
      branch: d.branch || (d.versions?.length ? d.versions.map((v) => `${v.id.slice(0, 8)}${d.versions!.length > 1 ? ` ${v.percentage}%` : ''}`).join(', ') : '—'),
      message: d.message || d.trigger || d.shortId,
      when: { type: 'relative', at: d.createdAt, format: 'short' },
      took: d.kind === 'worker' ? '—' : d.endedAt ? formatDuration(spanSeconds(d.createdAt, d.endedAt)) : isActive(d.status) ? { type: 'relative', at: d.createdAt, format: 'duration' } : '—'
    }
  }))
}

function DeploymentTable({ label, data, emptyText, footer }: { label: string; data: Loadable<Deployment[]>; emptyText: string; footer: string }) {
  if (data.state === 'error')
    return (
      <Callout tone="danger" title={`Couldn't load ${label.toLowerCase()}`} icon="error">
        <Text>{data.error}</Text>
      </Callout>
    )
  const list = data.state === 'ok' ? visible(data.data) : []
  const isWorker = list[0]?.kind === 'worker'
  const open = (key: string) => {
    const i = key.indexOf(':')
    openDeployment(key.slice(0, i) as Deployment['kind'], key.slice(i + 1))
  }
  return (
    <Stack gap="sm">
      {data.state === 'ok' && list.length > 0 && !isWorker && <Summary list={list} />}
      <Table
        label={label}
        columns={[
          { key: 'state', label: 'Status', width: 'sm' },
          { key: 'env', label: 'Env', width: 'sm', hideBelow: 'sm' },
          { key: 'message', label: isWorker ? 'Message' : 'Commit', minWidth: 'sm' },
          { key: 'branch', label: isWorker ? 'Versions' : 'Branch', hideBelow: 'md' },
          { key: 'when', label: 'When', width: 'sm', align: 'end' },
          { key: 'took', label: 'Took', width: 'xs', align: 'end', hideBelow: 'sm' }
        ]}
        rows={rowsOf(list)}
        loading={data.state === 'loading' || data.state === 'idle'}
        emptyText={emptyText}
        maxHeight="lg"
        selectionMode="single"
        onSelectionChange={({ keys }) => keys[0] && open(keys[0])}
        onRowAction={({ key }) => open(key)}
      />
      <Text muted size="xs">
        {footer}
      </Text>
    </Stack>
  )
}

function HealthTab() {
  const ctx = read(context)
  const isWorker = ctx?.target?.kind === 'worker'
  const b = read(builds)
  const useBuilds = isWorker && b.state === 'ok' && b.data.length > 0
  const data = useBuilds ? b : read(deployments)
  if (data.state === 'error')
    return (
      <Callout tone="danger" title="Couldn't load deployments" icon="error">
        <Text>{data.error}</Text>
      </Callout>
    )
  if (data.state !== 'ok') return <Skeleton shape="block" lines={4} label="Loading deployments" />
  const groups = healthOf(visible(data.data))
  if (!groups.length) return <EmptyState icon="bar-chart-3" title="No deployments yet" description="Health appears once this project has deployed." />
  const deploysOnly = isWorker && !useBuilds
  return (
    <Stack gap="sm">
      <Text muted size="xs">
        From the last {data.data.length} {useBuilds ? 'builds' : 'deployments'}
        {read(branchOnly) && ctx?.branch ? ` on ${ctx.branch}` : ''}.
        {deploysOnly ? ' Connect the Worker to Git (Workers Builds) to see build pass rates.' : ''}
      </Text>
      {groups.map((g) => (
        <Card title={g.key === 'all' ? (useBuilds ? 'Builds' : 'Deployments') : g.key === 'production' ? 'Production' : 'Preview'}>
          <Stack gap="sm">
            {!deploysOnly && (
              <Row gap="xs" wrap align="center">
                <Badge tone={g.successRate === null ? 'neutral' : g.successRate >= 90 ? 'success' : g.successRate >= 70 ? 'warning' : 'danger'}>
                  {g.successRate === null ? 'no data' : `${g.successRate}% pass`}
                </Badge>
                <Text muted size="xs">
                  {g.total} runs · {g.failed} failed
                </Text>
              </Row>
            )}
            {!deploysOnly && g.successRate !== null && <Progress label={`${g.key} success rate`} labelHidden value={g.successRate} />}
            <KeyValue
              items={
                deploysOnly
                  ? [
                      { label: 'Deployments', value: g.total },
                      { label: 'Per day', value: g.perDay === null ? '—' : g.perDay.toFixed(1) }
                    ]
                  : [
                      { label: 'Median', value: formatDuration(g.medianSeconds) },
                      { label: 'p95', value: formatDuration(g.p95Seconds) },
                      { label: 'Per day', value: g.perDay === null ? '—' : g.perDay.toFixed(1) }
                    ]
              }
            />
            {!deploysOnly && (
              <Row gap="xs" wrap>
                {[...g.recent].reverse().map((r) => (
                  <Badge tone={toneOf(r.status)}>{glyphOf(r.status)}</Badge>
                ))}
              </Row>
            )}
          </Stack>
        </Card>
      ))}
    </Stack>
  )
}

/** A Gantt-style bar per stage: where it started and how long it ran. */
function Stages({ stages }: { stages: Stage[] }) {
  const timed = stages.filter((s) => s.startedAt)
  if (!timed.length) return <Text muted size="xs">Nothing has started yet.</Text>
  const now = Date.now()
  const start = Math.min(...timed.map((s) => s.startedAt as number))
  const end = Math.max(...timed.map((s) => s.endedAt ?? now))
  const span = Math.max(end - start, 1)
  const tone = (st: string) => (st === 'success' ? 'success' : st === 'failure' ? 'danger' : st === 'active' ? 'warning' : 'accent')
  return (
    <Stack gap="xs">
      {stages.map((s) => {
        const startedAt = s.startedAt
        const offset = startedAt ? Math.min(((startedAt - start) / span) * 100, 98.5) : 0
        const width = startedAt ? Math.min(Math.max((((s.endedAt ?? now) - startedAt) / span) * 100, 1.5), 100 - offset) : 0
        return (
          <Stack gap="none">
            <Row justify="between" gap="sm">
              <Text size="xs" truncate muted={!startedAt}>
                {s.status === 'success' ? '✓' : s.status === 'failure' ? '✗' : s.status === 'active' ? '●' : '○'} {stageLabel(s.name)}
              </Text>
              <Text size="xs" muted>
                {s.endedAt ? formatDuration(spanSeconds(s.startedAt, s.endedAt)) : s.status === 'active' ? 'running' : s.status === 'idle' ? '' : s.status}
              </Text>
            </Row>
            <Box direction="row" width="100%" height={6} radius="full" background="muted">
              {offset > 0 && <Box width={`${offset}%`} height={6} />}
              {width > 0 && <Box width={`${width}%`} height={6} radius="full" background={tone(s.status)} />}
            </Box>
          </Stack>
        )
      })}
      <Row justify="between">
        <Text size="xs" muted>
          0s
        </Text>
        <Text size="xs" muted>
          {formatDuration(span / 1000)}
        </Text>
      </Row>
    </Stack>
  )
}

function DetailView() {
  const data = read(detail)
  const target = read(context)?.target
  const back = (
    <IconButton
      icon="collapse"
      label="Back to deployments"
      tooltip="Back to deployments"
      variant="ghost"
      onPress={() => {
        set(selected, null)
        set(detail, { state: 'idle' })
        set(notice, null)
        set(confirming, null)
      }}
    />
  )
  if (data.state === 'error')
    return (
      <Stack gap="sm">
        <Row>{back}</Row>
        <Callout tone="danger" title="Couldn't load the deployment" icon="error">
          <Text>{data.error}</Text>
        </Callout>
      </Stack>
    )
  if (data.state !== 'ok' || !target)
    return (
      <Stack gap="sm">
        <Row>{back}</Row>
        <Skeleton shape="block" lines={6} label="Loading deployment" />
      </Stack>
    )
  const { deployment: d, stages, log, versions } = data.data
  const active = isActive(d.status)
  const msg = read(notice)
  const working = read(busy) !== null
  // Cloudflare can only retry Git builds; direct uploads (wrangler pages deploy from CI) have nothing to rebuild.
  const canRetry = d.kind === 'pages' && !active && d.trigger !== 'direct upload'
  const canRollback = !d.live && d.status === 'success' && d.environment === 'production' && (d.kind === 'pages' || d.kind === 'worker')
  const title = d.kind === 'build' ? 'Build' : d.kind === 'worker' ? 'Deployment' : d.environment === 'production' ? 'Production deployment' : 'Preview deployment'
  return (
    <Stack gap="md">
      <Row gap="xs" align="center" wrap>
        {back}
        <Heading level={2}>{title}</Heading>
        <Badge tone={toneOf(d.status)}>
          {glyphOf(d.status)} {stateOf(d.status)}
        </Badge>
        {d.live && <Badge tone="success">live</Badge>}
      </Row>
      <Text weight="medium">{d.message || d.shortId}</Text>
      {msg && (
        <Callout tone={msg.tone} icon={msg.tone === 'success' ? 'check' : 'error'}>
          <Text>{msg.text}</Text>
        </Callout>
      )}
      {read(confirming) === d.id && (
        <Callout tone="warning" icon="warning" title={`Roll production back to ${d.shortId}?`}>
          <Stack gap="sm">
            <Text size="sm">
              {d.kind === 'worker'
                ? `${target.name} will serve ${d.versions?.length === 1 ? 'this version' : 'these versions'} to all production traffic right away.`
                : `${target.url ?? target.name} will serve this deployment right away.`}
            </Text>
            <Row gap="xs">
              <Button size="sm" tone="danger" icon="refresh" disabled={working} onPress={() => act(d, 'rollback')}>
                Roll back
              </Button>
              <Button size="sm" variant="ghost" onPress={() => set(confirming, null)}>
                Cancel
              </Button>
            </Row>
          </Stack>
        </Callout>
      )}
      <Row gap="xs" wrap>
        {d.url && d.status === 'success' && (
          <Button size="sm" icon="globe" variant="outline" onPress={() => openUrl(d.url as string)}>
            Visit
          </Button>
        )}
        <Button size="sm" icon="open-external" variant="outline" onPress={() => openUrl(d.dashboardUrl)}>
          Open in Cloudflare
        </Button>
        {canRetry && (
          <Button size="sm" icon="refresh" tone={d.status === 'failure' ? 'danger' : undefined} variant={d.status === 'failure' ? undefined : 'ghost'} disabled={working} onPress={() => act(d, 'retry')}>
            {read(busy) === 'retry' ? 'Retrying…' : 'Retry'}
          </Button>
        )}
        {canRollback && (
          <Button size="sm" icon="refresh" variant="ghost" tone="danger" disabled={working} onPress={() => set(confirming, d.id)}>
            {read(busy) === 'rollback' ? 'Rolling back…' : 'Roll back to this'}
          </Button>
        )}
      </Row>
      <KeyValue
        items={[
          ...(d.branch ? [{ label: 'Branch', value: d.branch, code: true }] : []),
          ...(d.commit ? [{ label: 'Commit', value: d.commit.slice(0, 7), code: true }] : []),
          { label: 'ID', value: d.shortId, code: true },
          ...(d.trigger || d.author ? [{ label: 'Trigger', value: [d.trigger, d.author].filter(Boolean).join(' · ') }] : []),
          ...(d.kind !== 'worker'
            ? [{ label: 'Duration', value: d.endedAt ? formatDuration(spanSeconds(d.createdAt, d.endedAt)) : active ? 'running' : '—' }]
            : []),
          ...(d.url ? [{ label: 'URL', value: d.url }] : [])
        ]}
      />
      <Text muted size="xs">
        Created <RelativeTime at={d.createdAt} />
      </Text>
      {versions.length > 0 && (
        <Stack gap="sm">
          <Heading level={3}>Versions</Heading>
          <Table
            label="Versions"
            columns={[
              { key: 'share', label: 'Traffic', width: 'xs' },
              { key: 'version', label: 'Version', width: 'sm' },
              { key: 'message', label: 'Message', minWidth: 'sm' },
              { key: 'source', label: 'Source', hideBelow: 'md' },
              { key: 'when', label: 'Uploaded', width: 'sm', align: 'end' }
            ]}
            rows={versions.map((v) => ({
              key: v.id,
              cells: {
                share: `${v.percentage}%`,
                version: v.number !== null ? `#${v.number} · ${v.id.slice(0, 8)}` : v.id.slice(0, 8),
                message: v.message || '—',
                source: [v.source, v.author].filter(Boolean).join(' · '),
                when: v.createdAt ? { type: 'relative', at: v.createdAt, format: 'short' } : '—'
              }
            }))}
            emptyText="No versions."
          />
        </Stack>
      )}
      {stages.length > 0 && (
        <Stack gap="sm">
          <Heading level={3}>Stages</Heading>
          <Stages stages={stages} />
        </Stack>
      )}
      {d.kind !== 'worker' && (
        <Stack gap="sm">
          <Heading level={3}>Build log</Heading>
          {log.length ? (
            <CodeView label="Build log" code={log.join('\n')} language="log" wrap maxHeight="lg" />
          ) : (
            <Text muted size="xs">
              {active ? 'No output yet.' : 'No build log (direct uploads have none).'}
            </Text>
          )}
        </Stack>
      )}
    </Stack>
  )
}

function Lists() {
  const ctx = read(context) as ProjectContext
  const t = ctx.target as Target
  const b = read(builds)
  const hasBuilds = t.kind === 'worker' && b.state === 'ok' && b.data.length > 0
  const branchMsg = ctx.branch && read(branchOnly) ? ` on ${ctx.branch}` : ''
  return (
    <Stack gap="sm">
      {(t.kind === 'pages' || hasBuilds) && (
        <Switch
          label={ctx.branch ? `Only ${ctx.branch}` : 'Current branch only'}
          checked={read(branchOnly)}
          disabled={!ctx.branch}
          onChange={(v) => set(branchOnly, v)}
        />
      )}
      <Tabs label="View" value={read(tab)} onChange={(v) => set(tab, v)}>
        <Tab value="deployments" label="Deployments" icon="rocket">
          <DeploymentTable
            label="Deployments"
            data={read(deployments)}
            emptyText={`No deployments${t.kind === 'pages' ? branchMsg : ''} yet.`}
            footer={
              t.kind === 'pages'
                ? 'The last 25 deployments. Select one for its stages and build log.'
                : 'What production traffic has been sent to, newest first. Select one to see its versions or roll back.'
            }
          />
        </Tab>
        {t.kind === 'worker' && (
          <Tab value="builds" label="Builds" icon="hammer">
            {b.state === 'ok' && !b.data.length ? (
              <EmptyState icon="hammer" title="No Workers Builds" description="This Worker isn't connected to a Git repository, or the token lacks Workers CI access." />
            ) : (
              <DeploymentTable label="Builds" data={b} emptyText={`No builds${branchMsg}.`} footer="Workers Builds from the connected repository. Select one for its build log." />
            )}
          </Tab>
        )}
        <Tab value="health" label="Health" icon="bar-chart-3">
          <HealthTab />
        </Tab>
      </Tabs>
    </Stack>
  )
}

export default function Panel() {
  const ctx = read(context)
  const t = ctx?.target
  const body =
    ctx === null ? (
      <Skeleton shape="text" lines={3} label="Finding the project" />
    ) : !ctx.hasToken || read(editingToken) ? (
      <TokenSetup />
    ) : !t ? (
      <Stack gap="sm">
        <EmptyState icon="cloud" title="No Cloudflare project" description={ctx.error ?? 'Focus a workspace with a wrangler config or a repository connected to Pages.'} />
        <Row justify="center">
          <Button icon="add" variant="outline" onPress={() => set(editingToken, true)}>
            Add a token
          </Button>
        </Row>
      </Stack>
    ) : read(selected) !== null ? (
      <DetailView />
    ) : (
      <Lists />
    )
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Stack gap="none">
          <Heading level={2}>Cloudflare</Heading>
          {t ? (
            <Text muted size="xs" truncate>
              {t.kind === 'pages' ? 'Pages' : 'Worker'} <Code>{t.name}</Code>
              {ctx?.branch ? ` @ ${ctx.branch}` : ''}
            </Text>
          ) : null}
        </Stack>
        <Row gap="xs">
          <IconButton icon="refresh" label="Refresh" tooltip="Refresh" variant="ghost" disabled={!ctx} onPress={refreshAll} />
          <IconButton icon="globe" label="Visit site" tooltip={t?.url ? `Visit ${t.url}` : 'Visit site'} variant="ghost" disabled={!t?.url} onPress={() => t?.url && openUrl(t.url)} />
          <IconButton
            icon="open-external"
            label="Open in Cloudflare dashboard"
            tooltip="Open in Cloudflare dashboard"
            variant="ghost"
            disabled={!t}
            onPress={() => t && openUrl(dashboardUrl(t))}
          />
          <IconButton
            icon="settings"
            label="Cloudflare tokens"
            tooltip={ctx?.tokenSource ? `Tokens · using ${SOURCE_TEXT[ctx.tokenSource]}${ctx.tokenSource === 'workspace' || ctx.tokenSource === 'saved' ? ` (${ctx.tokenLabel})` : ''}` : 'Cloudflare tokens'}
            variant="ghost"
            disabled={!ctx}
            onPress={() => set(editingToken, true)}
          />
        </Row>
      </Row>
      {body}
    </Stack>
  )
}
