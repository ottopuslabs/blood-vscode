# Blood Lens

See where your [Blood](https://github.com/anomalyco/blood) code spends its time, line by line, and write, test and debug it in VS Code. It's an independent project, not an official one.

It needs VS Code 1.91 or newer. Completion and navigation work on their own. Errors, tests, lint, debugging and profiling use the `blood` command, so [install Blood](https://github.com/anomalyco/blood#get-started) for those.

## What it does

**Write code**
- Completion for locals, fields, methods, enum variants, missing struct fields, your dependencies and the standard library.
- Parameter help, type hints, snippets, and field completion in `package.blood`.
- Quick fixes that add missing `match` arms and struct fields. Each gap is a typed hole such as `$right`, and the compiler tells you which type belongs there.

**Find your way around**
- Go to definition, type definition and implementations. Find all references. See callers and callees with **Show Call Hierarchy**.
- Rename a local, function, type, field, variant or constant in every file. When it isn't clear what a use refers to, the extension tries the rename on a temporary copy, and only goes ahead if that still compiles.

**Measure**
- **Blood: Profile Program** runs your program and colors each line by how much of the time it took.
- **Run benchmark** above a `bench_*` function shows the time per iteration, the allocations, and the change from your last run.

**Test and debug**
- Every `test` is in the Testing view as soon as you type it. Run one, run them all, run them again on each save, fuzz them, or run them with AddressSanitizer.
- **Debug** above `main` builds the program and starts it in the debugger. This needs [CodeLLDB](https://marketplace.visualstudio.com/items?itemName=vadimcn.vscode-lldb).
- **Blood: Lint This File**, tasks for `check`, `build`, `test`, `lint` and `run`, and **Blood: Show Generated Code** for what `@derive` wrote.

Nothing is downloaded: the extension uses the `blood` you already have. Until you trust a workspace, it doesn't run anything in it.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `blood.languageServer.enabled` | `true` | Start `blood lsp` for errors, hover and definitions |
| `blood.languageServer.path` | empty | Where `blood` is. When empty: `BLOOD_PATH`, then `PATH`, then `~/.blood/bin` |
| `blood.lint.onSave` | `false` | Lint a file when you save it |
| `blood.codeLens.enabled` | `true` | Show Run, Debug, Profile and Run benchmark in the editor |
| `blood.trace.server` | `off` | Log the messages to and from the language server |

## Good to know

- Remove other Blood extensions first, such as `legacycodehq.blood`. They would answer everything twice, so Blood Lens stays off while one is installed.
- The profiler needs a run of at least a few hundred milliseconds. A shorter one ends before it can take samples.
- Completion works out types from declarations and simple expressions. When it can't tell what something is, it offers nothing after the dot.

## Develop

```sh
bun install
bun run typecheck
bun run test            # the language code
bun run test:editor     # the extension in a real VS Code, with a stand-in for `blood`
bun test/compiler.ts ../pulse   # the real compiler, on a copy of a package
bun run package         # build the .vsix
```

## License

MIT. The TextMate grammar comes from the [Blood repository](https://github.com/anomalyco/blood/tree/dev/editors/textmate), also MIT.
