/**
 * SPLIT-2171: rules for what a connection may do by itself. Final or legally
 * binding answers are completed in the web app, a private calendar link belongs
 * to the booking-operations permission, and the consent page says what each
 * permission covers.
 */
export {};

const mockBackendRequest = jest.fn();
jest.mock('../src/lib/backend-client', () => {
  class BackendApiError extends Error {
    status: number;
    constructor(status: number, message: string) { super(message); this.name = 'BackendApiError'; this.status = status; }
  }
  return { BackendApiError, backendRequest: (...args: unknown[]) => mockBackendRequest(...args), backendBaseUrl: () => 'https://api.test/api/v1' };
});

import { respondToRescheduleProposal, cancelExperienceBooking, bookExperience } from '../src/tools/defs/renter';
import { signWaiver } from '../src/tools/defs/compliance';
import { startStripeConnectOnboarding, updateExperienceBookingStatus } from '../src/tools/defs/vendor';
import { signVendorAgreement, startVendorStripeOnboarding, getVendorAgreement } from '../src/tools/defs/vendor-onboarding';
import { getCalendarSubscriptionUrl, rotateCalendarSubscriptionUrl } from '../src/tools/defs/calendar-feeds';
import { SCOPE_DESCRIPTIONS } from '../src/lib/oauth/scopes';
import { isToolAllowed, type ToolContext, type ToolScope } from '../src/tools/registry';
import { requestPayout } from '../src/tools/defs/vendor-extras';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';

const T = 'h.p.s';
const B = '11111111-1111-4111-8111-111111111111';
const HOST = '22222222-2222-4222-8222-222222222222';
const GUEST = '33333333-3333-4333-8333-333333333333';

function payload(result: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? '{}');
}
const writes = () => mockBackendRequest.mock.calls.filter(([method]) => method !== 'GET');

beforeEach(() => {
  mockBackendRequest.mockReset();
  mockBackendRequest.mockResolvedValue({ ok: 1 });
});

