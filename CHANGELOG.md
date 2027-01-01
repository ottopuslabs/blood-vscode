# Changelog

## 0.6.0

- **Blood: Connect a Coding Agent** sets up OpenCode too.
- Measurements that take more than a minute no longer time out in agents that wait for news.
- On a busy computer, a large difference is called too uneven to compare, not small.

## 0.5.0

- Lines show what they allocate, and how that changed since your last edit.
- Profiles and benchmark results are kept when VS Code closes. **Blood: Profile History** compares the latest profile with an earlier one.
- **Blood: Connect a Coding Agent** lets agents profile and benchmark. Their results show up on your lines.
- Undoing an edit brings the profile back.

## 0.4.0

- Profiling again after an edit shows which lines and functions got faster or slower, and by how much.

## 0.3.1

- New icon: a red drop with the eye and arms of [Otto](https://ottogui.app), our Git client.

## 0.3.0

- The extension is now `ottopuslabs.blood-lens`. Uninstall `anomalyco.blood` before you install this version.
- Added completion, parameter help, type hints, semantic colors and snippets.
- Added find references, rename, type definition, implementations and call hierarchy.
- Added the Testing view, debugging, lint, tasks, and quick fixes for missing `match` arms and fields.
- Added the line-by-line profiler and benchmark results in the editor.
- Fixed `--stdio` being passed to the language server twice.
- Fixed the restart command reporting a restart when the server didn't start.
- The extension no longer runs `blood` in a workspace you haven't trusted.

## 0.2.0

- Syntax highlighting and the `blood lsp` client.
