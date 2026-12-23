# AGENTS.md: working on Stowage

Clipboard history for **GNOME Shell 50** on Wayland, in two parts:

- `extension/` (TypeScript, runs inside gnome-shell): watches the clipboard, draws the list, pastes. It never holds
  or parses content: bytes go from the shell's selection straight into a pipe of the service.
- `crates/` (Rust): `stowage-core` stores and classifies, `stowage` is the D-Bus service and command line.

`docs/DBUS.md` is the contract between them. `docs/ARCHITECTURE.md` explains why it is built this way.

## Commands

```sh
scripts/check.sh                  # everything CI runs
cargo test --workspace            # Rust
cd extension && npm ci && npm run ci   # types, unit tests, build into extension/dist
tests/headless/run                # real apps, real copy and paste in an invisible GNOME Shell
```

## Rules

1. **The shell must never wait.** No synchronous D-Bus, file or subprocess call in `extension/src` (except the
   separate `prefs.ts` process). Clipboard content never becomes a JS string, except the text of the preview.
2. **Every resource goes through a `Scope`** (`src/core/scope.ts`): signals, timers, actors, cancellables. `disable()`
   leaves nothing behind. GNOME also calls it when the screen locks.
3. **Menus leak unless told not to.** A `PopupMenu` is not a GObject, so the shell never drops its `connectObject`
   links. Disconnect them by hand (see `ui/indicator.ts`).
4. **Only `reactive` actors get key events.** Clutter skips the others without a word.
5. **Pure logic lives in `src/lib`** (no `gi://`), with a test in `extension/tests`.
6. **Settings come from `src/lib/settingsSpec.ts`.** Change it, run `npm run gen:schema`, add a row in `prefs.ts`.
7. **Never log clipboard content**, not even in debug mode or in an error message.
8. **Contract changes** go into `docs/DBUS.md` in the same commit.
9. TypeScript is compiled 1:1 by `tsc`: relative imports end in `.ts`, no enums, namespaces or parameter properties.
10. Commits: author `hotamago` with the noreply address, no AI attribution.
