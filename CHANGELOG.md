# Changelog

All notable changes to Purefect SandLane are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). The public runtime APIs remain
experimental during the `0.x` series; adopters should pin versions and review changes before
upgrading.

## [Unreleased]

### Added

- Experimental local runner (`sandlane-local-runner`, macOS): runs `placement: local` Runs with the
  owner's own installed Codex or Claude Code and model account in a configurable work directory.
  It is the owner's trust domain, not a sandbox: only the configured owner's Runs start, the
  personal `purefect` / `purefect-client` MCP servers are always switched off, and the device
  credential stays in the keychain. Includes keychain credential init/rotation, launchd
  install/uninstall/status, and `docs/local-runner.md`.
- Lease `run.placement` (`platform` | `local`) and `run.owner_member_id`; `credentials.model_service`
  is required exactly for `platform` Runs. Workers run only the placement their sandbox supports.
- A shared Run execution bound (`MAX_RUN_MS`, 4 hours) used by the Worker, Harness drivers and Broker.
- `purefect_call` `metadata_edit`: bounded preview/apply of a Model's own field display label over
  `MetaManager::replace`, with full `get_raw`, version check and readback, never replaying a write.
- `MetaManager::preview_raw_edit` / `apply_raw_edit` keep the confirm patterns written for
  `get_raw`, `replace` and `update`, including child Domain and nested member calls.

- Opt-in native conversation reuse for Codex 0.154.0, Claude Code 2.1.301, Qwen Code 0.26.3,
  and OpenCode 1.19.5, with bounded Worker-local state, fresh per-Run processes and credentials,
  and fallback to platform history on cache misses or unavailable state.
- Harness-bound state validation, old-Broker capability negotiation, and fail-closed fixed-version
  checks; OpenCode uses its official export/import path rather than copying its database.
- An isolated Docker validation probe for native resume, tool history, configuration overrides,
  and Codex compaction through the SandLane model gateway (`npm run native:check`), plus fixture-backed
  two-process resume validation for Claude Code, Qwen Code, and OpenCode.

### Changed

- The model gateway's Responses request ceiling is 512,000 bytes (was 256,000), shared by the HTTP
  route and the request parser; early 413 and invalid-JSON rejections now emit a timing event with
  the observed bytes and limit.
- Managed Codex caps tool output sent to the model at 8000 tokens (`tool_output_token_limit`).

## [0.1.1] - 2026-10-29

### Added

- A public, pinned Codex CLI 0.154.0 image for `linux/amd64` and `linux/arm64`, including the
  upstream Apache-2.0 license and NOTICE, SBOM, and provenance attestations.

### Fixed

- GitHub Release notes now accept the dated Keep a Changelog heading used by this repository.

## [0.1.0] - 2026-10-29

The first public release of SandLane. Release artifacts include the source archive, an installable
`purefect-sandlane-0.1.0.tgz`, its `SHA256SUMS`, and multi-architecture runtime, Relay, Qwen Code,
and OpenCode images:

- `ghcr.io/purefect-labs/purefect-sandlane-runtime:0.1.0`
- `ghcr.io/purefect-labs/purefect-sandlane-relay:0.1.0`
- `ghcr.io/purefect-labs/purefect-sandlane-qwen-code:0.1.0`
- `ghcr.io/purefect-labs/purefect-sandlane-opencode:0.1.0`

### Added

- A self-hosted execution plane that claims leased Runs from a control plane and executes them in
  ephemeral, resource-bounded Docker sandboxes.
- Built-in Codex, Claude Code, Qwen Code, and OpenCode Harness Drivers with normalized streaming,
  tool activity, cancellation, usage, and terminal events.
- Run-scoped model and tool capabilities that keep provider keys and user tokens in the trusted
  Worker, with isolated Relay paths to TLS model and MCP gateways.
- Public runtime, managed runtime, control-plane, Harness, model-upstream, ToolProvider, and
  SandboxProvider extension contracts, plus a Purefect reference integration.
- Responses and Anthropic Messages model paths, including verified DeepSeek text and MCP smoke
  tests with all four built-in CLIs.
- HTTP and stdio MCP upstream adapters, a reusable business SDK MCP template, and per-binding
  tenant/user credential selection.
- Credential-free Docker demos for success, cancellation, and lease-loss paths, plus an optional
  interactive real-model demo.
- Multi-architecture runtime and Relay container publication with SBOM and provenance attestations.

### Known limitations

- The bundled sandbox is a Docker container, not a microVM security boundary. Stronger isolation
  requires a custom `SandboxProvider` and target-environment validation.
- Public CI validates simulated CLI/model Docker fixtures. It does not certify real providers,
  native CLI versions, or a production Purefect deployment.
- Four Harness Drivers are bundled. Other CLIs require an adapter, a pinned image, and protocol
  compatibility testing.
- The package is distributed as source and as a GitHub Release tarball; it is not published to the
  npm registry.
- The managed runtime API is experimental and may change between `0.x` releases.

[Unreleased]: https://github.com/purefect-labs/purefect-sandlane/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/purefect-labs/purefect-sandlane/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/purefect-labs/purefect-sandlane/releases/tag/v0.1.0