describe('reschedule answers are completed in the web app', () => {
  it('accept makes no backend call and links to the renter booking', async () => {
    const result = await respondToRescheduleProposal.handler({ bookingId: B, action: 'accept' }, { token: T, role: 'renter' });
    expect(mockBackendRequest).not.toHaveBeenCalled();
    expect(payload(result)).toMatchObject({ requiresUserConfirmation: true, confirmUrl: `https://go-splitt.com/bookings?b=${B}` });
    expect(payload(result).message).toMatch(/^Nothing was accepted/);
    expect(respondToRescheduleProposal.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  // go-splitt.com/bookings loads a vendor account's own listings' bookings, so the proposal never shows there.
  it.each(['vendor', 'vendor_owner', 'vendor_manager', 'vendor_staff'])('sends a %s account to the phone app, not to a page without the proposal', async (role) => {
    for (const [action, unchanged] of [['accept', /^Nothing was accepted\./], ['decline', /^Nothing was declined and the booking was not cancelled\./]] as const) {
      const body = payload(await respondToRescheduleProposal.handler({ bookingId: B, action }, { token: T, role }));
      expect(body).toMatchObject({ requiresUserConfirmation: true, supportUrl: 'https://go-splitt.com/contact' });
      expect(body).not.toHaveProperty('confirmUrl');
      expect(body.message).toMatch(unchanged);
      expect(body.message).toMatch(/phone app: switch it to renting/);
    }
    expect(mockBackendRequest).not.toHaveBeenCalled();
  });

  it.each(['admin', undefined])('still links role %s to the renter list, which shows its own bookings', async (role) => {
    const body = payload(await respondToRescheduleProposal.handler({ bookingId: B, action: 'accept' }, { token: T, role }));
    expect(body.confirmUrl).toBe(`https://go-splitt.com/bookings?b=${B}`);
  });
});

describe('vendor agreement and payout setup are completed in the web app', () => {
  it.each([
    ['sign_vendor_agreement', () => signVendorAgreement.handler({ signature: 'Ada Lovelace' } as never, { token: T })],
    ['start_vendor_stripe_onboarding', () => startVendorStripeOnboarding.handler({}, { token: T })],
  ])('%s makes no backend call and links to the onboarding page', async (_name, run) => {
    const result = await run();
    expect(mockBackendRequest).not.toHaveBeenCalled();
    expect(payload(result)).toMatchObject({ requiresUserConfirmation: true, confirmUrl: 'https://go-splitt.com/vendor/onboarding' });
    expect(payload(result).message).toMatch(/^Nothing was/);
  });

  it('asks for no signature, and the terms step points at the web page', async () => {
    expect(Object.keys(signVendorAgreement.inputSchema)).toEqual([]);
    mockBackendRequest.mockResolvedValue({ id: B, name: 'Vendor Agreement', content: '<p>Terms</p>', version: 2 });
    const res = payload(await getVendorAgreement.handler({}, { token: T }));
    expect(res.nextStep).toMatch(/sign_vendor_agreement/);
    expect(res.nextStep).not.toMatch(/type their full legal name, call/);
  });
});

describe('the vendor agreement is not signed through the waiver tool', () => {
  const sign = (waiverId: string, role: string) => signWaiver.handler({ kind: 'platform', waiverId, signature: 'Ada Lovelace' }, { token: T, role });
  beforeEach(() => mockBackendRequest.mockResolvedValue({ id: B, version: 2, requiredFor: 'vendor' }));

  it.each([['renter', '/vendor/onboarding'], ['vendor_owner', '/vendor']])('links a %s to %s and writes nothing', async (role, path) => {
    expect(payload(await sign(B, role))).toMatchObject({ requiresUserConfirmation: true, confirmUrl: `https://go-splitt.com${path}` });
    expect(writes()).toEqual([]);
  });

  it('signs any other platform waiver', async () => {
    mockBackendRequest.mockResolvedValue({ id: HOST, requiredFor: 'all' });
    await sign(HOST, 'renter');
    expect(writes()).toEqual([['POST', `/waivers/${HOST}/agree`, expect.anything()]]);
  });

  it('signs nothing when the waiver cannot be read', async () => {
    mockBackendRequest.mockRejectedValue(new Error('down'));
    expect((await sign(HOST, 'renter')).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
});

it('payout setup for an active vendor is completed on the payouts page', async () => {
  const result = await startStripeConnectOnboarding.handler({}, { token: T, role: 'vendor_owner' });
  expect(mockBackendRequest).not.toHaveBeenCalled();
  expect(payload(result)).toMatchObject({ requiresUserConfirmation: true, confirmUrl: 'https://go-splitt.com/vendor/payouts' });
});

it('payout setup tells an admin why it cannot be done, since the payouts page is closed to them', async () => {
  const result = await startStripeConnectOnboarding.handler({}, { token: T, role: 'admin' });
  expect(result.isError).toBe(true);
  expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/vendor owner/) });
  expect(mockBackendRequest).not.toHaveBeenCalled();
});

it('request_payout, which has no web page to finish on, is marked destructive and asks for confirmation', () => {
  expect(requestPayout.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  expect(requestPayout.description).toMatch(/irreversible.*explicit confirmation/);
  expect(fs.readFileSync(path.join(__dirname, '..', 'src/app/api/mcp/route.ts'), 'utf8')).toMatch(/Confirm destructive actions \([^)]*request a payout\)/);
});

describe('a host cancels a guest booking in the web app', () => {
  const booking = { success: true, booking: { id: B, experience: { hostId: HOST } } };

  it('update_experience_booking_status cancel writes nothing', async () => {
    const result = await updateExperienceBookingStatus.handler({ bookingId: B, action: 'cancel' }, { token: T, role: 'vendor_owner', userId: HOST });
    expect(mockBackendRequest).not.toHaveBeenCalled();
    expect(payload(result)).toMatchObject({ requiresUserConfirmation: true, confirmUrl: 'https://go-splitt.com/vendor/experiences' });
    expect(payload(result).message).toMatch(/^Nothing was cancelled/);
  });

  it('confirm and complete still go to the backend', async () => {
    await updateExperienceBookingStatus.handler({ bookingId: B, action: 'complete' }, { token: T, userId: HOST });
    expect(writes()).toEqual([['POST', `/packages/bookings/${B}/complete`, expect.anything()]]);
  });

  it('cancel_experience_booking hands the host the same link', async () => {
    mockBackendRequest.mockResolvedValue(booking);
    const result = await cancelExperienceBooking.handler({ bookingId: B }, { token: T, role: 'vendor_owner', userId: HOST });
    expect(writes()).toEqual([]);
    expect(payload(result)).toMatchObject({ requiresUserConfirmation: true, confirmUrl: 'https://go-splitt.com/vendor/experiences' });
  });

  // No admin web page can cancel a package booking, so a link would leave an admin with no way to do it.
  it.each([GUEST, HOST, undefined])('cancel_experience_booking cancels for an admin (user id %s)', async (userId) => {
    const result = await cancelExperienceBooking.handler({ bookingId: B }, { token: T, role: 'admin', userId });
    expect(result.isError).toBeFalsy();
    expect(payload(result)).not.toHaveProperty('confirmUrl');
    expect(mockBackendRequest.mock.calls).toEqual([['POST', `/packages/bookings/${B}/cancel`, expect.objectContaining({ token: T })]]);
  });

  it('update_experience_booking_status cancels for an admin, and for nobody else', async () => {
    for (const role of ['vendor', 'vendor_owner', 'vendor_manager', 'vendor_staff', undefined]) {
      await updateExperienceBookingStatus.handler({ bookingId: B, action: 'cancel' }, { token: T, role, userId: HOST });
    }
    expect(mockBackendRequest).not.toHaveBeenCalled();
    await updateExperienceBookingStatus.handler({ bookingId: B, action: 'cancel' }, { token: T, role: 'admin', userId: GUEST });
    expect(writes()).toEqual([['POST', `/packages/bookings/${B}/cancel`, expect.anything()]]);
  });

  it('reports a refused admin cancel instead of claiming it worked', async () => {
    mockBackendRequest.mockRejectedValue(new Error('down'));
    expect((await cancelExperienceBooking.handler({ bookingId: B }, { token: T, role: 'admin', userId: GUEST })).isError).toBe(true);
  });

  it.each([cancelExperienceBooking, updateExperienceBookingStatus])('$name is destructive and says what an admin call does', (t) => {
    expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(t.description).toMatch(/Splitt admin/);
  });

  it('cancel_experience_booking still cancels the guest’s own booking', async () => {
    mockBackendRequest.mockResolvedValue(booking);
    await cancelExperienceBooking.handler({ bookingId: B }, { token: T, role: 'renter', userId: GUEST });
    expect(writes()).toEqual([['POST', `/packages/bookings/${B}/cancel`, expect.anything()]]);
  });

  it('cancels nothing when it cannot tell whose booking it is', async () => {
    mockBackendRequest.mockRejectedValue(new Error('down'));
    expect((await cancelExperienceBooking.handler({ bookingId: B }, { token: T, userId: GUEST })).isError).toBe(true);
    mockBackendRequest.mockReset();
    mockBackendRequest.mockResolvedValue(booking);
    expect((await cancelExperienceBooking.handler({ bookingId: B }, { token: T })).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
});

describe('the private calendar link belongs to booking operations', () => {
  const vendor = (scopes: ToolScope[]): ToolContext => ({ role: 'vendor_owner', token: T, scopes });

  it.each([getCalendarSubscriptionUrl, rotateCalendarSubscriptionUrl])('$name needs vendor_bookings, not listings', (t) => {
    expect(isToolAllowed(t, vendor(['listings']))).toBe(false);
    expect(isToolAllowed(t, vendor(['vendor_bookings']))).toBe(true);
  });

  it.each([getCalendarSubscriptionUrl, rotateCalendarSubscriptionUrl])('$name also needs listings', async (t) => {
    expect((await t.handler({}, vendor(['vendor_bookings']))).isError).toBe(true);
    expect(mockBackendRequest).not.toHaveBeenCalled();
    expect((await t.handler({}, vendor(['listings', 'vendor_bookings']))).isError).toBeFalsy();
    expect(mockBackendRequest).toHaveBeenCalledTimes(1);
  });

  it('the consent text says it shares a private link that outlives the connection', () => {
    expect(SCOPE_DESCRIPTIONS.vendor_bookings).toMatch(/private calendar link/);
    expect(SCOPE_DESCRIPTIONS.vendor_bookings).toMatch(/after you disconnect/);
  });
});

describe('consent text names what a permission can do', () => {
  it.each<[ToolScope, RegExp[]]>([
    ['profile', [/terms/i, /vendor/i, /sign out/i]],
    ['finance', [/request payouts/i, /payout account/i, /promotions/i, /report subscriptions/i]],
    ['messaging', [/automatically/i, /after you disconnect/i]],
    ['listings', [/external calendars/i, /after you disconnect/i]],
    ['experiences', [/guests/i, /confirm or complete/i]],
  ])('%s', (scope, phrases) => {
    for (const phrase of phrases) expect(SCOPE_DESCRIPTIONS[scope]).toMatch(phrase);
  });
});

describe('an experience is booked for a chosen departure', () => {
  const schema = z.object(bookExperience.inputSchema);

  it('requires scheduleId and says where to get it', () => {
    expect(schema.safeParse({ experienceId: B, guests: 1 }).success).toBe(false);
    expect(schema.safeParse({ experienceId: B, guests: 1, scheduleId: HOST }).success).toBe(true);
    expect(bookExperience.description).toMatch(/get_experience_details/);
  });
});
