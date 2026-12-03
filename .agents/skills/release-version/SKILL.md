---
name: release-version
description: >-
  End-to-end release runbook for cutting and publishing a new version of
  pi-plugin-antigravity via GitHub tags, GitHub Releases (.tgz tarball +
  SHA256SUMS.txt), and npx/npm GitHub distribution. Use when the user asks to
  prepare, bump, tag, or publish a new release of this repository.
---

# Release a New Version of `pi-plugin-antigravity`

Use this workspace skill whenever cutting a new SemVer release (`X.Y.Z`) of this repository.
Releases are distributed directly through GitHub (`npx github:hhelibeb/pi-plugin-antigravity#vX.Y.Z` and GitHub Release `.tgz` tarballs) via `.github/workflows/release.yml`—no npmjs.com publish step is needed.

## 1. Pre-flight checks

1. Confirm you are on `main` and synchronized with `origin/main`:
   ```bash
   git branch --show-current
   git status --short
   git fetch origin --tags
   ```
2. Choose the target SemVer version `X.Y.Z` (e.g., `0.2.0` or `0.1.1`) and confirm `vX.Y.Z` does not already exist locally or remotely:
   ```bash
   git tag -l "vX.Y.Z"
   git ls-remote --tags origin "refs/tags/vX.Y.Z"
   ```
3. Review commits since the previous tag to draft accurate changelog notes:
   ```bash
   git log "$(git describe --tags --abbrev=0)..HEAD" --oneline
   ```

## 2. Draft User-Facing Release Notes (Review First)

Before bumping versions or tagging, draft the release notes and present them to the user for review:

1. **Bilingual format (English + Simplified Chinese)**:
   - GitHub Releases should include both an **English** section and a **简体中文** section, followed by install commands.
   - `CHANGELOG.md` keeps the concise English entry under `## [X.Y.Z] - YYYY-MM-DD` (Keep a Changelog format: `Added`, `Changed`, `Fixed`, `Security`, leaving an empty `## [Unreleased]` heading at the top).
2. **User-facing language first**:
   - Write for end users, not code reviewers: explain what capabilities were added, how behavior changed, what breaking changes require action, and what bugs were fixed.
   - Avoid internal function names, event type names, or implementation details (e.g., do not cite internal helpers or JSONL event internals unless strictly necessary).
   - Only mention concrete CLI flags, commands, environment variables, or file paths when users directly interact with them.
3. **Traceability on every bullet**:
   - Append the corresponding PR number (`#123`) or short commit hash(es) (e.g. `` (`a800975`, `40d8a26`) ``) at the end of every bullet item.
4. **User approval gate**:
   - Show the drafted release notes to the user before tagging/publishing.

## 3. Bump version & align documentation

Update all versioned files together so manifest checks and `.github/workflows/release.yml` stay in sync:

1. **`package.json`**: update `"version": "X.Y.Z"`.
2. **`plugin.json`**: update `"version": "X.Y.Z"` (must match `package.json` exactly).
3. **`CHANGELOG.md`**: add `## [X.Y.Z] - YYYY-MM-DD` with the approved user-facing bullets and commit/PR references, keeping an empty `## [Unreleased]` heading at the top.
4. **`README.md` & `README.zh-CN.md`**:
   - Update pinned release examples (`#vX.Y.Z`, `#semver:^X.Y.Z`, and the GitHub Release `.tgz` URL `.../releases/download/vX.Y.Z/pi-plugin-antigravity-X.Y.Z.tgz`).
   - Check and update any changed flags, environment variables, permission tables, or job-management behavior in both English and Chinese docs.

## 4. Local verification gates (required before commit/tag)

Run every check and ensure all pass with zero errors:

```bash
npm run check          # Validates plugin.json, skills, agents, package.json files/bin, and JS syntax
npm test               # Full unit + CLI E2E test suite
npm run validate       # Official Antigravity strict validator (when `agy` CLI is installed)
npm pack --dry-run     # Confirm tarball contents (must NOT include test/, .github/, or .agents/)
```

Inspect `git diff HEAD` before committing to confirm:
- No local absolute paths, private hostnames/IPs, or personal data leaked into docs or tests.
- Only intended release changes are present.

## 5. Commit, push, and tag

Only run git commit/push/tag after the user explicitly asks to release/publish:

```bash
git add -A
git commit -m "chore(release): vX.Y.Z"
git push origin main
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
```

Pushing `vX.Y.Z` triggers `.github/workflows/release.yml`, which automatically:
1. Verifies the tag matches `package.json` and `plugin.json`.
2. Runs `npm run check` and `npm test`.
3. Runs `npm pack` and computes `SHA256SUMS.txt`.
4. Creates or updates the GitHub Release `vX.Y.Z` with install notes and both assets.

## 6. Verify GitHub Actions, publish bilingual Release Notes & end-to-end install

1. Watch both the `Release` workflow and the `CI` matrix workflow on `main`:
   ```bash
   gh run list --limit 5
   gh run watch <release-run-id> --exit-status
   gh run watch <ci-run-id> --exit-status
   ```
2. Update the published GitHub Release notes with the approved bilingual release notes (plus install commands) and verify attached assets:
   ```bash
   gh release edit vX.Y.Z --notes-file <bilingual-release-notes.md>
   gh release view vX.Y.Z
   ```
   Confirm `pi-plugin-antigravity-X.Y.Z.tgz` and `SHA256SUMS.txt` are attached.
3. Run a live remote `npx` smoke test against the published tag:
   ```bash
   npx --yes github:hhelibeb/pi-plugin-antigravity#vX.Y.Z --version
   ```
   Output must equal `X.Y.Z`.

## 7. Handling failed releases

- **Never silently force-overwrite a tag that users may already have installed**, because changing a published tag breaks cached tarballs and `SHA256SUMS.txt`. Prefer cutting a follow-up patch release (`vX.Y.(Z+1)`).
- If `release.yml` failed before publishing the Release (e.g., version mismatch or test failure), fix the issue on `main` and—only with explicit user approval—delete and recreate the unpublished tag, or bump to the next patch version.
