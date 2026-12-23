/**
 * SPLIT-2171: a tool's annotations are what a client goes by when it decides whether to ask the
 * person first, so they must not be milder than what the call does.
 *
 * Nothing here is a list of tools someone has to remember: every registered handler is run with
 * arguments generated from its own input schema (each option of every enum and flag in turn), for
 * every role, against a recording backend. A new tool is therefore held to its real method and
 * path, and one the generator cannot drive to a write fails until it is given a sample.
 */
export {};

const calls: Array<{ method: string; path: string }> = [];
jest.mock('../src/lib/backend-client', () => {
  class BackendApiError extends Error {
    constructor(public status: number, message: string) { super(message); }
  }
  return {
    BackendApiError,
    backendBaseUrl: () => 'https://api.test/api/v1',
    backendRequest: async (method: string, path: string) => {
      calls.push({ method, path });
      // What the few tools that read before they write look for.
      const id = '11111111-1111-4111-8111-111111111111';
      return { id, isActive: true, priceUnit: 'fixed', booking: { id, experience: { hostId: 'someone-else' } }, routes: [{ id, source: 'library' }] };
    },
  };
});

import { spawnSync } from 'child_process';
import path from 'path';
import { ALL_TOOLS } from '../src/tools/defs';
import { call } from '../src/tools/_shared';
import { ok } from '../src/tools/registry';
import type { ToolContext, ToolDef } from '../src/tools/registry';
import { servedInputSchema } from './helpers/served-schema';

type Schema = { type?: string | string[]; enum?: unknown[]; const?: unknown; format?: string; pattern?: string; minimum?: number; exclusiveMinimum?: number; minLength?: number; minItems?: number; items?: Schema; properties?: Record<string, Schema>; required?: string[]; anyOf?: Schema[]; oneOf?: Schema[] };
type Args = Record<string, unknown>;

const ID = '22222222-2222-4222-8222-222222222222';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]).toString('base64');
const soon = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** Arguments the schema alone does not explain (a file's bytes, fields that exclude each other). */
const SAMPLES: Record<string, Args | Args[]> = {
  add_calendar_feed: { listingId: ID, url: 'https://calendar.example/feed.ics' },
  add_fleet_units: [{ listingId: ID, count: 1, label: 'Unit' }, { listingId: ID, count: 3, label: 'Unit' }],
  apply_dynamic_pricing: { listingId: ID },
  book_service: { serviceId: ID, scheduledAt: `${soon(3)}T17:00:00Z` },
  create_rate_rule: { listingId: ID, name: 'Summer', startDate: soon(10), endDate: soon(20), nightlyRate: 60 },
  create_route: { name: 'Loop', activityType: 'hike' },
  detach_route_from_listing: { listingId: ID, routeId: '11111111-1111-4111-8111-111111111111' },
  import_gpx_route: { name: 'Loop', activityType: 'hike', gpx: '<gpx><trk><trkseg><trkpt lat="45" lon="-93"/><trkpt lat="45.1" lon="-93.1"/></trkseg></trk></gpx>' },
  log_unit_maintenance: { unitId: ID, kind: 'service', description: 'Oil change' },
  apply_starter_seasons: { listingId: ID, year: new Date().getUTCFullYear() },
  update_rate_rule: { ruleId: ID, ratePct: 10 },
  upload_file: { folder: 'general', contentType: 'image/jpeg', base64: JPEG },
  upload_handoff_photos: { bookingId: ID, type: 'RETURN', photos: [{ base64: JPEG }] },
};

function sample(schema: Schema, name: string): unknown {
  const options = schema.anyOf ?? schema.oneOf;
  if (options) return sample(options.find((o) => o.type !== 'null') ?? options[0], name);
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') : schema.type;
  if (type === 'boolean') return true;
  if (type === 'number' || type === 'integer') return Math.max(schema.minimum ?? 1, schema.exclusiveMinimum !== undefined ? schema.exclusiveMinimum + 1 : 1);
  if (type === 'array') return Array.from({ length: Math.max(1, schema.minItems ?? 0) }, () => sample(schema.items ?? {}, name));
  if (type === 'object') return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, v]) => [k, sample(v, k)]));
  if (schema.format === 'uuid') return ID;
  if (schema.format === 'uri') return 'https://blob.example/file.jpg';
  if (/time/i.test(name) && schema.pattern) return /end|out/i.test(name) ? '17:00' : '09:00';
  if (/^(checkOut|endDate|expiryDate|to|until)$/.test(name)) return soon(5);
  if (/date|checkIn|^from$/i.test(name)) return soon(3);
  return 'x'.repeat(Math.max(20, schema.minLength ?? 0));
}

