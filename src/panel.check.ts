// `orca plugin check` renders the panel once per scenario with the worker on a fresh host.
// `fixture: true` makes the worker serve sample data instead of calling Cloudflare.
import { defineCheck } from 'orca/testing'

export default defineCheck({
  pages: { storage: { fixture: true } },
  worker: { storage: { fixture: 'worker' } },
  noToken: { settings: { project: 'pages/acme-site' } }
})
