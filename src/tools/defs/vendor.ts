/** Vendor tools: listings, calendar, incoming bookings, experiences hosting, finance. Visible to the vendor family only. */
import { z } from 'zod';
import { defineTool, fail, fromAiResult, fromResult } from '../registry';
import { confirmHostCancel, confirmInWebApp, SITE_URL } from '../confirm-in-web';
import { isAdmin } from '@/lib/roles';
import { pageOf, summarizeBooking, summarizeListing } from '../summaries';
import { vendorListingTools } from '../vendor-listings';
import { vendorBookingTools } from '../vendor-bookings';
import { vendorFinanceTools } from '../vendor-finance';
import { reviewTools } from '../reviews';
import { experienceTools } from '../experiences';
import { dateRangeError } from '../_shared';
import { isoDay, pageBlackouts, shiftDay, toInclusiveBlackout } from '../blackout-dates';
import { uuid, isoDate, pagination, READ, WRITE, WRITE_IDEMPOTENT, DESTRUCTIVE, LISTING_CATEGORIES, CANCELLATION_POLICIES, UNTRUSTED_NOTE, token } from './common';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Mirrors the backend's listing/fixed-slots.ts. */
const SLOT_MODES = ['flexible', 'fixed'] as const;
const SLOT_DURATION_MIN_MINUTES = 15;
const SLOT_DURATION_MAX_MINUTES = 24 * 60;
const SLOT_DURATION_STEP_MINUTES = 5;
const SLOT_STAFF_NOTE = 'vendor_staff seats cannot change it (Splitt returns 403).';
const stayTime = (what: string) =>
  z.string().regex(HHMM, 'Use HH:MM, 24-hour.').optional().describe(`Stays only: ${what}, HH:MM 24-hour, the listing's local time (a default for the category applies when left out).`);

const listingFields = {
  category: z.enum(LISTING_CATEGORIES).optional(),
  pricePerDay: z.number().min(0).optional().describe('Price per day in USD. For a stay (bookingType nightly) this is the price per night.'),
  pricePerHour: z.number().min(0).optional().describe('Price per hour in USD, for bookingType hourly or both. Not allowed on a stay.'),
  bookingType: z
    .enum(['daily', 'hourly', 'both', 'nightly'])
    .optional()
    .describe(
      'daily (the default): rented by the day, priced by pricePerDay. hourly: by the hour, priced by pricePerHour. ' +
        'both: the renter picks days or hours on each booking (set both prices). ' +
        'nightly: a stay booked by the night. It is required for, and only allowed with, the stay categories (Cabins, Campsites, RV Sites, Glamping), ' +
        'and a stay also needs latitude, longitude and maxGuests.',
    ),
  // SPLIT-1608: there is no private address field. The backend writes a submitted
  // `address` into the public `location` (it is the web form's name for it),
  // so an "address kept private until booked" published the street address.
  location: z
    .string()
    .max(200)
    .optional()
    .describe('Shown publicly on the listing and in search: a city or area such as "Minneapolis, MN". Never a street address: Splitt has no private address field.'),
  latitude: z.number().min(-90).max(90).optional().describe('Map pin. Required for a stay.'),
  longitude: z.number().min(-180).max(180).optional().describe('Map pin. Required for a stay.'),
  imageUrls: z
    .array(z.url().max(2048))
    .max(20)
    .optional()
    .describe('Publicly reachable image URLs. Publishing needs at least 3 photos (upload_file returns a URL for your own photo).'),
  make: z.string().max(80).optional(),
  model: z.string().max(80).optional(),
  year: z.number().int().min(1900).max(2100).optional(),
  maxGuests: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('Stays only (bookingType nightly): how many guests it sleeps. Required for a stay, refused on gear.'),
  checkInTime: stayTime('check-in time'),
  checkOutTime: stayTime('check-out time'),
  requiresIdVerification: z.boolean().optional(),
  cancellationPolicy: z.enum(CANCELLATION_POLICIES).optional(),
  depositAmount: z.number().min(0).optional().describe('Refundable security deposit.'),
  deliveryAvailable: z.boolean().optional(),
  deliveryFee: z.number().min(0).optional(),
  deliveryRadiusMiles: z.number().min(0).optional(),
  leadTimeDays: z.number().int().min(0).optional().describe('Minimum notice before a rental starts.'),
  bufferDays: z.number().int().min(0).optional().describe('Days blocked between rentals.'),
  minRentalDays: z.number().int().min(1).optional(),
  maxRentalDays: z.number().int().min(1).optional(),
  minAge: z.number().int().min(0).optional(),
  estimatedValue: z
    .number()
    .min(0)
    .optional()
    .describe('Replacement value in USD (drives protection pricing). Required for motorized categories: E-Bikes, Boating, Water Sports, RV and ATVs.'),
  weeklyDiscountPct: z.number().min(0).max(100).optional(),
  monthlyDiscountPct: z.number().min(0).max(100).optional(),
  // SPLIT-1949 (backend SPLIT-1948): fixed departures. Coherence is checked by
  // the backend on the merged row (assertFixedSlotConfig); all three are gated
  // behind the change_pricing seat capability like the prices.
  slotMode: z
    .enum(SLOT_MODES)
    .optional()
    .describe(
      'Hourly listings only. flexible (the default): the renter picks any start and end time. fixed: the renter can only book the departure times each fleet unit publishes ' +
        '(set them with update_fleet_unit departureTimes), every rental lasts slotDurationMinutes and costs slotPrice. Switching to fixed needs bookingType hourly, slotDurationMinutes and slotPrice. ' +
        'Not allowed on a stay. ' + SLOT_STAFF_NOTE,
    ),
  slotDurationMinutes: z
    .number()
    .int()
    .min(SLOT_DURATION_MIN_MINUTES)
    .max(SLOT_DURATION_MAX_MINUTES)
    .multipleOf(SLOT_DURATION_STEP_MINUTES)
    .optional()
    .describe('Fixed departures: how long every rental lasts, 15 to 1440 minutes in 5-minute steps (e.g. 90). Each unit\'s departures must be at least this far apart. ' + SLOT_STAFF_NOTE),
  slotPrice: z
    .number()
    .min(0)
    .max(100_000)
    .multipleOf(0.01)
    .optional()
    .describe('Fixed departures: the price of one departure in USD (per unit). Rate rules can override it per day with slotRate. ' + SLOT_STAFF_NOTE),
};

