/**
 * SPLIT-1924: cancelling a rental booking and declining a reschedule proposal
 * (which cancels and refunds) are completed in the web app. The tools make no
 * backend write and return a confirmUrl, the same rule SPLIT-1909 set for
 * accepting a charge or claim. Accepting follows the same rule (SPLIT-2171, action-boundaries.test.ts).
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

import { cancelBooking, respondToRescheduleProposal, previewCancellation } from '../src/tools/defs/renter';
import { bookingsPageUrl } from '../src/tools/confirm-in-web';

const T = 'h.p.s';
const B = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const SOMEONE = '33333333-3333-4333-8333-333333333333';
const WEIRD = 'a/b?c=d&e#f';

function lastCall() {
  const c = mockBackendRequest.mock.calls[mockBackendRequest.mock.calls.length - 1];
  return { method: c[0], path: c[1], opts: c[2] ?? {} };
}
function payload(result: { content: Array<{ type: string; text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? '{}');
}

beforeEach(() => {
  mockBackendRequest.mockReset();
  mockBackendRequest.mockResolvedValue({ ok: 1 });
});

describe('cancel_booking hands back a link (SPLIT-1924)', () => {
  it('makes no backend call and points a renter at the role-aware bookings list', async () => {
    const result = await cancelBooking.handler({ bookingId: B }, { token: T, role: 'renter' });
    expect(mockBackendRequest).not.toHaveBeenCalled();
    expect(result.isError).toBeFalsy();
    const body = payload(result);
    expect(body).toMatchObject({ requiresUserConfirmation: true, confirmUrl: `https://go-splitt.com/bookings?b=${B}` });
    expect(body.message).toMatch(/^Nothing was cancelled/);
    expect(body.message).toMatch(/preview_cancellation/);
  });

  describe.each(['vendor', 'vendor_owner', 'vendor_manager', 'vendor_staff'])('for %s', (role) => {
    it('points at the vendor bookings list, where cancel exists, for a booking on their listings', async () => {
      mockBackendRequest.mockResolvedValue({ id: B, renterId: SOMEONE });
      const result = await cancelBooking.handler({ bookingId: B, reason: 'severe_weather' }, { token: T, role, userId: ME });
      expect(mockBackendRequest.mock.calls.map(([method, path]) => `${method} ${path}`)).toEqual([`GET /bookings/${B}`]);
      expect(payload(result)).toMatchObject({ requiresUserConfirmation: true, confirmUrl: `https://go-splitt.com/vendor/bookings?b=${B}` });
      expect(payload(result).message).toMatch(/^Nothing was cancelled/);
    });

    // Neither /vendor/bookings nor /bookings lists a rental a vendor account booked as a renter.
    it('sends them to the phone app for a rental they booked themselves', async () => {
      mockBackendRequest.mockResolvedValue({ id: B, renterId: ME });
      const body = payload(await cancelBooking.handler({ bookingId: B }, { token: T, role, userId: ME }));
      expect(body).toMatchObject({ requiresUserConfirmation: true, supportUrl: 'https://go-splitt.com/contact' });
      expect(body).not.toHaveProperty('confirmUrl');
      expect(body.message).toMatch(/^Nothing was cancelled.*preview_cancellation.*phone app: switch it to renting/);
    });
  });

  // /admin/bookings/<id> only reads, and /bookings shows an admin their own rentals.
  it('gives an admin their own rental’s page, and support for anyone else’s', async () => {
    mockBackendRequest.mockResolvedValue({ id: B, renterId: ME });
    expect(payload(await cancelBooking.handler({ bookingId: B }, { token: T, role: 'admin', userId: ME })).confirmUrl).toBe(`https://go-splitt.com/bookings?b=${B}`);
    mockBackendRequest.mockResolvedValue({ id: B, renterId: SOMEONE });
    const body = payload(await cancelBooking.handler({ bookingId: B }, { token: T, role: 'admin', userId: ME }));
    expect(body).toMatchObject({ requiresUserConfirmation: true, supportUrl: 'https://go-splitt.com/contact' });
    expect(body).not.toHaveProperty('confirmUrl');
    expect(body.message).toMatch(/^Nothing was cancelled. No Splitt admin page can cancel a rental/);
  });

  it('does not take a missing id for a match', async () => {
    mockBackendRequest.mockResolvedValue({ id: B });
    expect(payload(await cancelBooking.handler({ bookingId: B }, { token: T, role: 'vendor' })).confirmUrl).toContain('/vendor/bookings?b=');
    expect(payload(await cancelBooking.handler({ bookingId: B }, { token: T, role: 'admin' }))).toHaveProperty('supportUrl');
  });

  it.each(['vendor', 'admin'])('gives %s no link when the booking cannot be read', async (role) => {
    mockBackendRequest.mockRejectedValue(new Error('down'));
    const result = await cancelBooking.handler({ bookingId: B }, { token: T, role, userId: ME });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/no link to cancel it yet/) });
  });

  it('falls back to the renter list for an unknown role, and encodes the id', async () => {
    expect(payload(await cancelBooking.handler({ bookingId: B }, { token: T })).confirmUrl).toBe(`https://go-splitt.com/bookings?b=${B}`);
    expect(mockBackendRequest).not.toHaveBeenCalled();
    expect(bookingsPageUrl(WEIRD)).toBe(`https://go-splitt.com/bookings?b=${encodeURIComponent(WEIRD)}`);
    expect(payload(await cancelBooking.handler({ bookingId: WEIRD }, { token: T, role: 'vendor', userId: ME })).confirmUrl).toBe(`https://go-splitt.com/vendor/bookings?b=${encodeURIComponent(WEIRD)}`);
  });

  it('is no longer marked as a destructive write', () => {
    expect(cancelBooking.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(cancelBooking.description).toMatch(/does NOT cancel anything/);
  });
});

describe('respond_to_reschedule_proposal decline (SPLIT-1924)', () => {
  it('routes decline (it cancels and refunds) to the renter list with no backend call', async () => {
    for (const role of ['renter', 'admin', undefined]) {
      const result = await respondToRescheduleProposal.handler({ bookingId: B, action: 'decline' }, { token: T, role });
      expect(payload(result)).toMatchObject({ requiresUserConfirmation: true, confirmUrl: `https://go-splitt.com/bookings?b=${B}` });
      expect(payload(result).message).toMatch(/^Nothing was declined/);
    }
    expect(mockBackendRequest).not.toHaveBeenCalled();
  });

  it('encodes the id in the decline link', async () => {
    const result = await respondToRescheduleProposal.handler({ bookingId: WEIRD, action: 'decline' }, { token: T, role: 'renter' });
    expect(payload(result).confirmUrl).toBe(`https://go-splitt.com/bookings?b=${encodeURIComponent(WEIRD)}`);
  });
});

describe('unchanged paths still call the backend', () => {
  it('preview_cancellation reads the refund preview', async () => {
    await previewCancellation.handler({ bookingId: B }, { token: T, role: 'renter' });
    expect(lastCall()).toMatchObject({ method: 'GET', path: `/bookings/${B}/cancellation-preview`, opts: { token: T } });
  });
});
