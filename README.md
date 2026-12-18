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
2. `wrangler.jsonc` / `wrangler.json` / `wrangler.toml` in the workspace root: its `name`, plus
   `pages_build_output_dir` (Pages) or `main` (Worker), and `account_id` if it has one.
3. What the repo's CI deploys, for projects deployed from GitHub Actions or CircleCI
   (`.github/workflows/*.yml`, `.circleci/config.yml`):
   - `wrangler pages deploy … --project-name <name>`, `projectName:` (pages-action), `wrangler deploy --name <name>`;
   - the name can be a literal, `${{ secrets.X }}` / `vars.` / `env.` / `matrix.`, `$X`, `${X:-default}`, or
     `${{ secrets.X || 'default' }}`. Variables are filled in from the project's env files (`github-secrets.env`
     and the like), then from the workflow's own definitions, using the nearest one above the deploy line;
   - with no `--project-name`, the usual variables (`CLOUDFLARE_PAGES_PROJECT`, `PROJECT_NAME`, …).
4. Wrangler configs one folder down (`frontend/`, `worker/`, …).
5. A Pages project connected to the workspace's `origin` GitHub or GitLab repository.

Every candidate is tried with every token until one is found. A name that exists only as a GitHub secret,
with no local copy, can't be resolved; set the project override for those.

The plugin searches every account the token can see. Set **Account ID** (or `CLOUDFLARE_ACCOUNT_ID`)
when the token can't list accounts.

## Auth: one token per Cloudflare account

Different projects usually live in different Cloudflare accounts, each with its own API token. For the
focused workspace the plugin tries, in order:

1. The project's own `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID`) from the first of these in the
   workspace root that has one: `.env.local`, `.dev.vars`, `.env`, `.github-secret.env`, `github-secret.env`,
   `.github-secrets.env`, `github-secrets.env`.
2. Each token saved in the panel (⚙ → Add token). Add one for each account you deploy to.
3. `CLOUDFLARE_API_TOKEN` in Orca's environment, then the OAuth token from `wrangler login` while it
   hasn't expired (the plugin never refreshes it).

The first token that finds the project is used for everything to do with that project. The panel shows
which one, but never the token itself. Saved tokens are kept in Orca's encrypted plugin secrets.

GitHub Actions secrets can't be read back from GitHub, so a token that only exists as a repo secret has to be
created again (or rolled) in the Cloudflare dashboard and pasted here.

A token needs:

| Permission | For |
| --- | --- |
| Account › Cloudflare Pages: Edit (or Read) | Pages deployments, logs, retry and rollback |
| Account › Workers Scripts: Edit (or Read) | Worker deployments, versions and rollback |
| Account › Workers CI: Read | Workers Builds |
| Account › Account Settings: Read | Listing accounts |

Read-only tokens work too; retry and rollback will just fail with a 403.

## Develop

```sh
orca plugin test .
orca plugin check .
orca plugin dev load .
```