/** The fixed-departure fields a create or update sets, checked as far as the request alone allows (Splitt checks the merged listing). */
function fixedSlotError(args: { slotMode?: 'flexible' | 'fixed'; bookingType?: string; slotDurationMinutes?: number; slotPrice?: number }, creating: boolean): string | null {
  if (args.slotMode !== 'fixed') return null;
  if (creating ? args.bookingType !== 'hourly' : args.bookingType !== undefined && args.bookingType !== 'hourly') {
    return 'Fixed departures (slotMode fixed) are only available on hourly listings: set bookingType hourly.';
  }
  if (creating && args.slotDurationMinutes === undefined) return 'Fixed departures need slotDurationMinutes, how long every rental lasts (15 to 1440 minutes, in 5-minute steps).';
  if (creating && !(typeof args.slotPrice === 'number' && args.slotPrice > 0)) return 'Fixed departures need slotPrice, the price of one departure (above 0).';
  if (args.slotPrice !== undefined && !(args.slotPrice > 0)) return 'slotPrice must be above 0 on a fixed-departure listing.';
  return null;
}

// ── Listings ─────────────────────────────────────────────────────────────────

export const listMyListings = defineTool({
  name: 'list_my_listings',
  title: 'My listings',
  description:
    'All listings owned by the signed-in vendor, including unpublished drafts, one summary row each: id, name, category, status, moderationStatus, prices, ' +
    'rating, image count, first image and a short descriptionPreview (empty fields are left out). ' +
    'status: draft = not yet published (see set_listing_published), available = live, unavailable / rented / archived = not bookable now. ' +
    'moderationStatus: pending, approved, rejected, flagged or bypassed. Open one with get_listing_details for the full record, and read it before editing: ' +
    'never write a descriptionPreview back as the description.',
  access: 'vendor',
  scope: 'listings',
  inputSchema: {},
  annotations: READ,
  handler: async (_args, ctx) =>
    fromResult(await vendorListingTools.listMyListings(token(ctx)), (listings) => (Array.isArray(listings) ? listings.map(summarizeListing) : listings)),
});

export const createListing = defineTool({
  name: 'create_listing',
  title: 'Create a listing',
  description:
    'Create a new listing (gear, or a stay with bookingType nightly) for the signed-in vendor. It starts as an UNPUBLISHED draft; review it, then call set_listing_published. ' +
    'Required to create: name, description and a price in USD (pricePerDay, or pricePerHour for hourly gear, or slotPrice with slotMode fixed); motorized categories (E-Bikes, Boating, Water Sports, RV, ATVs) also need estimatedValue. ' +
    'Publishing additionally needs a category, a location, a description of at least 20 characters and at least 3 photos (see set_listing_published). ' +
    'location is public: a city or area, never a street address. ' +
    'Creating can take up to about 15 seconds (Splitt indexes the listing for search), and Splitt emails the vendor that the listing was received. ' +
    'The new listing starts with no care guide: Splitt writes one in the background, usually within a minute, and never over a guide the vendor has written. ' +
    'Check get_listing_details for careGuide before calling generate_care_guide, which replaces whatever guide is there. ' +
    'Use suggest_listing_price and generate_listing_description to draft good content. Vendor onboarding must be complete (see get_vendor_onboarding_status).',
  access: 'vendor',
  scope: 'listings',
  inputSchema: {
    name: z.string().min(3).max(200),
    description: z.string().min(20).max(5000),
    ...listingFields,
    quantity: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe('How many identical units you have (1 to 50; default 1). Later, add or remove units with add_fleet_units and delete_fleet_unit.'),
  },
  annotations: WRITE,
  handler: async (args, ctx) => {
    const slotError = fixedSlotError(args, true);
    if (slotError) return fail(slotError);
    const priceError = missingPrice(args);
    if (priceError) return fail(priceError);
    if (args.bookingType === 'nightly') {
      if (args.latitude === undefined || args.longitude === undefined) return fail('A stay (bookingType nightly) needs latitude and longitude, its map pin.');
      if (args.maxGuests === undefined) return fail('A stay (bookingType nightly) needs maxGuests, how many guests it sleeps.');
    }
    return fromResult(await vendorListingTools.createListing(token(ctx), args));
  },
});

