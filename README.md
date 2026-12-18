# Cloudflare Deploys (Orca plugin)

A sidebar panel and status bar item for Cloudflare Pages and Workers in the focused Orca workspace.

- **Deployments**: the last 25 Pages deployments (production and preview, with the live one marked),
  or a Worker's deployment history with its versions and traffic split. You can show only the current branch.
- **Builds** (Workers): Workers Builds from the connected Git repository.
- **Health**: pass rate, median and p95 build time, and deploys per day for each environment, worked out
  from the deployments the panel already loaded.
- **Deployment detail**: a stage timeline (queued → initialize → clone → build → deploy), the build log,
  a link to the preview URL, **Retry** (Pages), and **Roll back to this** for an earlier production
  deployment (Pages, or a Worker's versions). Rollback asks you to confirm first.
- **Status bar**: `Cloudflare live` / `building` / `failed` for the current branch's newest deployment
  (or build, for a Git-connected Worker). It can also notify you when a deployment finishes.

## Finding the project

1. The **Project override** setting: `pages/<project>`, `worker/<script>`, or a bare name.
2. The workspace's `wrangler.jsonc` / `wrangler.json` / `wrangler.toml`: its `name`, plus
   `pages_build_output_dir` (Pages) or `main` (Worker), and `account_id` if it has one.
3. A Pages project connected to the workspace's `origin` GitHub or GitLab repository.

The plugin searches every account the token can see. Set **Account ID** (or `CLOUDFLARE_ACCOUNT_ID`)
when the token can't list accounts.

## Auth

Paste a Cloudflare API token into the panel. It is kept in Orca's encrypted plugin secrets. The token needs:

| Permission | For |
| --- | --- |
| Account › Cloudflare Pages: Edit (or Read) | Pages deployments, logs, retry and rollback |
| Account › Workers Scripts: Edit (or Read) | Worker deployments, versions and rollback |
| Account › Workers CI: Read | Workers Builds |
| Account › Account Settings: Read | Listing accounts |

Read-only tokens work too; retry and rollback will just fail with a 403. The plugin also uses
`CLOUDFLARE_API_TOKEN` from Orca's environment, or the OAuth token from `wrangler login` while that
token hasn't expired. It never refreshes wrangler's token itself.

## Develop

```sh
orca plugin test .
orca plugin check .
orca plugin dev load .
```
