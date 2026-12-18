[//]: # (SPDX-License-Identifier: MIT)
[//]: # (Copyright (c) 2026 fqmoon (https://github.com/fqmoon))

# Changelog

User-visible changes only. Refactors, documentation and internal test work are not listed here; they live in the repository history.

Newest release first.

## 0.3.0 (2026-12-18)

### Breaking
- Conversation history is no longer trimmed at checks. The re-orientation prompt, the checkpoint tool call and its result all stay in history permanently instead of being removed.

### Changed
- Periodic re-orientation appends to the end of history instead of rewriting it: the prompt is a hidden extension message and earlier messages are never edited or removed, so the prompt cache of the existing conversation stays intact.

## 0.2.0 (2026-10-07)

### Added
- Periodic re-orientation checks with the `whereami_checkpoint` tool, a configurable check schedule, a custom re-orientation prompt, and the HUD above the editor.
