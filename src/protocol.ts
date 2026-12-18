// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { Deployment, DeploymentDetail, ProjectContext, Result, SavedToken, Target } from './model'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** The Pages project or Worker to show, the branch, and whether a token is set up. */
    'cf.context': { output: ProjectContext }
    /** Checks an API token against Cloudflare and adds it to the tokens saved in the plugin's secrets. */
    'cf.addToken': { input: { token: string }; output: Result<SavedToken> }
    /** Checks the focused workspace's env-file token and saves it with the others, so other projects in that account can use it. */
    'cf.saveWorkspaceToken': { output: Result<SavedToken> }
    /** Forgets one saved token. */
    'cf.removeToken': { input: { id: string }; output: Result<null> }
    /** Pages deployments, or a Worker's deployment history, newest first. */
    'cf.deployments': { input: { target: Target }; output: Result<Deployment[]> }
    /** Workers Builds for a Git-connected Worker; empty for Pages or unconnected Workers. */
    'cf.builds': { input: { target: Target }; output: Result<Deployment[]> }
    /** One deployment or build with its stages, build log and versions. */
    'cf.detail': { input: { target: Target; kind: Deployment['kind']; id: string }; output: Result<DeploymentDetail> }
    /** Retry a Pages deployment, or roll production back to a Pages or Worker deployment. */
    'cf.action': {
      input: { target: Target; kind: Deployment['kind']; id: string; action: 'retry' | 'rollback' }
      output: Result<null>
    }
  }
  interface PluginPanelEvents {
    /** The worker's poll saw this project's deployments change: the panel refetches. */
    'cf.changed': { name: string }
    /** The token was saved or cleared: the panel re-reads its context. */
    'cf.tokenChanged': { hasToken: boolean }
  }
}
