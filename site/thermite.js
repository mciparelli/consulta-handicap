// consulta de handicap: Cloudflare Worker + Workers Static Assets.
//
//   sh site/build.sh
//   thermite plan --stage production
//   thermite apply --stage production --yes
//
// Needs CLOUDFLARE_API_TOKEN with Workers Scripts:Edit on the account.
// State is local (see thermite.lock).

const STAGES = {
  production: {
    accountId: "0f5fd518a608f08c3f2aff728265adf0",
    worker: "consulta-handicap",
    host: "consulta-handicap.mciparelli.workers.dev",
  },
}

const target = STAGES[thermite.stage]
if (!target) throw new Error(`unsupported stage ${thermite.stage}; use production`)

const cf = thermite.plugin("github.com/anomalyco/thermite/plugins/cloudflare@d4fdb23da1bc37dbb0fb740f762094994614773e", {
  accountId: target.accountId,
})

const worker = cf.workers.Script("site", {
  name: target.worker,
  code: thermite.asset("./dist/worker"),
  main: "index.js",
  assets: thermite.asset("./dist/assets"),
  assetsConfig: { runWorkerFirst: true, notFoundHandling: "none" },
  compatibilityDate: "2026-10-13",
  bindings: { ASSETS: { type: "assets" } },
}, { adopt: target.worker })

cf.workers.Subdomain("site", { script: worker.name, enabled: true, previewsEnabled: true })

export const url = `https://${target.host}`
export const workerName = worker.name
