# Third-Party Notices

This repository does not include `node_modules`; dependencies are resolved by the
package manager at install time and remain subject to their own licenses.

## Upstream project (code included in this repository)

| Component | Version | License | Notes |
| --- | --- | --- | --- |
| `@tencent-connect/dsh-qqbot` | 0.5.6 | MIT | Copyright (c) 2026 Tencent Connect; this repository is a modified fork. See `LICENSE` and `NOTICE.md`. |

## Direct runtime dependencies (declared in `package.json`)

| Package | Version range | License | Notes |
| --- | --- | --- | --- |
| `@tencent-connect/qqbot-nodejs` | `^1.1.0` | MIT | Installed via npm; not bundled here. |
| `@tencent-connect/qqbot-connector` | `1.2.0` | UNLICENSED | Published on npm by Tencent Connect. This repository does **not** redistribute its code or binaries; it is installed separately from npm under its own terms. Verify redistribution rights before including it in any bundle. |
| `js-yaml` | `^4.1.0` | MIT | Installed via npm; not bundled here. |
| `qrcode` | `^1.5.4` | MIT | Installed via npm; not bundled here. |
| `yaml` | `2.8.1` | ISC | Installed via npm; not bundled here. |

## Transitive dependencies observed in the local install tree

The following packages were present in the development install tree and are **not**
included in this repository: `ansi-regex`, `ansi-styles`, `argparse` (Python-2.0),
`camelcase`, `cliui`, `color-convert`, `color-name`, `decamelize`, `dijkstrajs`,
`emoji-regex`, `find-up`, `get-caller-file`, `is-fullwidth-code-point`, `locate-path`,
`p-limit`, `p-locate`, `p-try`, `path-exists`, `pngjs`, `qrcode-terminal` (Apache-2.0
license file), `require-directory`, `require-main-filename`, `set-blocking`,
`string-width`, `strip-ansi`, `which-module`, `wrap-ansi`, `ws`, `y18n`, `yargs`,
`yargs-parser`.

Most are MIT or ISC; `argparse` is Python-2.0 and `qrcode-terminal` ships an Apache-2.0
license file. When installed with npm/pnpm, their corresponding license files are
installed alongside them. This list is provided for attribution convenience and is not
a substitute for the license file shipped by each package.

## Peer dependencies

`@deepseek-ai/cordis`, `@deepseek-ai/dsh-agent`, `@deepseek-ai/dsh-llm`,
`@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-user-approval`,
`@deepseek-ai/schemastery`, and `@tencent-connect/qqbot-connector` are peer
dependencies of the plugin; they are provided by the DSH runtime or installed
separately, and are not bundled in this repository.
