/**
 * Reads the public API of the package with the TypeScript compiler, for the surface snapshot
 * and TSDoc tests (FC-040).
 *
 * An entry point is a module file; its surface is every name it exports, types included, with
 * the kind of declaration behind each name. The TSDoc check reports every exported name without
 * a doc comment, and every public method of an exported class or interface without one.
 */
import ts from 'typescript';

/** The kinds of declaration an exported name can stand for. Names with several declarations join them with `+`. */
export type ExportKind = 'class' | 'const' | 'enum' | 'function' | 'interface' | 'let' | 'namespace' | 'type' | 'other';

/** Exported names of one entry point mapped to their kinds, sorted by name. */
export type EntrySurface = Record<string, string>;

/** Entry point name (for example `./github`) mapped to its surface. */
export type ApiSurface = Record<string, EntrySurface>;

/** Differences between a committed snapshot and the current surface, each as `entry name` strings. */
export interface SurfaceDiff {
  readonly added: string[];
  readonly removed: string[];
  readonly changed: string[];
}

/** Creates a program over the entry files with the compiler options of `tsconfigPath`. */
export function createApiProgram(tsconfigPath: string, entryFiles: readonly string[]): ts.Program {
  const config = ts.getParsedCommandLineOfConfigFile(tsconfigPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  });
  if (config === undefined) throw new Error(`cannot read ${tsconfigPath}`);
  return ts.createProgram([...entryFiles], config.options);
}

/** The exported symbols of one module file, following re-exports to the declaring symbol. */
function exportsOf(program: ts.Program, file: string): { name: string; symbol: ts.Symbol }[] {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  if (source === undefined) throw new Error(`not in the program: ${file}`);
  const moduleSymbol = checker.getSymbolAtLocation(source);
  if (moduleSymbol === undefined) throw new Error(`not a module: ${file}`);
  return checker.getExportsOfModule(moduleSymbol).map((exported) => ({
    name: exported.name,
    symbol: exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported,
  }));
}

function declarationKind(declaration: ts.Declaration): ExportKind {
  if (ts.isSourceFile(declaration) || ts.isModuleDeclaration(declaration)) return 'namespace';
  if (ts.isFunctionDeclaration(declaration)) return 'function';
  if (ts.isClassDeclaration(declaration)) return 'class';
  if (ts.isInterfaceDeclaration(declaration)) return 'interface';
  if (ts.isTypeAliasDeclaration(declaration)) return 'type';
  if (ts.isEnumDeclaration(declaration)) return 'enum';
  if (ts.isVariableDeclaration(declaration)) {
    return ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const ? 'const' : 'let';
  }
  return 'other';
}

function kindOf(symbol: ts.Symbol): string {
  const kinds = new Set((symbol.declarations ?? []).map(declarationKind));
  return kinds.size === 0 ? 'other' : [...kinds].sort().join('+');
}

/** Lists every exported name of each entry point with its kind. `entries` maps entry names to module files. */
export function readSurface(program: ts.Program, entries: Readonly<Record<string, string>>): ApiSurface {
  const surface: ApiSurface = {};
  for (const [entry, file] of Object.entries(entries)) {
    const names = exportsOf(program, file).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    surface[entry] = Object.fromEntries(names.map(({ name, symbol }) => [name, kindOf(symbol)]));
  }
  return surface;
}

/** Compares a committed snapshot with the current surface. */
export function diffSurface(expected: ApiSurface, actual: ApiSurface): SurfaceDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const entry of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    const before = expected[entry] ?? {};
    const after = actual[entry] ?? {};
    for (const name of Object.keys(after)) {
      if (!Object.hasOwn(before, name)) added.push(`${entry} ${name}`);
      else if (before[name] !== after[name]) changed.push(`${entry} ${name}: ${before[name]} -> ${after[name]}`);
    }
    for (const name of Object.keys(before)) {
      if (!Object.hasOwn(after, name)) removed.push(`${entry} ${name}`);
    }
  }
  return { added, removed, changed };
}

function hasDoc(symbol: ts.Symbol, checker: ts.TypeChecker): boolean {
  return ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim() !== '';
}

function isPublicMember(member: ts.ClassElement | ts.TypeElement): boolean {
  if (member.name !== undefined && ts.isPrivateIdentifier(member.name)) return false;
  const flags = ts.getCombinedModifierFlags(member as ts.Declaration);
  return (flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) === 0;
}

/** Undocumented methods and accessors of an exported class or interface, as `Owner.method`. */
function undocumentedMethods(owner: string, declaration: ts.Declaration, checker: ts.TypeChecker): string[] {
  if (!ts.isClassDeclaration(declaration) && !ts.isInterfaceDeclaration(declaration)) return [];
  const missing: string[] = [];
  for (const member of declaration.members) {
    const isMethod =
      ts.isMethodDeclaration(member) || ts.isMethodSignature(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member);
    if (!isMethod || member.name === undefined || !isPublicMember(member)) continue;
    const symbol = checker.getSymbolAtLocation(member.name);
    if (symbol === undefined || !hasDoc(symbol, checker)) missing.push(`${owner}.${member.name.getText()}`);
  }
  return missing;
}

/**
 * Lists public API without a TSDoc comment, as `entry name` strings: every exported name except
 * namespaces (their modules must be entry points of their own; see {@link strayNamespaces}), and
 * every public method or accessor of an exported class or interface. Constructors are covered by
 * their class's comment.
 */
export function findUndocumented(program: ts.Program, entries: Readonly<Record<string, string>>): string[] {
  const checker = program.getTypeChecker();
  const missing = new Set<string>();
  for (const [entry, file] of Object.entries(entries)) {
    for (const { name, symbol } of exportsOf(program, file)) {
      if (kindOf(symbol) === 'namespace') continue;
      if (!hasDoc(symbol, checker)) missing.add(`${entry} ${name}`);
      for (const declaration of symbol.declarations ?? []) {
        for (const method of undocumentedMethods(name, declaration, checker)) missing.add(`${entry} ${method}`);
      }
    }
  }
  return [...missing].sort();
}

/**
 * Lists namespace exports whose module is not one of the entry files, as `entry name` strings.
 * Such a namespace's names would be neither pinned nor checked for TSDoc.
 */
export function strayNamespaces(program: ts.Program, entries: Readonly<Record<string, string>>): string[] {
  const entryFiles = new Set(Object.values(entries).map((file) => program.getSourceFile(file)?.fileName));
  const stray: string[] = [];
  for (const [entry, file] of Object.entries(entries)) {
    for (const { name, symbol } of exportsOf(program, file)) {
      if (kindOf(symbol) !== 'namespace') continue;
      const modules = (symbol.declarations ?? []).filter(ts.isSourceFile);
      if (modules.length === 0 || modules.some((module) => !entryFiles.has(module.fileName))) stray.push(`${entry} ${name}`);
    }
  }
  return stray.sort();
}