/** Why an optional reporting range cannot be sent, or null: each given day must be real, and the range in order. */
function optionalRangeError(startDate?: string, endDate?: string): string | null {
  const start = startDate === undefined ? undefined : isoDay(startDate);
  const end = endDate === undefined ? undefined : isoDay(endDate);
  if (start === null || end === null) return 'Dates must be ISO dates such as 2026-07-04.';
  if (start && end && end < start) return 'endDate must be on or after startDate.';
  return null;
}

/** The price a new listing of this booking type must carry, as a message, or null when it has it. */
function missingPrice(args: { bookingType?: 'daily' | 'hourly' | 'both' | 'nightly'; pricePerDay?: number; pricePerHour?: number; slotMode?: 'flexible' | 'fixed' }): string | null {
  const { bookingType, pricePerDay, pricePerHour } = args;
  // A fixed-departure listing is priced by slotPrice; Splitt derives the hourly equivalent itself.
  if (bookingType === 'hourly' && args.slotMode === 'fixed') return null;
  if (bookingType === 'hourly') return pricePerHour === undefined ? 'An hourly listing needs pricePerHour.' : null;
  if (bookingType === 'both') return pricePerDay === undefined || pricePerHour === undefined ? 'bookingType both needs pricePerDay and pricePerHour.' : null;
  if (pricePerDay !== undefined) return null;
  return bookingType === 'nightly' ? 'A stay needs pricePerDay, its price per night.' : 'Provide pricePerDay (or pricePerHour with bookingType hourly).';
}

export const updateListing = defineTool({
  name: 'update_listing',
  title: 'Update a listing',
  description:
    'Change any fields of one of the vendor\'s listings (only the fields you pass are changed). Use get_listing_details to see current values. ' +
    'The number of units is not a listing field: use add_fleet_units and delete_fleet_unit. ' +
    'Fixed departures: set slotMode fixed with slotDurationMinutes and slotPrice on an hourly listing, then give each unit its departure times with update_fleet_unit (departureTimes); slotMode flexible switches back. ' +
    'Changing the name or description can take up to about 30 seconds (Splitt re-indexes it for search).',
  access: 'vendor',
  scope: 'listings',
  inputSchema: {
    listingId: uuid('listing'),
    name: z.string().min(3).max(200).optional(),
    description: z.string().min(20).max(5000).optional(),
    // Not offered on create_listing: the backend forces it to true there, so a
    // value sent on create is silently ignored (SPLIT-1608).
    instantBook: z
      .boolean()
      .optional()
      .describe(
        'true: a booking on this listing is confirmed automatically once the renter\'s payment is authorized. false: the booking lands as PENDING and waits for the vendor to accept or reject it. ' +
          'create_listing always creates a listing with this forced to true (a value sent there is ignored); use update_listing to change it afterwards. set_auto_approve instead sets it on every listing the vendor owns at once.',
      ),
    ...listingFields,
  },
  annotations: WRITE_IDEMPOTENT,
  handler: async ({ listingId, ...rest }, ctx) => {
    if (Object.values(rest).every((v) => v === undefined)) return fail('Pass at least one field to update.');
    const slotError = fixedSlotError(rest, false);
    if (slotError) return fail(slotError);
    return fromResult(await vendorListingTools.updateListing(listingId, token(ctx), rest));
  },
});

export const setListingPublished = defineTool({
  name: 'set_listing_published',
  title: 'Publish / unpublish listing',
  description:
    'Publish a listing (published=true) or hide it from search (published=false). Existing bookings are unaffected. ' +
    'Publishing needs at least 3 photos, a category, a location, a description of at least 20 characters and a price above 0 for its booking type. ' +
    'A new listing is then reviewed by Splitt (moderationStatus pending): it is not in search or bookable until approved.',
  access: 'vendor',
  scope: 'listings',
  inputSchema: { listingId: uuid('listing'), published: z.boolean() },
  annotations: WRITE_IDEMPOTENT,
  handler: async ({ listingId, published }, ctx) =>
    fromResult(await vendorListingTools.setPublished(listingId, published, token(ctx)), (listing) => withModerationNote(listing, published)),
});

/**
 * A published listing that moderation still holds is not in search and cannot
 * be booked; the bare "status: available" read as live (SPLIT-1608).
 */
function withModerationNote(listing: unknown, published: boolean): unknown {
  if (!published || !listing || typeof listing !== 'object' || Array.isArray(listing)) return listing;
  const { moderationStatus } = listing as { moderationStatus?: unknown };
  if (moderationStatus === 'pending' || moderationStatus === 'flagged') {
    return { ...listing, note: 'Published, but Splitt is still reviewing it: it is not in search and cannot be booked until moderation approves it.' };
  }
  if (moderationStatus === 'rejected') {
    return { ...listing, note: 'Published, but moderation rejected it, so it is not in search and cannot be booked. See moderationReason.' };
  }
  return listing;
}

