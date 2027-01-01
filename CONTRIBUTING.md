# Contributing

Bug reports and pull requests are welcome. For a larger change, open an issue first so we can agree on the direction.

You need [Bun](https://bun.sh) and VS Code. Everything is TypeScript.

```sh
bun install
bun run typecheck
bun run test            # everything that doesn't need VS Code, and the agent server
bun run test:editor     # the extension in a real VS Code, with a stand-in for `blood`
bun run package         # build the .vsix
```

If you have Blood, also try the real compiler. This renames every name in a package, one at a time on a temporary copy, and checks that the code still compiles:

```sh
bun test/compiler.ts docs/demo all
```

To run the extension from source, open this folder in VS Code and press F5.

| Folder | What's in it |
| --- | --- |
| `src/lang` | Lexer, parser, scopes and the workspace index. It doesn't use the VS Code API |
| `src` | Everything that talks to VS Code or runs `blood` |
| `src/mcp.ts` | The server for coding agents. It runs outside VS Code, and so do the files it imports |
| `test` | Tests |
| `docs/demo` | The package in the README's pictures |
