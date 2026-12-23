/**
 * SPLIT-2171: this repository is public, so openapi/openapi.json holds only the
 * backend operations the source calls. The rail runs the trimming script itself:
 * it fails when the file lists more than that (someone committed the backend's
 * full document) and when it lists less (a tool calls a route the file lacks).
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const ROOT = path.join(__dirname, '..');
const SPEC = path.join(ROOT, 'openapi', 'openapi.json');
type Operation = Record<string, unknown>;
const spec = JSON.parse(fs.readFileSync(SPEC, 'utf8')) as {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, unknown> };
};

/** Run a copy of the script against another document, so the committed file is never written. */
function trimCopy(document: unknown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-openapi-'));
  try {
    for (const sub of ['scripts', 'openapi']) fs.mkdirSync(path.join(dir, sub));
    fs.copyFileSync(path.join(ROOT, 'scripts', 'trim-openapi.mjs'), path.join(dir, 'scripts', 'trim-openapi.mjs'));
    for (const link of ['src', 'node_modules']) fs.symlinkSync(path.join(ROOT, link), path.join(dir, link));
    fs.writeFileSync(path.join(dir, 'input.json'), JSON.stringify(document));
    const run = spawnSync(process.execPath, ['scripts/trim-openapi.mjs', 'input.json'], { cwd: dir, encoding: 'utf8' });
    const target = path.join(dir, 'openapi', 'openapi.json');
    return { status: run.status, stderr: run.stderr, output: fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('the committed backend contract is only what this server uses', () => {
  it('matches the calls in src/ exactly', () => {
    const run = spawnSync(process.execPath, ['scripts/trim-openapi.mjs', '--check'], { cwd: ROOT, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('names no admin route and carries no prose', () => {
    expect(Object.keys(spec.paths).filter((name) => /admin/i.test(name))).toEqual([]);
    const operations = Object.values(spec.paths).flatMap((methods) => Object.values(methods));
    expect(operations.length).toBeGreaterThan(200);
    expect(operations.filter((op) => 'summary' in op || 'description' in op)).toEqual([]);
    expect(JSON.stringify([spec.paths, spec.components.schemas])).not.toMatch(/SPLIT-\d|\/admin/);
  });

  it('drops unused routes, methods, schemas and prose, back to the committed file', () => {
    const committed = fs.readFileSync(SPEC, 'utf8');
    const grown = JSON.parse(committed);
    grown.paths['/api/v1/admin/users'] = { get: { responses: { 200: { description: 'x', content: { 'application/json': { schema: { $ref: '#/components/schemas/AdminOnly' } } } } } } };
    grown.paths['/api/v1/bookings'].delete = { responses: {} };
    grown.paths['/api/v1/bookings'].post.summary = 'internal note';
    grown.components.schemas.AdminOnly = { type: 'object' };
    const run = trimCopy(grown);
    expect(run.stderr).toBe('');
    expect(run.output).toBe(committed);
  });

  it('keeps a schema property that is itself called description', () => {
    const listing = spec.components.schemas.Listing as { properties: Record<string, unknown> };
    expect(listing.properties.description).toEqual(expect.objectContaining({ type: 'string' }));
  });

  it('refuses, and writes nothing, when the document lacks a route the source calls', () => {
    const shrunk = JSON.parse(JSON.stringify(spec));
    delete shrunk.paths['/api/v1/bookings/quote'];
    const run = trimCopy(shrunk);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/POST \/api\/v1\/bookings\/quote \(src\/tools\/bookings\.ts:\d+\)/);
    expect(run.output).toBeNull();
  });
});