export const deleteListing = defineTool({
  name: 'delete_listing',
  title: 'Delete a listing',
  description:
    'Permanently delete one of the vendor\'s listings. Prefer set_listing_published(false) to hide it. Confirm with the user first. ' +
    'Splitt refuses (Conflict) a listing whose units have maintenance history, or whose bookings have payment records: archive_listing retires it instead.',
  access: 'vendor',
  scope: 'listings',
  inputSchema: { listingId: uuid('listing') },
  annotations: DESTRUCTIVE,
  handler: async ({ listingId }, ctx) => fromResult(await vendorListingTools.deleteListing(listingId, token(ctx)), () => ({ deleted: true, listingId })),
});

export const archiveListing = defineTool({
  name: 'archive_listing',
  title: 'Archive a listing',
  description:
    'Retire one of the vendor\'s listings: it leaves search and cannot be booked, but the listing and its history stay in the vendor\'s records. ' +
    'Use it when delete_listing refuses because the listing has maintenance or payment history. It does not cancel existing bookings. ' +
    'set_listing_published(true) brings it back.',
  access: 'vendor',
  scope: 'listings',
  inputSchema: { listingId: uuid('listing') },
  annotations: WRITE_IDEMPOTENT,
  handler: async ({ listingId }, ctx) => fromResult(await vendorListingTools.archiveListing(listingId, token(ctx)), () => ({ archived: true, listingId })),
});

export const duplicateListing = defineTool({
  name: 'duplicate_listing',
  title: 'Duplicate a listing',
  description: 'Copy a listing into a new unpublished draft (handy for similar items).',
  access: 'vendor',
  scope: 'listings',
  inputSchema: { listingId: uuid('listing') },
  annotations: WRITE,
  handler: async ({ listingId }, ctx) => fromResult(await vendorListingTools.duplicateListing(listingId, token(ctx))),
});

export const generateCareGuide = defineTool({
  name: 'generate_care_guide',
  title: 'Generate care guide',
  description:
    'Have Splitt\'s AI write (or rewrite) the care guide renters see for one of the vendor\'s listings. This REPLACES whatever guide is there now, including one the vendor wrote or edited by hand, ' +
    'so confirm with the user before calling it. Splitt\'s AI can also be too slow to write a guide when a listing is first created (see create_listing); use this afterwards to fill one in.',
  access: 'vendor',
  scope: 'listings',
  inputSchema: { listingId: uuid('listing') },
  annotations: WRITE,
  handler: async ({ listingId }, ctx) => {
    const result = await vendorListingTools.generateCareGuide(listingId, token(ctx));
    if (!result.ok && result.status === 503) return fail('Splitt\'s AI is unavailable right now; the current guide was kept.');
    return fromResult(result, (listing) => ({ careGuide: (listing as { careGuide?: unknown } | null)?.careGuide ?? null }));
  },
});

export const generateListingDraft = defineTool({
  name: 'generate_listing_draft',
  title: 'AI listing draft',
  description:
    'Have Splitt\'s AI draft a complete listing (title, description, specs, category, price guidance) from a short gear description. Review, then pass the fields to create_listing. ' +
    'Fails with an explanation when Splitt\'s AI is unavailable; then write the listing yourself.',
  access: 'vendor',
  scope: 'listings',
  inputSchema: {
    gearType: z.string().min(2).max(120).describe('e.g. "4-person backpacking tent", "gravel bike 56cm".'),
    brand: z.string().max(120).optional(),
    model: z.string().max(120).optional(),
    year: z.number().int().min(1900).max(2100).optional(),
    location: z.string().max(200).optional(),
    features: z.array(z.string().max(120)).max(30).optional(),
    vendorNotes: z.string().max(2000).optional().describe('Anything else the copy should mention.'),
  },
  annotations: READ,
  handler: async (args, ctx) => fromAiResult(await vendorListingTools.generateListingDraft(token(ctx), args)),
});

export const getListingPerformance = defineTool({
  name: 'get_listing_performance',
  title: 'Listing performance',
  description:
    'Views, bookings, revenue and conversion per listing for the signed-in vendor (optionally for a date range; a date-only endDate includes that whole day). ' +
    'conversionRate is confirmed or completed bookings divided by views in the same window, never above 100.',
  access: 'vendor',
  scope: 'listings',
  inputSchema: { startDate: isoDate('Range start').optional(), endDate: isoDate('Range end').optional() },
  annotations: READ,
  handler: async ({ startDate, endDate }, ctx) => {
    const err = optionalRangeError(startDate, endDate);
    if (err) return fail(err);
    return fromResult(await vendorListingTools.getListingPerformance(token(ctx), startDate, endDate));
  },
});

// ── Calendar ─────────────────────────────────────────────────────────────────

