# NOTICE

`dsh-qq-relay` is a modified fork of **`@tencent-connect/dsh-qqbot` 0.5.6**.

- Upstream project: https://github.com/tencent-connect/dsh-qqbot
- Upstream copyright: Copyright (c) 2026 Tencent Connect
- Upstream license: MIT License (full text retained in [LICENSE](./LICENSE))

Modifications and additions in this fork are distributed under the same MIT License.
Modifications include, among others: QQ session relay and session switching commands,
multi-session selection and persistence, QQ file batching (`/mult`, `/sent`), a
`cross-review` permission preset with AI pre-review and QQ approval cards, steer
priority for relayed messages, permission-mode gating and output silencing,
bidirectional automatic preset switching, QQ Markdown adaptation, tool-error
suppression, and relay acknowledgement/header formatting.

This project is not affiliated with, endorsed by, or sponsored by Tencent.
"QQ" and related marks are trademarks of their respective owners and are used only
to describe the platform this plugin integrates with.

The upstream README, CI configuration, install helper scripts, TypeScript sources,
and vendored `node_modules` are not included in this repository or its release
archive. `node_modules` must be installed from npm/pnpm under each dependency's own
license; see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
