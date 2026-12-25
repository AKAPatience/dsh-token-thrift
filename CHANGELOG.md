# Changelog

All notable changes to `dsh-token-thrift` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [1.1.0] - 2026-12-25

### Added

- Public open-source release on GitHub under the MIT license.
- Bilingual project overview in the README plus marketplace metadata:
  `license`, `author`, `homepage`, `repository`, `bugs`, `keywords` and `publishConfig`.
- `CHANGELOG.md`, `LICENSE` and `SECURITY.md` for the public repository.
- README install instructions for installing straight from GitHub, and a short English overview for international users.

### Changed

- Package is no longer marked `private`, so it can be installed from Git and published to npm later with the same manifest.
- Manifest version bumped from `1.0.0` to `1.1.0`; no runtime behaviour changed.
- Re-verified on DeepSeek Harness `0.3.0-rc.5` (the release that was live when this version was published):
  the 47 existing tests pass, and the installed plugin trimmed a long live tool output to a head/tail window with a spill path.

### Notes

- Runtime code (`index.js`, `engine.mjs`, `core.mjs`) and default configuration are unchanged from 1.0.0.
- Published to npm as `dsh-token-thrift@1.1.0` on 2026-12-25 (MIT, public). The registry tarball contains the same 16 files and shasum `2b39c1b6dd990cf95c61f04bf1b4c8a0e46d36de`; the GitHub Release remains available as an alternative.

## [1.0.0] - 2026-12-20

### Added

- First working version: host-only `tools/post-execute` listener that trims tool results before they enter the session.
- Lossless JSON whitespace minification, lossless uniform-array table encoding, recoverable JSON digest and head/tail text-window trimming with error-line rescue.
- Identical-result deduplication with readable spill paths; every lossy path saves the full original via the host spill store first and refuses to trim if that fails.
- Adaptive budget driven by `tokenMeter.contextPressure()`, a `token_thrift` status/reset tool, deterministic savings accounting, and 47 tests.