export const listBlackoutDates = defineTool({
  name: 'list_blackout_dates',
  title: 'List blackout dates',
  description:
    'Days blocked on a listing, each with an id for remove_blackout_date: blocks the vendor added (maintenance, personal use…) and holds synced from calendar feeds (type "sync", with sourceFeedId). ' +
    'startDate and endDate are the first and last blocked days, both included; a timed hold is one day with startTime and endTime. ' +
    'Sorted by startDate and paged: the answer is { total, offset, items }. Narrow it with from/to and source.',
  access: 'vendor',
  scope: 'listings',
  inputSchema: {
    listingId: uuid('listing'),
    from: isoDate('Only blocks on or after this day').optional(),
    to: isoDate('Only blocks on or before this day').optional(),
    source: z.enum(['all', 'manual', 'synced']).optional().describe('manual = added by the vendor; synced = imported from calendar feeds. Default all.'),
    ...pagination,
  },
  annotations: READ,
  handler: async ({ listingId, from, to, source, limit, offset }, ctx) => {
    for (const day of [from, to]) if (day !== undefined && !isoDay(day)) return fail('Dates must be ISO dates such as 2026-07-04.');
    return fromResult(await vendorListingTools.listBlackoutDates(listingId, token(ctx)), (rows) => pageBlackouts(rows, { from, to, source, limit, offset }));
  },
});

export const addBlackoutDates = defineTool({
  name: 'add_blackout_dates',
  title: 'Block dates',
  description:
    'Block a date range on a listing so it cannot be booked. startDate and endDate are the first and last blocked days, both included ' +
    '(one day: startDate = endDate). Existing confirmed bookings in the range are not cancelled.',
  access: 'vendor',
  scope: 'listings',
  inputSchema: {
    listingId: uuid('listing'),
    startDate: isoDate('First blocked day'),
    endDate: isoDate('Last blocked day (blocked too)'),
    reason: z.string().max(200).optional(),
  },
  annotations: WRITE,
  handler: async ({ listingId, startDate, endDate, reason }, ctx) => {
    const first = isoDay(startDate);
    const last = isoDay(endDate);
    if (!first || !last) return fail('Dates must be ISO dates such as 2026-07-04.');
    if (last < first) return fail('endDate must be on or after startDate.');
    // SPLIT-1606: the backend's endDate is exclusive, the day after the last blocked day.
    const body = { startDate: first, endDate: shiftDay(last, 1), reason };
    return fromResult(await vendorListingTools.addBlackoutDates(listingId, token(ctx), body), (block) => toInclusiveBlackout(block));
  },
});

export const removeBlackoutDate = defineTool({
  name: 'remove_blackout_date',
  title: 'Unblock dates',
  description:
    'Remove a blackout entry (by its id from list_blackout_dates) so those dates become bookable again. ' +
    'Removing a hold synced from a calendar feed (type "sync") also records a suppression so the next sync does not bring it back; clear_feed_suppression undoes that.',
  access: 'vendor',
  scope: 'listings',
  inputSchema: { blackoutId: uuid('blackout entry') },
  annotations: DESTRUCTIVE,
  handler: async ({ blackoutId }, ctx) => fromResult(await vendorListingTools.removeBlackoutDate(blackoutId, token(ctx)), () => ({ removed: true, blackoutId })),
});

// ── Incoming bookings ────────────────────────────────────────────────────────

export const listIncomingBookings = defineTool({
  name: 'list_incoming_bookings',
  title: 'Bookings on my listings',
  description:
    'Rental bookings renters have made on the signed-in vendor\'s listings (upcoming, active, overdue, completed), one summary row each: id, status, paymentStatus, ' +
    'dates and times, the listing (id, name, category, timezone), the renter and renter card, guests, units, totals, deposit, notes and the pending-request expiry ' +
    '(empty fields are left out). get_booking_status returns one booking in full (price breakdown, coverage, snapshots). ' +
    'status filters the fetched page only: when the result has nextOffset, call again with that offset to see the rest.',
  access: 'vendor',
  scope: 'vendor_bookings',
  inputSchema: {
    ...pagination,
    status: z.enum(['pending', 'confirmed', 'cancelled', 'completed', 'rejected']).optional(),
  },
  annotations: READ,
  handler: async ({ limit, offset, status }, ctx) => {
    const page = { limit: limit ?? 50, offset: offset ?? 0, status };
    return fromResult(await vendorBookingTools.listIncomingBookings(token(ctx), page.limit, page.offset), (bookings) => pageOf('bookings', bookings, page, summarizeBooking));
  },
});

export const setBookingReturnStatus = defineTool({
  name: 'set_booking_return_status',
  title: 'Mark returned / overdue',
  description: 'Flag a rental as NOT returned on time (returned=false, optional note; starts the overdue process) or clear the flag once the gear is back (returned=true).',
  access: 'vendor',
  scope: 'vendor_bookings',
  inputSchema: { bookingId: uuid('booking'), returned: z.boolean(), note: z.string().max(500).optional() },
  annotations: WRITE_IDEMPOTENT,
  handler: async ({ bookingId, returned, note }, ctx) => fromResult(await vendorBookingTools.setReturnStatus(bookingId, returned, token(ctx), note)),
});

