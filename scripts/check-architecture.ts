import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { sourceFiles } from "./locale-tools";

const root = resolve(import.meta.dir, "../src");
/** A folder may import only from itself and the places listed here. */
const LAYERS: Record<string, string[]> = {
  i18n: ["locales"],
  shared: ["prompts", "i18n"],
  prompts: ["shared", "i18n"],
  "backend/rules": ["backend/types.ts", "shared", "prompts", "i18n"],
  "backend/host": ["backend/types.ts", "backend/rules", "shared", "prompts", "i18n"],
  "backend/messages": ["backend", "shared", "prompts", "i18n"],
};
const BUNDLES = [{ entry: "host-backend.ts", forbidden: "ui" }, { entry: "host-frontend.ts", forbidden: "backend" }];
const HOST_HOOKS = /^spindle\.(on|onFrontendMessage|register\w*Interceptor)$/;
const HOOK_PLACES = ["host-backend.ts", "backend/events", "backend/interceptors", "backend/messages"];

const inside = (file: string, place: string) => file === place || file.startsWith(`${place}/`);
const name = (path: string) => relative(root, path).replaceAll("\\", "/");
const graph = new Map<string, Set<string>>();
const problems: string[] = [];

for (const path of sourceFiles(root)) {
  const from = name(path), imports = new Set<string>();
  graph.set(from, imports);
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const add = (specifier: string) => {
    if (!specifier.startsWith(".")) return;
    const base = resolve(dirname(path), specifier);
    const found = [`${base}.ts`, join(base, "index.ts"), base].find(existsSync);
    if (found && found.startsWith(root)) imports.add(name(found));
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) add(node.moduleSpecifier.text);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) add(node.argument.literal.text);
    else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(node.arguments[0]!)) add(node.arguments[0].text);
      if (HOST_HOOKS.test(node.expression.getText(source)) && !HOOK_PLACES.some((place) => inside(from, place))) problems.push(`${from} registers a host hook`);
      if (from !== "backend/host/messages.ts" && node.expression.getText(source) === "spindle.chat.getMessages") problems.push(`${from} must read chats through backend/host/messages.ts`);
      if (inside(from, "backend/rules") && node.expression.getText(source).startsWith("spindle.")) problems.push(`${from} calls the host`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

for (const [from, imports] of graph) for (const [layer, allowed] of Object.entries(LAYERS)) {
  if (!inside(from, layer)) continue;
  for (const to of imports) if (![layer, ...allowed].some((place) => inside(to, place))) problems.push(`${from} may not import ${to}`);
}

for (const { entry, forbidden } of BUNDLES) {
  const reached = new Map<string, string | null>([[entry, null]]);
  for (const [file] of reached) for (const to of graph.get(file) ?? []) if (!reached.has(to)) reached.set(to, file);
  for (const [file, by] of reached) if (inside(file, forbidden) && !inside(by ?? "", forbidden)) problems.push(`${entry} reaches ${file} through ${by}`);
}

const done = new Set<string>(), path: string[] = [];
const walk = (file: string): void => {
  if (path.includes(file)) { problems.push(`import cycle: ${[...path.slice(path.indexOf(file)), file].join(" > ")}`); return; }
  if (done.has(file)) return;
  path.push(file);
  for (const to of graph.get(file) ?? []) walk(to);
  path.pop();
  done.add(file);
};
for (const file of graph.keys()) walk(file);

if (problems.length) {
  for (const problem of [...new Set(problems)]) console.error(problem);
  process.exit(1);
}
console.log(`Architecture checked: ${graph.size} files, no cycles or forbidden imports.`);
