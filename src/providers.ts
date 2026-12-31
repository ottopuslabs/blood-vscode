import * as vscode from 'vscode';
import { Decl } from './lang/parser';
import { enclosingDecl } from './lang/scope';
import { isKeyword } from './lang/lexer';
import { Completion, Located, Reference, SourceFile, Target, qualified } from './lang/workspace';
import { LanguageIndex, isRealFile } from './languageIndex';
import { compiles } from './tryEdits';

export const SELECTOR: vscode.DocumentSelector = [{ scheme: 'file', language: 'blood' }, { scheme: 'untitled', language: 'blood' }];

const KINDS: Record<Completion['kind'], vscode.CompletionItemKind> = {
  fn: vscode.CompletionItemKind.Function, operation: vscode.CompletionItemKind.Method, struct: vscode.CompletionItemKind.Struct,
  enum: vscode.CompletionItemKind.Enum, trait: vscode.CompletionItemKind.Interface, impl: vscode.CompletionItemKind.Class,
  service: vscode.CompletionItemKind.Interface, layer: vscode.CompletionItemKind.Module, bundle: vscode.CompletionItemKind.Module,
  type: vscode.CompletionItemKind.TypeParameter, const: vscode.CompletionItemKind.Constant, test: vscode.CompletionItemKind.Method,
  prop: vscode.CompletionItemKind.Method, field: vscode.CompletionItemKind.Field, variant: vscode.CompletionItemKind.EnumMember,
  local: vscode.CompletionItemKind.Variable, keyword: vscode.CompletionItemKind.Keyword, namespace: vscode.CompletionItemKind.Module,
};

const SYMBOLS: Record<Decl['kind'], vscode.SymbolKind> = {
  fn: vscode.SymbolKind.Function, operation: vscode.SymbolKind.Method, struct: vscode.SymbolKind.Struct, enum: vscode.SymbolKind.Enum,
  trait: vscode.SymbolKind.Interface, impl: vscode.SymbolKind.Class, service: vscode.SymbolKind.Interface, layer: vscode.SymbolKind.Module,
  bundle: vscode.SymbolKind.Module, type: vscode.SymbolKind.TypeParameter, const: vscode.SymbolKind.Constant, test: vscode.SymbolKind.Event,
  prop: vscode.SymbolKind.Event, field: vscode.SymbolKind.Field, variant: vscode.SymbolKind.EnumMember,
};

const TOKEN_TYPES = ['function', 'method', 'struct', 'enum', 'interface', 'type', 'property', 'enumMember', 'variable', 'parameter', 'namespace'];
const TOKEN_MODIFIERS = ['declaration', 'readonly', 'defaultLibrary'];
const LEGEND = new vscode.SemanticTokensLegend(TOKEN_TYPES, TOKEN_MODIFIERS);

/** Turns offsets in any indexed file into positions, without opening it in the editor. */
export class Positions {
  private readonly starts = new WeakMap<SourceFile, number[]>();