export const proposeBookingReschedule = defineTool({
  name: 'propose_booking_reschedule',
  title: 'Propose new dates',
  description: 'Propose different dates for a booking on the vendor\'s listing. The renter is notified and can accept (price is re-settled) or decline (booking cancels with full refund).',
  access: 'vendor',
  scope: 'vendor_bookings',
  inputSchema: { bookingId: uuid('booking'), startDate: isoDate('Proposed start'), endDate: isoDate('Proposed end'), note: z.string().max(500).optional() },
  annotations: WRITE,
  handler: async ({ bookingId, ...input }, ctx) => {
    const err = dateRangeError(input.startDate, input.endDate);
    if (err) return fail(err);
    return fromResult(await vendorBookingTools.proposeReschedule(bookingId, token(ctx), input));
  },
});

export const withdrawRescheduleProposal = defineTool({
  name: 'withdraw_reschedule_proposal',
  title: 'Withdraw reschedule proposal',
  description: 'Withdraw a pending reschedule proposal on a booking; the original dates stand.',
  access: 'vendor',
  scope: 'vendor_bookings',
  inputSchema: { bookingId: uuid('booking') },
  annotations: WRITE_IDEMPOTENT,
  handler: async ({ bookingId }, ctx) => fromResult(await vendorBookingTools.withdrawReschedule(bookingId, token(ctx)), () => ({ withdrawn: true, bookingId })),
});

export const setBookingVendorNotes = defineTool({
  name: 'set_booking_vendor_notes',
  title: 'Private booking notes',
  description: 'Set (or clear with an empty string) the vendor\'s private notes on a booking. Renters never see these.',
  access: 'vendor',
  scope: 'vendor_bookings',
  inputSchema: { bookingId: uuid('booking'), vendorNotes: z.string().max(2000) },
  annotations: WRITE_IDEMPOTENT,
  handler: async ({ bookingId, vendorNotes }, ctx) => fromResult(await vendorBookingTools.setVendorNotes(bookingId, token(ctx), vendorNotes.trim() ? vendorNotes : null)),
});

export const respondToReview = defineTool({
  name: 'respond_to_review',
  title: 'Respond to a review',
  description: 'Post, edit or delete the vendor\'s public response to a review on their listing. ' + UNTRUSTED_NOTE,
  access: 'vendor',
  scope: 'reviews',
  inputSchema: {
    reviewId: uuid('review'),
    action: z.enum(['create', 'update', 'delete']),
    response: z.string().max(2000).optional().describe('Required for create/update.'),
  },
  // The delete action removes the public response for good.
  annotations: DESTRUCTIVE,
  handler: async ({ reviewId, action, response }, ctx) => {
    if (action === 'delete') return fromResult(await reviewTools.deleteReviewResponse(token(ctx), reviewId), () => ({ deleted: true, reviewId }));
    if (!response?.trim()) return fail('response text is required.');
    return fromResult(await reviewTools.respondToReview(token(ctx), reviewId, response, action));
  },
});

// ── Finance & dashboard ──────────────────────────────────────────────────────

export const getVendorDashboard = defineTool({
  name: 'get_vendor_dashboard',
  title: 'Vendor dashboard',
  description:
    'Activity metrics for the signed-in vendor: active listings, bookings, revenue, occupancy and a revenue series (optionally for a date range; a date-only endDate includes that whole day). ' +
    'conversionRate is confirmed or completed bookings divided by views in the same window, never above 100. ' +
    'For money the vendor is owed or has been paid (balances, fees, payouts) use get_vendor_earnings and get_vendor_payouts instead.',
  access: 'vendor',
  scope: 'finance',
  inputSchema: { startDate: isoDate('Range start').optional(), endDate: isoDate('Range end').optional() },
  annotations: READ,
  handler: async ({ startDate, endDate }, ctx) => {
    // An unreadable date reached the backend and came back as "revenue": null
    // with no reason (SPLIT-1608).
    const err = optionalRangeError(startDate, endDate);
    if (err) return fail(err);
    return fromResult(await vendorFinanceTools.getDashboard(token(ctx), startDate, endDate));
  },
});

export const getVendorEarnings = defineTool({
  name: 'get_vendor_earnings',
  title: 'Earnings',
  description: 'Lifetime and pending earnings, fees and available balance for the vendor. Vendor owner seat only (the backend grants the payouts permission to the owner).',
  access: 'vendor_finance',
  scope: 'finance',
  inputSchema: {},
  annotations: READ,
  handler: async (_args, ctx) => fromResult(await vendorFinanceTools.getEarnings(token(ctx))),
});

export const getVendorPayouts = defineTool({
  name: 'get_vendor_payouts',
  title: 'Payouts',
  description: 'Payout history (amount, fee, net, status, dates) and upcoming scheduled payouts for the vendor. Vendor owner seat only (the backend grants the payouts permission to the owner).',
  access: 'vendor_finance',
  scope: 'finance',
  inputSchema: {},
  annotations: READ,
  handler: async (_args, ctx) => fromResult(await vendorFinanceTools.getPayouts(token(ctx))),
});

export const getStripeConnectStatus = defineTool({
  name: 'get_stripe_connect_status',
  title: 'Stripe Connect status',
  description: 'Whether the vendor\'s Stripe Connect payout account is set up and what (if anything) Stripe still requires.',
  access: 'vendor_finance',
  scope: 'finance',
  inputSchema: {},
  annotations: READ,
  handler: async (_args, ctx) => fromResult(await vendorFinanceTools.getStripeConnectStatus(token(ctx))),
});

