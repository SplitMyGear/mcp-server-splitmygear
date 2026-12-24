/**
 * SPLIT-2171: cut the backend's OpenAPI document down to what this server uses.
 *
 * This repository is public and the backend's API map is not: the full document
 * names every route, the admin ones included. Only the operations the source
 * calls, and the schemas they reference, are committed, and without the prose
 * (`description`, `summary`), which carries the backend's internal notes.
 *
 *   node scripts/trim-openapi.mjs <backend openapi.json>   write openapi/openapi.json
 *   node scripts/trim-openapi.mjs --check                  exit 1 unless the committed file is exact
 *   node scripts/trim-openapi.mjs --list                   print the operations the source calls, as JSON
 *
 * The list of operations is read from the source, not kept by hand: every call
 * that passes an HTTP method and a path (`call('GET', `/bookings/${id}`)`), and
 * every path built on `backendBaseUrl()`. After adding a tool that calls a new
 * route, run the first form with a fresh backend document, then `npm run gen:api`.
 * A call whose path cannot be read this way stops the script: skipping it would
 * leave a route out of the contract and out of the admin check without a word.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const TARGET = path.join(ROOT, 'openapi', 'openapi.json');
const PREFIX = '/api/v1';
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** Functions that pass on a method and a path they are given: their callers are read instead. */
const WRAPPERS = new Set(['call', 'backendRequest', 'postMultipart']);
/** Takes a Redis command that is also an HTTP method; no backend call. */
const NOT_BACKEND = new Set(['warnUnavailable']);

function sourceFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === 'generated' ? [] : sourceFiles(full);
      return /\.tsx?$/.test(entry.name) ? [full] : [];
    });
}

/** What pathsOf answers for a part it cannot read. */
const UNKNOWN = null;

/** The strings an expression can be, with `{}` for each interpolated path segment, or UNKNOWN. */
function pathsOf(node, file) {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node)) return pathsOf(node.expression, file);
  if (ts.isConditionalExpression(node)) return [...pathsOf(node.whenTrue, file), ...pathsOf(node.whenFalse, file)];
  if (ts.isIdentifier(node)) {
    const initializer = localConst(node);
    const values = initializer ? pathsOf(initializer, file) : literalsOfParameter(node);
    return values.length > 0 ? values : [UNKNOWN];
  }
  if (!ts.isTemplateExpression(node)) return [UNKNOWN];
  let heads = [node.head.text];
  for (const span of node.templateSpans) {
    // Anything glued onto a segment (`/rentals${qs(...)}`) is the query string.
    const literal = ts.isConditionalExpression(span.expression) || ts.isIdentifier(span.expression) ? pathsOf(span.expression, file) : [];
    heads = heads.flatMap((head) => {
      if (head.includes('?') || (head !== '' && !head.endsWith('/'))) return [head.includes('?') ? head : `${head}?`];
      const values = literal.length > 0 && !literal.includes(UNKNOWN) ? literal : ['{}'];
      return values.map((value) => `${head}${value}${span.literal.text}`);
    });
  }
  return heads;
}

/** `const name = ...` in the nearest enclosing block, if there is one. */
function localConst(identifier) {
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === identifier.text) return declaration.initializer;
      }
    }
  }
  return undefined;
}

/** The values of a parameter typed as a union of strings (`action: 'publish' | 'archive'`). */
function literalsOfParameter(identifier) {
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    if (!ts.isFunctionLike(scope)) continue;
    const parameter = scope.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === identifier.text);
    if (!parameter) continue;
    const types = parameter.type && ts.isUnionTypeNode(parameter.type) ? parameter.type.types : [];
    return types.every((t) => ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) ? types.map((t) => t.literal.text) : [];
  }
  return [];
}

function methodsOf(node) {
  if (ts.isStringLiteralLike(node)) return METHODS.has(node.text) ? [node.text] : [];
  if (ts.isConditionalExpression(node)) return [...methodsOf(node.whenTrue), ...methodsOf(node.whenFalse)];
  return [];
}

/** The `method:` of a fetch init object, or GET. */
function fetchMethod(init) {
  if (!init || !ts.isObjectLiteralExpression(init)) return 'GET';
  const property = init.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'method');
  return property ? (methodsOf(property.initializer)[0] ?? UNKNOWN) : 'GET';
}