  at(file: SourceFile, offset: number): vscode.Position {
    let lines = this.starts.get(file);
    if (!lines) {
      lines = [0];
      const { source } = file.parsed;
      for (let n = source.indexOf('\n'); n >= 0; n = source.indexOf('\n', n + 1)) lines.push(n + 1);
      this.starts.set(file, lines);
    }
    let lo = 0;
    let hi = lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lines[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return new vscode.Position(lo, offset - lines[lo]);
  }

  range(file: SourceFile, start: number, end: number): vscode.Range {
    return new vscode.Range(this.at(file, start), this.at(file, end));
  }
}

function markdown(signature: string, doc: string): vscode.MarkdownString {
  const text = new vscode.MarkdownString().appendCodeblock(signature, 'blood');
  if (doc) text.appendMarkdown('\n' + doc);
  return text;
}

export function registerProviders(index: LanguageIndex, serverRuns: () => boolean): vscode.Disposable {
  const ws = index.workspace;
  const positions = new Positions();
  const range = (r: { file: SourceFile; start: number; end: number }) => positions.range(r.file, r.start, r.end);
  const location = (r: { file: SourceFile; start: number; end: number }) => new vscode.Location(vscode.Uri.parse(r.file.id), range(r));
  const declLocation = ({ file, decl }: Located) => location({ file, start: decl.nameStart, end: decl.nameEnd });
  const targetAt = async (document: vscode.TextDocument, position: vscode.Position): Promise<Target | undefined> => {
    await index.sync();
    return ws.targetAt(index.file(document), document.offsetAt(position));
  };
  const hierarchyItem = ({ file, decl }: Located) => new vscode.CallHierarchyItem(SYMBOLS[decl.kind], decl.simple, qualified(decl), vscode.Uri.parse(file.id),
    positions.range(file, decl.start, decl.end), positions.range(file, decl.nameStart, decl.nameEnd));
  const fromHierarchy = (item: vscode.CallHierarchyItem): Located | undefined => {
    const file = ws.files.get(item.uri.toString());
    if (!file) return undefined;
    for (const decl of file.parsed.decls) {
      for (const d of [decl, ...decl.members]) if (positions.at(file, d.nameStart).isEqual(item.selectionRange.start)) return { file, decl: d };
    }
    return undefined;
  };

  return vscode.Disposable.from(
    vscode.languages.registerCompletionItemProvider(SELECTOR, {
      async provideCompletionItems(document, position) {
        await index.ready;
        const file = index.file(document);
        return ws.complete(file, document.offsetAt(position)).map((c) => {
          const item = new vscode.CompletionItem(c.label, KINDS[c.kind]);
          if (c.detail) item.detail = c.detail;
          if (c.doc) item.documentation = new vscode.MarkdownString(c.doc);
          if (c.snippet && c.snippet !== c.label) {
            item.insertText = new vscode.SnippetString(c.snippet);
            if (/\(\$/.test(c.snippet)) item.command = { command: 'editor.action.triggerParameterHints', title: '' };
            if (c.snippet.endsWith(': $0')) item.command = { command: 'editor.action.triggerSuggest', title: '' };
          }
          item.sortText = `${c.rank}${c.label}`;
          return item;
        });
      },
    }, '.'),

    vscode.languages.registerSignatureHelpProvider(SELECTOR, {
      async provideSignatureHelp(document, position) {
        await index.ready;
        const info = ws.signatureAt(index.file(document), document.offsetAt(position));
        if (!info) return undefined;
        const signature = new vscode.SignatureInformation(info.label, info.doc ? new vscode.MarkdownString(info.doc) : undefined);
        let from = info.label.indexOf('(') + 1;
        signature.parameters = info.params.map((p) => {
          const at = info.label.indexOf(p, from);
          from = at + p.length;
          return new vscode.ParameterInformation([at, from]);
        });
        const help = new vscode.SignatureHelp();
        help.signatures = [signature];
        help.activeParameter = info.active;
        return help;
      },
    }, '(', ','),

    vscode.languages.registerReferenceProvider(SELECTOR, {
      async provideReferences(document, position, context) {
        const target = await targetAt(document, position);
        if (!target) return [];
        return ws.references(target).filter((r) => context.includeDeclaration || !r.isDeclaration).map(location);
      },
    }),

    vscode.languages.registerDocumentHighlightProvider(SELECTOR, {
      async provideDocumentHighlights(document, position) {
        await index.ready;
        const file = index.file(document);
        const target = ws.targetAt(file, document.offsetAt(position));
        if (!target) return undefined;
        return ws.references(target).filter((r) => r.file === file)
          .map((r) => new vscode.DocumentHighlight(range(r), r.isDeclaration ? vscode.DocumentHighlightKind.Write : vscode.DocumentHighlightKind.Read));
      },
    }),

    vscode.languages.registerRenameProvider(SELECTOR, {
      async prepareRename(document, position) {
        await index.sync();
        const file = index.file(document);
        const at = ws.nameIndex(file, document.offsetAt(position));
        const target = at < 0 ? undefined : ws.targetOf(file, at);
        if (!target) throw new Error('There is no name to rename here.');
        const token = file.parsed.tokens[at];
        return { range: range({ file, start: token.start, end: token.end }), placeholder: token.text };
      },
      async provideRenameEdits(document, position, newName, token) {
        const target = await targetAt(document, position);
        if (!target) throw new Error('There is no name to rename here.');
        const renamed = ws.rename(target, newName);
        if (typeof renamed === 'string') throw new Error(renamed);
        const { edits, unsure } = renamed;
        if (unsure && !await compiles(document.uri, index, edits, token)) {
          throw new Error(`${unsure} other use${unsure === 1 ? '' : 's'} of this name could mean something else, so nothing was renamed.`);
        }
        const edit = new vscode.WorkspaceEdit();
        for (const e of edits) edit.replace(vscode.Uri.parse(e.file.id), range(e), e.text);
        return edit;
      },
    }),

    vscode.languages.registerTypeDefinitionProvider(SELECTOR, {
      async provideTypeDefinition(document, position) {
        const target = await targetAt(document, position);
        if (!target) return undefined;
        const file = index.file(document);
        const namespace = enclosingDecl(file.parsed, document.offsetAt(position))?.namespace ?? '';
        const type = target.kind === 'local' ? ws.bindingType(file, target.binding, namespace) : target.decls[0].decl.type ?? target.decls[0].decl.returns;
        const found = ws.typeDecl(type, target.kind === 'local' ? namespace : target.decls[0].decl.namespace);
        return found && isRealFile(found.file) ? declLocation(found) : undefined;
      },
    }),

    vscode.languages.registerImplementationProvider(SELECTOR, {
      async provideImplementation(document, position) {
        const target = await targetAt(document, position);
        if (target?.kind !== 'decls') return undefined;
        const { decl } = target.decls[0];
        const operation = decl.kind === 'operation' ? decl.simple : undefined;
        const name = operation ? decl.owner : decl.name;
        const last = name.slice(name.lastIndexOf('.') + 1);
        const out: vscode.Location[] = [];
        for (const file of ws.files.values()) {
          if (!isRealFile(file)) continue;
          for (const d of file.parsed.decls) {
            const of = d.kind === 'impl' ? d.name : d.kind === 'layer' ? d.type : undefined;
            if (!of || (of !== name && !of.endsWith(`.${last}`) && of !== last)) continue;
            const member = operation ? d.members.find((m) => m.simple === operation) : d;
            if (member) out.push(declLocation({ file, decl: member }));
          }
        }
        return out;
      },
    }),

    vscode.languages.registerCallHierarchyProvider(SELECTOR, {
      async prepareCallHierarchy(document, position) {
        const target = await targetAt(document, position);
        if (target?.kind !== 'decls') return undefined;
        return target.decls.filter((d) => isRealFile(d.file) && (d.decl.kind === 'fn' || d.decl.kind === 'operation')).map(hierarchyItem);
      },
      async provideCallHierarchyIncomingCalls(item) {
        await index.sync();
        const target = fromHierarchy(item);
        if (!target) return [];
        const callers = new Map<Decl, { from: Located; ranges: vscode.Range[] }>();
        for (const r of ws.references({ kind: 'decls', decls: [target], certain: true })) {
          if (r.isDeclaration) continue;
          const decl = enclosingDecl(r.file.parsed, r.start);
          if (!decl) continue;
          const entry = callers.get(decl) ?? { from: { file: r.file, decl }, ranges: [] };
          entry.ranges.push(range(r));
          callers.set(decl, entry);
        }
        return [...callers.values()].map((c) => new vscode.CallHierarchyIncomingCall(hierarchyItem(c.from), c.ranges));
      },
      async provideCallHierarchyOutgoingCalls(item) {
        await index.sync();
        const source = fromHierarchy(item);
        if (!source) return [];
        const { tokens } = source.file.parsed;
        const calls = new Map<Decl, { to: Located; ranges: vscode.Range[] }>();
        tokens.forEach((t, i) => {
          if (t.kind !== 'ident' || t.start < (source.decl.bodyStart ?? Infinity) || t.end > source.decl.end || !/^[(<{]$/.test(tokens[i + 1]?.text ?? '')) return;
          const target = ws.targetOf(source.file, i);
          if (target?.kind !== 'decls' || !target.certain) return;
          const to = target.decls[0];
          if ((to.decl.kind !== 'fn' && to.decl.kind !== 'operation') || !isRealFile(to.file)) return;
          const entry = calls.get(to.decl) ?? { to, ranges: [] };
          entry.ranges.push(range({ file: source.file, start: t.start, end: t.end }));
          calls.set(to.decl, entry);
        });
        return [...calls.values()].map((c) => new vscode.CallHierarchyOutgoingCall(hierarchyItem(c.to), c.ranges));
      },
    }),

    vscode.languages.registerInlayHintsProvider(SELECTOR, {
      onDidChangeInlayHints: index.onDidChange,
      async provideInlayHints(document, within) {
        await index.ready;
        return ws.typeHints(index.file(document), document.offsetAt(within.start), document.offsetAt(within.end))
          .map((h) => new vscode.InlayHint(document.positionAt(h.offset), `: ${h.type}`, vscode.InlayHintKind.Type));
      },
    }),

    vscode.languages.registerDocumentSemanticTokensProvider(SELECTOR, {
      async provideDocumentSemanticTokens(document, token) {
        await index.ready;
        const file = index.file(document);
        const builder = new vscode.SemanticTokensBuilder(LEGEND);
        const { tokens } = file.parsed;
        for (let i = 0; i < tokens.length; i++) {
          const t = tokens[i];
          if (t.kind !== 'ident' || isKeyword(t.text)) continue;
          if (token.isCancellationRequested) return undefined;
          const target = ws.targetOf(file, i);
          if (!target) continue;
          const [type, modifiers] = semanticType(target, t.start);
          if (type) builder.push(positions.range(file, t.start, t.end), type, modifiers);
        }
        return builder.build();
      },
    }, LEGEND),

    // The compiler's own answers are better. These stand in when it isn't there.
    vscode.languages.registerDefinitionProvider(SELECTOR, {
      async provideDefinition(document, position) {
        const target = await targetAt(document, position);
        if (!target || (serverRuns() && target.kind === 'decls' && target.decls.every((d) => !d.file.library))) return undefined;
        if (target.kind === 'local') return location({ file: target.file, start: target.binding.start, end: target.binding.end });
        return target.decls.filter((d) => isRealFile(d.file)).map(declLocation);
      },
    }),
    vscode.languages.registerHoverProvider(SELECTOR, {
      async provideHover(document, position) {
        if (serverRuns() && !/\/(?:package|workspace)\.blood$/.test(document.uri.path)) return undefined;
        const target = await targetAt(document, position);
        if (!target) return undefined;
        if (target.kind === 'local') {
          const type = ws.bindingType(target.file, target.binding, enclosingDecl(target.file.parsed, target.binding.start)?.namespace ?? '');
          return new vscode.Hover(markdown(`${target.binding.name}${type ? `: ${type}` : ''}`, ''));
        }
        return target.certain ? new vscode.Hover(markdown(target.decls[0].decl.signature, target.decls[0].decl.doc)) : undefined;
      },
    }),
    vscode.languages.registerDocumentSymbolProvider(SELECTOR, {
      provideDocumentSymbols(document) {
        if (serverRuns()) return undefined;
        const file = index.file(document);
        const symbol = (d: Decl): vscode.DocumentSymbol => {
          const s = new vscode.DocumentSymbol(d.name || '(unnamed)', '', SYMBOLS[d.kind], positions.range(file, d.start, d.end), positions.range(file, d.nameStart, d.nameEnd));
          s.children = d.members.map(symbol);
          return s;
        };
        return file.parsed.decls.map(symbol);
      },
    }),
  );
}

function semanticType(target: Target, offset: number): [string | undefined, string[]] {
  if (target.kind === 'local') return [target.binding.kind === 'parameter' ? 'parameter' : 'variable', target.binding.start === offset ? ['declaration'] : []];
  if (!target.certain) return [undefined, []];
  const { decl, file } = target.decls[0];
  const modifiers = decl.nameStart === offset ? ['declaration'] : [];
  if (file.library) modifiers.push('defaultLibrary');
  switch (decl.kind) {
    case 'fn': return [decl.owner ? 'method' : 'function', modifiers];
    case 'operation': return ['method', modifiers];
    case 'struct': return ['struct', modifiers];
    case 'enum': return ['enum', modifiers];
    case 'trait': case 'service': return ['interface', modifiers];
    case 'type': return ['type', modifiers];
    case 'field': return ['property', modifiers];
    case 'variant': return ['enumMember', modifiers];
    case 'const': return ['variable', [...modifiers, 'readonly']];
    default: return [undefined, []];
  }
}

export type { Reference };