/** One call with every argument, one with only the required ones, and one per option of each enum and flag. */
function argumentSets(tool: ToolDef): Args[] {
  const schema = servedInputSchema(tool.inputSchema) as Schema;
  const properties = schema.properties ?? {};
  const all = sample(schema, tool.name) as Args;
  const required = Object.fromEntries(Object.entries(all).filter(([k]) => schema.required?.includes(k)));
  const bases = [all, required, ...[SAMPLES[tool.name] ?? []].flat()];
  const sets = [...bases];
  for (const [key, prop] of Object.entries(properties)) {
    const options = prop.enum ?? (prop.type === 'boolean' ? [true, false] : []);
    for (const option of options) for (const base of bases) sets.push({ ...base, [key]: option });
    // One optional field at a time, for a tool that refuses some combinations.
    if (!schema.required?.includes(key)) sets.push({ ...required, [key]: all[key] });
  }
  return sets;
}

const ROLES: ToolContext[] = ['renter', 'vendor_owner', 'admin'].map((role) => ({ role, userId: ID, token: 'h.p.s', kind: 'oauth' }));

async function writesOf(tool: ToolDef): Promise<string[]> {
  calls.length = 0;
  for (const args of argumentSets(tool)) for (const ctx of ROLES) await tool.handler(args as never, ctx).catch(() => undefined);
  const seen = calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}`);
  return [...new Set(seen)].sort();
}

/**
 * The only calls a tool may make without `destructiveHint`: each adds something of its own and changes
 * nothing that is already there. Whatever is not here has to be destructive, so a new tool on a route
 * nobody has looked at (`POST /x/:id/cancel`, `/void`, `/bulk-remove`, any PUT, PATCH or DELETE) fails.
 */
const ADDITIVE: ReadonlySet<string> = new Set([
  'POST /bookings', // awaits payment; released by itself if unpaid
  'POST /bookings/:id/reschedule-proposal', // the renter answers it
  'POST /bookings/quote',
  'POST /calendar-feeds/:id/sync', // the nightly sync run early: touches only holds that this feed made
  'POST /chat/conversations',
  'POST /chat/conversations/:id/messages',
  'POST /chat/conversations/:id/read', // clears an unread mark
  'POST /claims/:id/evidence',
  'POST /dynamic-pricing/recommendations/:id', // suggestions only; applying them is another tool
  'POST /fleet/listings/:id/units',
  'POST /fleet/listings/:id/units/bulk',
  'POST /gear-guide/bookings/:id/ask',
  'POST /gear-guide/listings/:id/gaps/:id/answer',
  'POST /gear-guide/listings/:id/items',
  'POST /insurance-policies',
  'POST /packages',
  'POST /packages/:id/schedules',
  'POST /packages/bookings',
  'POST /packages/bookings/:id/checkout-session', // a page where the person pays
  'POST /payments/checkout-session', // same
  'POST /payments/listings/:id/promote', // same
  'POST /rentals',
  'POST /rentals/:id/blackout-dates',
  'POST /rentals/:id/duplicate',
  'POST /rentals/:id/rate-rules',
  'POST /rentals/:id/routes',
  'POST /reviews', // the author can edit or delete it
  'POST /routes',
  'POST /routes/import/gpx',
  'POST /saved-trips',
  'POST /search-alerts',
  'POST /services',
  'POST /services/bookings',
  'POST /trips/email-plan', // to the user's own address only
  'POST /trust/refresh-score', // recomputes a score
  'POST /upload',
  'POST /users/resend-verification', // to the user's own address only
  'POST /vendors/waivers', // renters are asked to sign it only once Splitt has approved it
]);
const mustAsk = (write: string) => !ADDITIVE.has(write);

/** Calls that do change something, by tools a client may still run without asking, and why. */
const HARMLESS: Record<string, string> = {
  confirm_vendor_stripe: 're-reads the Stripe status and moves the user\'s own onboarding step on',
  mark_notifications_read: 'only clears an unread mark',
  toggle_favorite: 'adds to or removes from the user\'s own saved list, set back the same way',
  toggle_search_alert: 'pauses or resumes the user\'s own alert, set back the same way',
};

/** Tools that POST to ask a question: nothing is stored. */
const READ_BY_POST = /^POST \/(bookings\/quote|ai\/(draft-message|generate-description|generate-listing|improve-title|plan-trip))$/;

/** Writes left in the source that no tool reaches. */
const NO_TOOL: ReadonlySet<string> = new Set([
  'PUT /bookings/:id/status', // bookingTools.cancelBooking: the tool has handed over a link since SPLIT-1924
]);

const effects = new Map<string, string[]>();

beforeAll(async () => {
  (global as unknown as { fetch: unknown }).fetch = async (url: string, init?: { method?: string }) => {
    calls.push({ method: init?.method ?? 'GET', path: String(url).replace('https://api.test/api/v1', '') });
    return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) };
  };
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const tool of ALL_TOOLS) effects.set(tool.name, await writesOf(tool));
}, 60_000);

const find = (name: string) => ALL_TOOLS.find((t) => t.name === name)!;

it('drives every tool that is not read-only to a real write', () => {
  const undriven = ALL_TOOLS.filter((t) => !t.annotations.readOnlyHint && t.name !== 'get_calendar_subscription_url' && effects.get(t.name)!.length === 0);
  expect(undriven.map((t) => t.name)).toEqual([]);
});

// The other half: a write behind a condition the generator never meets would otherwise go unseen.
it('sees every write in src/tools made by some tool', () => {
  const run = spawnSync(process.execPath, ['scripts/trim-openapi.mjs', '--list'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  expect(run.stderr).toBe('');
  const inSource = (JSON.parse(run.stdout) as Array<{ method: string; path: string; where: string }>)
    .filter((op) => op.method !== 'GET' && op.where.startsWith('src/tools/'))
    .map((op) => `${op.method} ${op.path.replace('/api/v1', '').replaceAll('{}', ':id')}`);
  expect(inSource.length).toBeGreaterThan(100);
  const driven = [...effects.values()].flat();
  const unseen = [...new Set(inSource)].filter((op) => {
    const pattern = new RegExp(`^${op.replaceAll(':id', '[^/]+')}$`);
    return !driven.some((write) => pattern.test(write));
  });
  expect(unseen).toEqual([...NO_TOOL]);
});

it('every additive route is still used', () => {
  const driven = new Set([...effects.values()].flat());
  expect([...ADDITIVE].filter((write) => !driven.has(write))).toEqual([]);
});

// The rule itself, on tools that do not exist.
describe('a tool that says too little is caught', () => {
  const fake = (method: 'POST' | 'PUT' | 'DELETE', route: string) =>
    ({ ...find('create_search_alert'), name: 'fake', inputSchema: {}, handler: async () => { await call(method, route); return ok({}); } }) as unknown as ToolDef;
  it.each([
    ['POST', `/bookings/${ID}/cancel`], ['POST', `/bookings/${ID}/void`], ['POST', '/rentals/bulk-remove'], ['POST', `/rentals/remove/${ID}`],
    ['PUT', '/users/profile'], ['DELETE', `/reviews/${ID}`],
  ] as const)('%s %s', async (method, route) => {
    expect((await writesOf(fake(method, route))).filter(mustAsk)).toHaveLength(1);
  });
  it('while adding a review is not', async () => {
    expect((await writesOf(fake('POST', '/reviews'))).filter(mustAsk)).toEqual([]);
  });
});

it('a read-only tool writes nothing', () => {
  const offenders = ALL_TOOLS.filter((t) => t.annotations.readOnlyHint)
    .map((t) => ({ name: t.name, writes: effects.get(t.name)!.filter((w) => !READ_BY_POST.test(w)) }))
    .filter((t) => t.writes.length > 0);
  expect(offenders).toEqual([]);
});

it('a tool that overwrites, removes, sends off or finalises something is destructive', () => {
  const offenders = ALL_TOOLS.filter((t) => !t.annotations.readOnlyHint && !t.annotations.destructiveHint && !(t.name in HARMLESS))
    .map((t) => ({ name: t.name, writes: effects.get(t.name)!.filter(mustAsk) }))
    .filter((t) => t.writes.length > 0);
  expect(offenders).toEqual([]);
});

it('every exception is still needed', () => {
  const stale = Object.keys(HARMLESS).filter((name) => !effects.get(name)?.some(mustAsk) || find(name).annotations.destructiveHint);
  expect(stale).toEqual([]);
});

// Effects the method and path do not show; each was read from the backend.
it.each([
  ['create_message_template', 'its text goes to every later renter by itself'],
  ['add_calendar_feed', 'an outside calendar keeps blocking the listing'],
  ['upload_handoff_photos', 'return photos let the host complete the rental'],
  ['request_payout', 'moves money'],
  ['open_dispute', 'cannot be withdrawn'],
  ['file_damage_claim', 'cannot be withdrawn'],
  ['file_incidental_charge', 'bills the renter'],
  ['review_service', 'cannot be edited'],
  ['set_notification_preference', 'turns a kind of notice off'],
  ['set_report_subscription', 'turns the report emails off'],
])('%s is destructive: %s', (name) => {
  expect(find(name).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
});

it.each(['request_payout', 'upload_handoff_photos', 'file_incidental_charge', 'toggle_favorite', 'toggle_search_alert'])('%s is not offered as safe to repeat', (name) => {
  expect(find(name).annotations.idempotentHint).toBe(false);
});
