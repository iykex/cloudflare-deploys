// Sample data the worker serves when storage holds `fixture: true` (Pages) or `fixture: 'worker'`
// (for `orca plugin check` and screenshots).
import type { Deployment, DeploymentDetail, ProjectContext, Stage, Status, Target } from './model'

const NOW = Date.UTC(2026, 11, 18, 15, 0, 0)
const min = 60_000
const ACC = '0123456789abcdef0123456789abcdef'

export const fixturePages: Target = {
  kind: 'pages',
  name: 'acme-site',
  accountId: ACC,
  accountName: 'Acme',
  url: 'https://acme.dev',
  productionBranch: 'main',
  repo: 'acme/site',
  tokenRef: 'saved:t1'
}

export const fixtureWorker: Target = {
  kind: 'worker',
  name: 'acme-api',
  accountId: ACC,
  accountName: 'Acme',
  tag: 'f00dfeed',
  url: 'https://acme-api.acme.workers.dev',
  productionBranch: 'main',
  tokenRef: 'ws:/work/api'
}

export function fixtureContext(kind: 'pages' | 'worker'): ProjectContext {
  return {
    target: kind === 'pages' ? fixturePages : fixtureWorker,
    branch: 'main',
    source: 'wrangler',
    workspaceName: kind === 'pages' ? 'site' : 'api',
    hasToken: true,
    tokens: [{ id: 't1', label: 'Acme' }],
    tokenSource: kind === 'pages' ? 'saved' : 'workspace',
    tokenLabel: kind === 'pages' ? 'Acme' : '.env.local',
    ...(kind === 'worker' ? { workspaceTokenFile: '.env.local', workspaceTokenHint: 'x9Qa', workspaceTokenSaved: false } : {})
  }
}

const subjects = ['Fix hero image on mobile', 'Bump astro to 5.4', 'Add pricing page', 'Tune cache headers']

function pages(i: number, status: Status, stage: string, branch: string, ageMin: number, durMin: number, live = false): Deployment {
  const id = `d${i}a1b2c3-0000-4000-8000-00000000000${i}`
  const createdAt = NOW - ageMin * min
  return {
    id,
    shortId: id.slice(0, 8),
    kind: 'pages',
    status,
    stage,
    environment: branch === 'main' ? 'production' : 'preview',
    branch,
    commit: `9c1e${i}f07ab3d`,
    message: subjects[i % 4],
    author: '',
    trigger: 'github:push',
    createdAt,
    endedAt: durMin ? createdAt + durMin * min : null,
    url: `https://${id.slice(0, 8)}.acme-site.pages.dev`,
    dashboardUrl: `https://dash.cloudflare.com/${ACC}/pages/view/acme-site/${id}`,
    live
  }
}

export const fixturePagesDeployments: Deployment[] = [
  pages(0, 'building', 'build', 'main', 1, 0),
  pages(1, 'failure', 'build', 'feature/pricing', 35, 2),
  pages(2, 'success', 'deploy', 'main', 90, 2, true),
  pages(3, 'success', 'deploy', 'feature/pricing', 180, 2),
  pages(4, 'success', 'deploy', 'main', 1440, 3),
  pages(5, 'canceled', 'build', 'main', 1500, 1),
  pages(6, 'success', 'deploy', 'main', 2900, 2),
  pages(7, 'success', 'deploy', 'main', 4300, 3)
]

function build(i: number, status: Status, branch: string, ageMin: number, durMin: number): Deployment {
  const id = `b${i}c0ffee-0000-4000-8000-00000000000${i}`
  const createdAt = NOW - ageMin * min
  return {
    id,
    shortId: id.slice(0, 8),
    kind: 'build',
    status,
    stage: status === 'building' ? 'running' : 'stopped',
    environment: branch === 'main' ? 'production' : 'preview',
    branch,
    commit: `7ab2${i}e19cc0d`,
    message: ['Add rate limiting', 'Cache KV reads', 'Fix CORS preflight', 'Upgrade wrangler'][i % 4],
    author: 'octocat',
    trigger: 'push_event',
    createdAt,
    endedAt: durMin ? createdAt + durMin * min : null,
    url: null,
    dashboardUrl: `https://dash.cloudflare.com/${ACC}/workers/services/view/acme-api/production/builds/${id}`,
    live: false
  }
}

