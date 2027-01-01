<p align="center"><img src="icons/icon.png" width="128" alt=""></p>

<h1 align="center">Blood Lens</h1>

<p align="center"><b>See where your <a href="https://github.com/anomalyco/blood">Blood</a> code spends its time and memory, line by line.</b><br>Your coding agent can measure too. With completion, rename, tests and debugging.</p>

![Clicking Profile above main shows on each line its share of the time and what it allocates. After an edit, profiling again shows that the program got 14% faster and uses 75 MB instead of 252 MB, and on which lines](docs/images/profile.gif)

## Why Blood Lens

- **The profile is in your code.** Click **Profile** above `main`. Each line gets its measured share of the time and what it allocates. The slowest lines are one click away.
- **See if your change helped.** Edit the code and profile again. Lines and functions that clearly changed show their time and allocations before and after. A difference that chance could explain is called "about the same".
- **Your coding agent measures instead of guessing.** Claude Code, OpenCode and other agents can profile before and after their change. They get a verdict, and you see the result on your lines.
- **It remembers.** Profiles and benchmark results are kept when you close VS Code, so you can compare today's program with last week's.
- **It works before you install anything else.** Completion for your own code, references, rename and call hierarchy are built in. The extension downloads nothing.
- **Renames are careful.** When it isn't clear what a use refers to, the rename is tried on a temporary copy, and only goes ahead if that still compiles. We tested this by renaming all 2,464 names in a real package, one at a time. None of the renames it made broke the build. It declined 56 and said why.

### Your agent measures, you see it

![A notification in VS Code: An agent profiled demo.main, 1.25 s to 720 ms, 92 to 29 allocations. The lines behind it show what changed](docs/images/agent.png)

For this picture, Claude Code was only asked to make `demo.main` faster. It profiled, changed the code, and profiled again: 1.25 s became 720 ms.

To set it up, run **Blood: Connect a Coding Agent**, then start a new session of your agent.

### Memory, line by line

![After an edit, line 17 went from 86 allocations and 252 MB to none, and line 16 from none to 4 allocations and 75 MB](docs/images/memory.png)

Here the list gets its space up front. The allocation moved up a line, and the program now uses 75 MB instead of 252 MB.

### Benchmarks above the function

![The result above a benchmark: 476 ns per iteration, 1.3% less than the last run, 0 allocations](docs/images/benchmark.png)

## Get started

1. Install Blood Lens and open a folder with a `package.blood`.
2. [Install Blood](https://github.com/anomalyco/blood#get-started) for errors, standard library completion, tests, lint, debugging and profiling.
3. Click **Profile** above `main`.

It needs VS Code 1.91 or newer. Blood Lens is an independent project, not an official one.

## What it does

**Write code**
- Completion for locals, fields, methods, enum variants, missing struct fields, your dependencies and the standard library.
- Parameter help, type hints, snippets, and field completion in `package.blood`.
- Quick fixes that add missing `match` arms and struct fields. Each gap is a typed hole such as `$right`, and the compiler tells you which type belongs there.

![Completion after a dot offers methods of Vec](docs/images/completion.png)

**Find your way around**
- Go to definition, type definition and implementations. Find all references. See callers and callees with **Show Call Hierarchy**.
- Rename a local, function, type, field, variant or constant in every file.

**Measure**
- **Blood: Profile Program** runs your program and colors each line by how much of the time it took. After an edit, the next profile with the same arguments is compared with the one before it.
- The same run counts allocations. Lines of yours show their own. What a library allocates is listed under the function of yours that called it, because Blood doesn't tell the line.
- **Blood: Profile History** lists earlier profiles. Pick one to compare the latest profile with it.
- **Run benchmark** above a `bench_*` function shows the time per iteration, the allocations, and the change from your last run. Click the result for the earlier ones.

**Let an agent measure**
- **Blood: Connect a Coding Agent** gives Claude Code, OpenCode, or any agent that supports MCP, three tools: profile a program, run a benchmark, and list earlier measurements. In VS Code 1.101 or newer, the agents inside VS Code get them without this step.
- Ask for something like "make `app.main` faster, and measure it". Both your profiles and the agent's go into the same history, so either can be the starting point.

**Test and debug**
- Every `test` is in the Testing view as soon as you type it. Run one, run them all, run them again on each save, fuzz them, or run them with AddressSanitizer.
- **Debug** above `main` builds the program and starts it in the debugger. This needs [CodeLLDB](https://marketplace.visualstudio.com/items?itemName=vadimcn.vscode-lldb).
- **Blood: Lint This File**, tasks for `check`, `build`, `test`, `lint` and `run`, and **Blood: Show Generated Code** for what `@derive` wrote.

The extension uses the `blood` you already have. Until you trust a workspace, it doesn't run anything in it.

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
- Times on a line are estimates from samples. The comparison covers your package's own files, and leaves out differences that chance could explain.
- Earlier profiles stay on your computer, in VS Code's storage folder, with a copy of the package's code to match the lines. For each program, the last 30 are kept, and before that one a day for 90 days.
- If a small program shows all its time on one line, the compiler may have inlined your functions into `main`. Put `@inline(never)` on the ones you want to see separately, as the program in the picture does.
- Completion works out types from declarations and simple expressions. When it can't tell what something is, it offers nothing after the dot.

## Contribute

Found a bug? [Open an issue](https://github.com/ottopuslabs/blood-vscode/issues). To change the code, read [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. The TextMate grammar comes from the [Blood repository](https://github.com/anomalyco/blood/tree/dev/editors/textmate), also MIT.