export const startStripeConnectOnboarding = defineTool({
  name: 'start_stripe_connect_onboarding',
  title: 'Set up payouts (Stripe)',
  description:
    'For the vendor owner to connect or finish their payout account. This tool does NOT open it: it returns a confirmUrl to the Splitt payouts page, where the owner continues to Stripe themselves.',
  access: 'vendor_owner',
  scope: 'finance',
  inputSchema: {},
  annotations: READ,
  handler: async (_args, ctx) => {
    // The payouts page is closed to an admin, who has no vendor payout account of their own.
    if (isAdmin(ctx.role)) return fail('An admin account has no vendor payout account to set up. The vendor owner does this from their own account.');
    return confirmInWebApp(
      `${SITE_URL}/vendor/payouts`,
      'Nothing was set up yet. Payout details decide where the money goes, so the owner starts this step in Splitt. Give the user this link to continue to Stripe.',
    );
  },
});

// ── Experiences (host side) ──────────────────────────────────────────────────

export const listMyExperiences = defineTool({
  name: 'list_my_experiences',
  title: 'My experiences',
  description: 'Experiences/tours the signed-in vendor hosts, including drafts and archived ones.',
  access: 'vendor',
  scope: 'experiences',
  inputSchema: {},
  annotations: READ,
  handler: async (_args, ctx) => fromResult(await experienceTools.listMyExperiences(token(ctx))),
});

const experienceFields = {
  shortDescription: z.string().max(300).optional(),
  category: z.enum(['tours', 'food', 'outdoor', 'arts', 'fitness', 'wellness', 'music', 'sports', 'workshop', 'photography', 'other']).optional(),
  minGuests: z.number().int().min(1).optional(),
  maxGuests: z.number().int().min(1).optional(),
  location: z.string().max(200).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  meetingPoint: z.string().max(300).optional(),
  whatsIncluded: z.array(z.string().max(120)).max(30).optional(),
  whatToBring: z.array(z.string().max(120)).max(30).optional(),
  requirements: z.string().max(2000).optional(),
  cancellationPolicy: z.enum(CANCELLATION_POLICIES).optional(),
  imageUrls: z.array(z.url().max(2048)).max(20).optional(),
  guidanceType: z
    .enum(['self_guided', 'staff_guided'])
    .optional()
    .describe('staff_guided when a guide or instructor leads it; self_guided (the default) when guests go on their own.'),
};

/**
 * SPLIT-1847: every package, self- or staff-guided, is priced as ONE total
 * for the whole booking. The backend forces pricingMode 'flat_rate' and 400s
 * an explicit 'per_person', so the tools take only the total and send the
 * mode themselves; there is no per-person or per-child price to offer.
 */
const totalPrice = z
  .number()
  .positive()
  .describe('Total price in USD for the whole booking, whatever the group size (up to maxGuests). Guests are not charged per person.');

export const createExperience = defineTool({
  name: 'create_experience',
  title: 'Create an experience',
  description: 'Create a hosted experience (tour, class, guided trip) as a draft, priced as one total for the whole booking. Add schedule slots with add_experience_schedule, then set_experience_status(publish).',
  access: 'vendor',
  scope: 'experiences',
  inputSchema: {
    title: z.string().min(3).max(200),
    description: z.string().min(20).max(5000),
    duration: z.number().min(0.25).describe('Length of the experience.'),
    durationUnit: z.enum(['minutes', 'hours', 'days']),
    flatRatePrice: totalPrice,
    ...experienceFields,
  },
  annotations: WRITE,
  handler: async (args, ctx) =>
    fromResult(await experienceTools.createExperience(token(ctx), { ...args, pricingMode: 'flat_rate' })),
});

export const updateExperience = defineTool({
  name: 'update_experience',
  title: 'Update an experience',
  description: 'Change fields of an experience the vendor hosts (only the fields you pass change).',
  access: 'vendor',
  scope: 'experiences',
  inputSchema: {
    experienceId: uuid('experience'),
    title: z.string().min(3).max(200).optional(),
    description: z.string().min(20).max(5000).optional(),
    duration: z.number().min(0.25).optional(),
    durationUnit: z.enum(['minutes', 'hours', 'days']).optional(),
    flatRatePrice: totalPrice.optional(),
    ...experienceFields,
  },
  annotations: WRITE_IDEMPOTENT,
  handler: async ({ experienceId, ...rest }, ctx) => {
    if (Object.values(rest).every((v) => v === undefined)) return fail('Pass at least one field to update.');
    // SPLIT-1847: a new total always goes with the only pricing mode there is.
    const body = rest.flatRatePrice !== undefined ? { ...rest, pricingMode: 'flat_rate' as const } : rest;
    return fromResult(await experienceTools.updateExperience(experienceId, token(ctx), body));
  },
});