/** Every operation the source calls, as { method, path, where }. */
function calledOperations() {
  const operations = [];
  const unreadable = [];
  for (const file of sourceFiles(SRC)) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const add = (method, raw, node) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      const where = `${path.relative(ROOT, file)}:${line + 1}`;
      const clean = raw?.split('?')[0];
      if (!method || !clean || !/^\/[^/{]/.test(clean)) unreadable.push(`${node.getText().split('\n')[0].slice(0, 100)} (${where})`);
      else operations.push({ method, path: `${PREFIX}${clean}`, where });
    };
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const [first, second] = node.arguments;
        const callee = ts.isIdentifier(node.expression) ? node.expression.text : undefined;
        if (first && second && !NOT_BACKEND.has(callee)) {
          const methods = methodsOf(first);
          for (const method of methods) for (const raw of pathsOf(second, source)) add(method, raw, node);
          const sendsRequest = callee === 'call' || callee === 'backendRequest';
          if (sendsRequest && methods.length === 0 && !WRAPPERS.has(enclosingFunctionName(node))) add(UNKNOWN, UNKNOWN, node);
        }
        if (callee === 'postMultipart') for (const raw of pathsOf(first, source)) add('POST', raw, node);
      }
      // `${backendBaseUrl()}/upload`: called with fetch, or handed out as a link.
      if (ts.isTemplateExpression(node) && node.head.text === '' && node.templateSpans[0].expression.getText().startsWith('backendBaseUrl()')) {
        const isFetch = ts.isCallExpression(node.parent) && node.parent.expression.getText() === 'fetch';
        const method = isFetch ? fetchMethod(node.parent.arguments[1]) : 'GET';
        if (!WRAPPERS.has(enclosingFunctionName(node))) for (const raw of pathsOf(node, source)) add(method, raw?.replace(/^\{\}/, ''), node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  if (unreadable.length > 0) throw new Error(`Cannot tell which route these calls use; write the path as a literal or a template:\n  ${unreadable.join('\n  ')}`);
  return operations;
}

function enclosingFunctionName(node) {
  for (let scope = node.parent; scope; scope = scope.parent) if (ts.isFunctionLike(scope)) return scope.name?.getText();
  return undefined;
}

/**
 * The document paths one called path names. An interpolated segment is normally
 * a path parameter; where the document has none there (`/{id}/${action}`) it
 * stands for each literal the route family offers under that method.
 */
function matchingPaths(document, { method, path: called }) {
  const wanted = called.split('/');
  const candidates = Object.keys(document.paths).filter((name) => document.paths[name][method.toLowerCase()]);
  const matches = (name, loose) => {
    const segments = name.split('/');
    return (
      segments.length === wanted.length &&
      segments.every((segment, i) => {
        const isParameter = segment.startsWith('{');
        return wanted[i] === '{}' ? isParameter || loose : segment === wanted[i];
      })
    );
  };
  const exact = candidates.filter((name) => matches(name, false));
  return exact.length > 0 ? exact : candidates.filter((name) => matches(name, true));
}

function references(value, found) {
  if (Array.isArray(value)) value.forEach((item) => references(item, found));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === '$ref' && typeof item === 'string') found.add(item.replace('#/components/schemas/', ''));
      else references(item, found);
    }
  }
  return found;
}

/**
 * Drop the prose. A schema PROPERTY called "description" is an object, so only
 * strings go. A response must keep the key to stay valid OpenAPI.
 */
function withoutProse(value, parentKey) {
  if (Array.isArray(value)) return value.map((item) => withoutProse(item));
  if (!value || typeof value !== 'object') return value;
  const kept = {};
  for (const [key, item] of Object.entries(value)) {
    if ((key === 'description' || key === 'summary') && typeof item === 'string') {
      if (key === 'description' && parentKey === 'response') kept[key] = '';
      continue;
    }
    kept[key] = key === 'responses' ? Object.fromEntries(Object.entries(item).map(([status, r]) => [status, withoutProse(r, 'response')])) : withoutProse(item);
  }
  return kept;
}

function trim(document) {
  const paths = {};
  const missing = [];
  for (const operation of calledOperations()) {
    const names = matchingPaths(document, operation);
    if (names.length === 0) missing.push(`${operation.method} ${operation.path} (${operation.where})`);
    for (const name of names) {
      if (name.split('/').includes('admin')) throw new Error(`${name} is an admin route and must not be published (${operation.where})`);
      paths[name] ??= {};
      paths[name][operation.method.toLowerCase()] = document.paths[name][operation.method.toLowerCase()];
    }
  }
  if (missing.length > 0) throw new Error(`Not in the document:\n  ${missing.join('\n  ')}`);

  const schemas = {};
  const queue = [...references(paths, new Set())];
  while (queue.length > 0) {
    const name = queue.pop();
    if (schemas[name]) continue;
    if (!document.components.schemas[name]) throw new Error(`Schema ${name} is referenced but not defined`);
    schemas[name] = document.components.schemas[name];
    queue.push(...references(schemas[name], new Set()));
  }
  // Keep the document's own order, so the result does not depend on the source's.
  const inOrder = (kept, all) => Object.fromEntries(Object.keys(all).filter((key) => kept[key]).map((key) => [key, kept[key]]));
  for (const name of Object.keys(paths)) paths[name] = inOrder(paths[name], document.paths[name]);
  return {
    ...document,
    paths: withoutProse(inOrder(paths, document.paths)),
    components: { ...document.components, schemas: withoutProse(inOrder(schemas, document.components.schemas)) },
  };
}

function main() {
  const [argument] = process.argv.slice(2);
  if (!argument) throw new Error('Usage: node scripts/trim-openapi.mjs <backend openapi.json> | --check | --list');
  if (argument === '--list') {
    process.stdout.write(`${JSON.stringify(calledOperations())}\n`);
    return;
  }
  const check = argument === '--check';
  const input = fs.readFileSync(check ? TARGET : argument, 'utf8');
  const output = `${JSON.stringify(trim(JSON.parse(input)), null, 2)}\n`;
  if (check) {
    if (input !== output) throw new Error('openapi/openapi.json lists operations or schemas this server does not use. Run the script on it to trim them.');
    return;
  }
  fs.writeFileSync(TARGET, output);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
  process.exitCode = 1;
}
