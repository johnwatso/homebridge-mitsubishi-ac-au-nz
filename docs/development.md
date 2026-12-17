# Development

Working on the plugin, and releasing it. How the plugin talks to the units is in [How it works](how-it-works.md).

## Local development

```bash
npm install      # install dependencies
npm run build    # compile TypeScript to dist/
npm run lint     # eslint (zero warnings)
npm test         # unit tests (node:test)
npm audit        # dependency audit
npm link         # symlink for local Homebridge testing
npm run watch    # build, link, then recompile and restart Homebridge on edits
```

After `npm link`, Homebridge loads the plugin from your working tree. Homebridge runs the compiled `dist/`, so re-run `npm run build` after source edits and restart Homebridge. `npm run watch` does both for you: it keeps `tsc --watch` running and uses Node's own `--watch-path=./dist` to restart Homebridge (`-I -D`) whenever a rebuild lands. Press Ctrl-C once to stop both.

The tests cover the mapping logic (fan stages, MELView to Matter, setpoint limits, merging command responses), the energy ledger, the MELView client (sessions, retries, error reporting) against a stubbed `fetch`, and the Matter accessory against a fake ECHONET Lite unit. Please keep `build`, `lint` and `test` green.

Don't run a development Homebridge against your real units while another Homebridge controls them, and remove a test bridge from Home when you're done with it. A forgotten test bridge stays in Home with a dead copy of the heat pump.

For the pre-use review and checks to run with your own unit, see [Readiness review](readiness-review.md).

## Releasing

Publishing runs from [release.yml](../.github/workflows/release.yml) when a
GitHub Release is created, using npm trusted publishing over OIDC — there is no
`NPM_TOKEN` to store. It needs two things set up once:

1. A trusted publisher registered on npmjs.com for this package, naming this
   repository and the workflow file `release.yml`.
2. GitHub Actions enabled for this repository. It is a fork, so workflows stay
   dormant until enabled by hand from the **Actions** tab; until then pushes and
   releases trigger nothing.

A GitHub **prerelease** publishes under the `beta` dist-tag, so existing installs
are not offered it; a full release takes `latest`. Install a beta explicitly with
`npm install -g homebridge-mitsubishi-ac-au-nz@beta`.