export const setExperienceStatus = defineTool({
  name: 'set_experience_status',
  title: 'Publish / archive experience',
  description: 'Publish an experience so guests can book it, or archive it to take it offline (an archived experience keeps its bookings and history).',
  access: 'vendor',
  scope: 'experiences',
  inputSchema: { experienceId: uuid('experience'), action: z.enum(['publish', 'archive']) },
  annotations: WRITE_IDEMPOTENT,
  handler: async ({ experienceId, action }, ctx) => fromResult(await experienceTools.setExperienceStatus(experienceId, action, token(ctx))),
});

export const addExperienceSchedule = defineTool({
  name: 'add_experience_schedule',
  title: 'Add a schedule slot',
  description:
    'Add a bookable date/time slot to an experience (capacity and price override optional). Times are the local time where the experience runs; there is no timezone. ' +
    'get_experience_details lists the slots with their ids.',
  access: 'vendor',
  scope: 'experiences',
  inputSchema: {
    experienceId: uuid('experience'),
    date: isoDate('Slot date'),
    startTime: z.string().regex(/^\d{2}:\d{2}$/).describe('HH:MM, 24h.'),
    endTime: z.string().regex(/^\d{2}:\d{2}$/).optional().describe('HH:MM, 24h.'),
    spotsTotal: z.number().int().min(0).max(100).optional(),
    customPrice: z.number().min(0).optional(),
    notes: z.string().max(500).optional(),
  },
  annotations: WRITE,
  handler: async ({ experienceId, ...input }, ctx) => fromResult(await experienceTools.addSchedule(experienceId, token(ctx), input)),
});

export const deleteExperienceSchedule = defineTool({
  name: 'delete_experience_schedule',
  title: 'Remove a schedule slot',
  description: 'Delete a schedule slot from an experience (slots with bookings may be refused by Splitt).',
  access: 'vendor',
  scope: 'experiences',
  inputSchema: { experienceId: uuid('experience'), scheduleId: uuid('schedule slot') },
  annotations: DESTRUCTIVE,
  handler: async ({ experienceId, scheduleId }, ctx) => fromResult(await experienceTools.deleteSchedule(experienceId, scheduleId, token(ctx)), () => ({ deleted: true, scheduleId })),
});

export const deleteExperience = defineTool({
  name: 'delete_experience',
  title: 'Delete an experience',
  description:
    'Permanently delete one of the host\'s experiences, with its schedule slots. Confirm with the user first. ' +
    'Splitt refuses (Conflict) while it has pending or confirmed bookings, or once it has payment history: set_experience_status(archive) takes it offline instead.',
  access: 'vendor',
  scope: 'experiences',
  inputSchema: { experienceId: uuid('experience') },
  annotations: DESTRUCTIVE,
  handler: async ({ experienceId }, ctx) => fromResult(await experienceTools.deleteExperience(experienceId, token(ctx)), () => ({ deleted: true, experienceId })),
});

export const listExperienceHostBookings = defineTool({
  name: 'list_experience_host_bookings',
  title: 'Bookings on my experiences',
  description: 'Guest bookings on the experiences the vendor hosts (status, slot, guests, amounts).',
  access: 'vendor',
  scope: 'experiences',
  inputSchema: {},
  annotations: READ,
  handler: async (_args, ctx) => fromResult(await experienceTools.listHostBookings(token(ctx))),
});

export const updateExperienceBookingStatus = defineTool({
  name: 'update_experience_booking_status',
  title: 'Confirm / complete / cancel experience booking',
  description:
    'Host actions on an experience booking: confirm a pending one or mark a confirmed one complete. ' +
    '"cancel" refunds the guest and is final. For a host it is NOT performed here: the tool returns a confirmUrl to finish in the Splitt web app. ' +
    'For a Splitt admin, who has no web page for it, it cancels at once, so confirm the exact booking with the user first.',
  access: 'vendor',
  scope: 'experiences',
  inputSchema: { bookingId: uuid('experience booking'), action: z.enum(['confirm', 'complete', 'cancel']) },
  // Confirm and complete still write and cannot be stepped back, so clients should ask first.
  annotations: DESTRUCTIVE,
  handler: async ({ bookingId, action }, ctx) => {
    if (action === 'cancel' && !isAdmin(ctx.role)) return confirmHostCancel();
    return fromResult(await experienceTools.transitionExperienceBooking(bookingId, action, token(ctx)));
  },
});

export const vendorTools = [
  listMyListings,
  createListing,
  updateListing,
  setListingPublished,
  deleteListing,
  archiveListing,
  duplicateListing,
  generateCareGuide,
  generateListingDraft,
  getListingPerformance,
  listBlackoutDates,
  addBlackoutDates,
  removeBlackoutDate,
  listIncomingBookings,
  setBookingReturnStatus,
  proposeBookingReschedule,
  withdrawRescheduleProposal,
  setBookingVendorNotes,
  respondToReview,
  getVendorDashboard,
  getVendorEarnings,
  getVendorPayouts,
  getStripeConnectStatus,
  startStripeConnectOnboarding,
  listMyExperiences,
  createExperience,
  updateExperience,
  setExperienceStatus,
  addExperienceSchedule,
  deleteExperienceSchedule,
  deleteExperience,
  listExperienceHostBookings,
  updateExperienceBookingStatus,
];
