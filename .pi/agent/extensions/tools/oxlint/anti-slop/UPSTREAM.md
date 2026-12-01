# anti-slop provenance

- Source: https://github.com/dmmulroy/anti-slop
- Commit: `63dbb09f73438e550a6991dc6d778f979ffbf183` (2026-11-20)
- Copied from: `skills/install-anti-slop/assets/anti-slop/` with the skill's `scripts/install.mjs`, unmodified
- Installed at: `.pi/agent/extensions/tools/oxlint/anti-slop/`
- Registered in: `.pi/agent/extensions/.oxlintrc.json` (generic plugin, generic rules at `error`)

## Deviations from upstream

- `oxlint` and `@oxlint/plugins` are pinned at `1.96.0` in `.pi/agent/npm/package.json`; upstream tests against `1.78.0`.
- The `effect/` plugin is removed, because the extensions do not depend on Effect.
- `no-runtime-typeof`, `no-known-value-widening`, and `no-unsafe-dictionary-type` are not registered, because they force schema wrappers around plain TypeScript narrowing.
- `ignorePatterns` lists `node_modules/**`, which oxlint reaches through the symlink, and this folder, whose upstream code fails its own rules. The agent-directory ignores from the upstream instructions target a project root and match nothing in the extensions folder.
- The root `.oxfmtrc.json` ignores this folder, so the copy stays byte-identical to upstream.
