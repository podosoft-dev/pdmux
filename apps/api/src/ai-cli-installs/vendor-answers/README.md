# Real answers of the vendors

Fetched on 2026-12-23 and kept as they came, for the tests of this folder: they hold real signatures and
hashes, so a check that passes here passes on what the vendors publish.

- `claude-manifest.json` and `.sig`: `downloads.claude.ai/claude-code-releases/2.1.357/`. Not a byte changed.
- `codex-package_SHA256SUMS`: `releases.openai.com/codex/releases/0.180.0/`. Not a byte changed.
- `codex-release.json`: `release.json` of the same folder, with the `codex-package` entries only.
- `npm-packages.json`: `registry.npmjs.org/<package>/<version>` of opencode 1.19.6, with `name`,
  `version` and `dist` only.
- `npm-keys.json`: `registry.npmjs.org/-/npm/v1/keys`.
