import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { fixtureBuilds, fixtureContext, fixtureDetail, fixturePagesDeployments, fixtureWorkerDeployments } from './fixtures'

const host = (kind: 'pages' | 'worker', hasToken = true) => {
  let token = hasToken
  const actions: string[] = []
  const h = mockHost({
    requests: {
      'cf.context': () => ({ ...fixtureContext(kind), hasToken: token, tokens: token ? [{ id: 't1', label: 'Acme' }] : [] }),
      'cf.addToken': ({ token: t }) => (t === 'good' ? ((token = true), { ok: true as const, data: { id: 't1', label: 'Acme' } }) : { ok: false as const, error: 'Cloudflare rejected the token (401).' }),
      'cf.removeToken': () => ({ ok: true as const, data: null }),
      'cf.saveWorkspaceToken': () => (actions.push('saveWorkspaceToken'), { ok: true as const, data: { id: 't2', label: 'Acme (from .env.local)' } }),
      'cf.deployments': () => ({ ok: true as const, data: kind === 'pages' ? fixturePagesDeployments : fixtureWorkerDeployments }),
      'cf.builds': () => ({ ok: true as const, data: kind === 'worker' ? fixtureBuilds : [] }),
      'cf.detail': ({ kind: k, id }) => ({ ok: true as const, data: fixtureDetail(k, id) }),
      'cf.action': ({ action, id }) => (actions.push(`${action}:${id}`), { ok: true as const, data: null })
    }
  })
  return { h, actions }
}

test('asks for a token, rejects a bad one, accepts a good one', async () => {
  const { h } = host('pages', false)
  const view = await mount(panel, { host: h })
  await view.type({ label: 'API token' }, 'bad')
  await view.press({ text: 'Add token' })
  assert.ok(view.find({ text: 'Cloudflare rejected the token (401).' }))
  await view.type({ label: 'API token' }, 'good', { replace: true })
  await view.press({ text: 'Add token' })
  assert.equal(view.rowsOf({ label: 'Deployments' }).length, fixturePagesDeployments.length)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('opens a failed Pages deployment, shows its log and retries it', async () => {
  const { h, actions } = host('pages')
  const view = await mount(panel, { host: h })
  const failed = fixturePagesDeployments[1]
  await view.activateRow({ label: 'Deployments' }, `pages:${failed.id}`)
  assert.ok(view.find({ type: 'CodeView' }))
  await view.press({ text: 'Retry' })
  assert.deepEqual(actions, [`retry:${failed.id}`])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('rolls a Worker back only after confirming', async () => {
  const { h, actions } = host('worker')
  const view = await mount(panel, { host: h })
  const old = fixtureWorkerDeployments[2]
  await view.activateRow({ label: 'Deployments' }, `worker:${old.id}`)
  assert.equal(view.rowsOf({ label: 'Versions' }).length, 1)
  await view.press({ text: 'Roll back to this' })
  assert.deepEqual(actions, [])
  await view.press({ text: 'Roll back' })
  assert.deepEqual(actions, [`rollback:${old.id}`])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('shows the workspace token masked and saves it without the panel seeing it', async () => {
  const { h, actions } = host('worker')
  const view = await mount(panel, { host: h })
  await view.press({ label: 'Cloudflare tokens' })
  assert.ok(view.find({ text: '••••x9Qa' }))
  await view.press({ text: 'Save to Orca' })
  assert.deepEqual(actions, ['saveWorkspaceToken'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('shows Worker builds and health', async () => {
  const { h } = host('worker')
  const view = await mount(panel, { host: h })
  await view.select({ label: 'View' }, 'builds')
  assert.equal(view.rowsOf({ label: 'Builds' }).length, fixtureBuilds.length)
  await view.select({ label: 'View' }, 'health')
  assert.ok(view.findAll({ type: 'Card' }).length >= 1)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