export const fixtureBuilds: Deployment[] = [
  build(0, 'success', 'main', 20, 1),
  build(1, 'failure', 'feature/rate-limit', 60, 1),
  build(2, 'success', 'main', 300, 1),
  build(3, 'success', 'main', 1600, 2)
]

function workerDeploy(i: number, ageMin: number, message: string, versions: { id: string; percentage: number }[], live = false): Deployment {
  const id = `e${i}d5e6f7-0000-4000-8000-00000000000${i}`
  const createdAt = NOW - ageMin * min
  return {
    id,
    shortId: id.slice(0, 8),
    kind: 'worker',
    status: 'success',
    stage: null,
    environment: 'production',
    branch: '',
    commit: '',
    message,
    author: 'dev@acme.dev',
    trigger: i === 1 ? 'rollback' : 'deployment',
    createdAt,
    endedAt: createdAt,
    url: fixtureWorker.url ?? null,
    dashboardUrl: `https://dash.cloudflare.com/${ACC}/workers/services/view/acme-api/production/deployments`,
    live,
    versions
  }
}

export const fixtureWorkerDeployments: Deployment[] = [
  workerDeploy(0, 19, 'Add rate limiting', [{ id: 'v-42-aaaa', percentage: 100 }], true),
  workerDeploy(1, 240, 'Gradual: 90% / 10%', [{ id: 'v-41-bbbb', percentage: 90 }, { id: 'v-42-aaaa', percentage: 10 }]),
  workerDeploy(2, 299, 'Cache KV reads', [{ id: 'v-41-bbbb', percentage: 100 }]),
  workerDeploy(3, 1598, 'Upgrade wrangler', [{ id: 'v-40-cccc', percentage: 100 }])
]

const LOG = [
  'Cloning repository...',
  'From https://github.com/acme/site',
  ' * branch            9c1e1f07ab3d -> FETCH_HEAD',
  'HEAD is now at 9c1e1f0 Add pricing page',
  'Success: Finished cloning repository files',
  'Detected the following tools from environment: npm@10.8.2, nodejs@22.11.0',
  'Installing project dependencies: npm clean-install --progress=false',
  'added 412 packages in 9s',
  'Executing user command: npm run build',
  '> astro build',
  '12:04:31 [build] output: "static"',
  '12:04:33 [vite] ✗ Build failed in 1.92s',
  'src/pages/pricing.astro:14:9 Expected "}" but found ")"',
  'Failed: build command exited with code: 1',
  'Failed: error occurred while running build command'
]

export function fixtureDetail(kind: Deployment['kind'], id: string): DeploymentDetail {
  const list = kind === 'pages' ? fixturePagesDeployments : kind === 'build' ? fixtureBuilds : fixtureWorkerDeployments
  const deployment = list.find((d) => d.id === id) ?? list[0]
  if (kind === 'worker')
    return {
      deployment,
      stages: [],
      log: [],
      versions: (deployment.versions ?? []).map((v, n) => ({
        id: v.id,
        number: Number(v.id.split('-')[1]) || null,
        percentage: v.percentage,
        message: deployment.message,
        author: 'dev@acme.dev',
        source: n ? 'wrangler' : 'workers_builds',
        createdAt: deployment.createdAt - 60_000
      }))
    }
  const t0 = deployment.createdAt
  const failedAtBuild = deployment.status === 'failure'
  const running = deployment.status === 'building'
  const s = (name: string, startMin: number, durMin: number, status: string): Stage => ({
    name,
    status,
    startedAt: status === 'idle' ? null : t0 + startMin * min,
    endedAt: status === 'success' || status === 'failure' ? t0 + (startMin + durMin) * min : null
  })
  const stages: Stage[] =
    kind === 'build'
      ? [s('queued', 0, 0.05, 'success'), s('initialize', 0.05, 0.2, 'success'), s('build & deploy', 0.25, 0.75, failedAtBuild ? 'failure' : running ? 'active' : 'success')]
      : [
          s('queued', 0, 0.1, 'success'),
          s('initialize', 0.1, 0.2, 'success'),
          s('clone_repo', 0.3, 0.1, 'success'),
          s('build', 0.4, 1.2, failedAtBuild ? 'failure' : running ? 'active' : 'success'),
          s('deploy', 1.6, 0.4, failedAtBuild || running ? 'idle' : 'success')
        ]
  return { deployment, stages, log: failedAtBuild ? LOG : LOG.slice(0, 11).concat(running ? [] : ['Success: Assets published!', 'Success: Your site was deployed!']), versions: [] }
}
