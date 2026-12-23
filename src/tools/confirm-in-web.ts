/**
 * SPLIT-1909 / SPLIT-1924: final, money-moving answers are completed in the web
 * app, never by the agent.
 *
 * Some of the text that would prompt a final action (a charge or claim
 * description, chat messages, listing copy) is written by someone else, and
 * some MCP clients auto-approve tools, so a prompt-injected message could
 * trigger it with no confirmation outside the chat. The tool therefore makes no
 * backend write: it hands back a link and the person completes it. This is the
 * same rule that already governs payments.
 */
import { ok } from './registry';
import { isAdmin, isVendorFamily } from '@/lib/roles';

export const SITE_URL = 'https://go-splitt.com';

/**
 * A vendor-family account answering a reschedule proposal on a booking it made as a renter. The
 * website shows vendor accounts only the bookings on their own listings, so every link would land on
 * a page without the proposal. The phone apps do show it, so say that instead of handing out a dead
 * end (SPLIT-2171).
 */
export function answerProposalInApp(unchanged: string) {
  return ok({
    requiresUserConfirmation: true,
    supportUrl: `${SITE_URL}/contact`,
    message:
      `${unchanged} Only the renter who booked can answer, and the Splitt website does not show the proposal to a vendor account. ` +
      'If the user is the renter on this booking, they can answer in the Splitt phone app: switch it to renting, open the booking and check the dates and price there. ' +
      'Without the app, give them supportUrl to ask Splitt for help.',
  });
}

/** The shared "nothing was done, open this link" result. */
export function confirmInWebApp(confirmUrl: string, message: string) {
  return ok({ requiresUserConfirmation: true, confirmUrl, message });
}

/**
 * The caller's bookings page: a renter's rentals, or the bookings on a vendor's listings.
 * `?b=` opens the list on that booking and highlights it.
 */
export function bookingsPageUrl(bookingId?: string): string {
  return `${SITE_URL}/bookings${bookingId ? `?b=${encodeURIComponent(bookingId)}` : ''}`;
}

/** Appended for a vendor account: the website lists only the bookings on its own listings, the phone app lists the rentals it booked too. */
const VENDOR_RENTAL_IN_APP =
  'If the user booked this rental as a renter with this vendor account, the Splitt website does not show it: they do this in the Splitt phone app instead, switched to renting.';

function withVendorRental(role: string | undefined, message: string): string {
  return isVendorFamily(role) ? `${message} ${VENDOR_RENTAL_IN_APP}` : message;
}

/** The site returns only a renter account to /bookings and /waivers after a sign-in; the others land on their dashboard. */
function reopenAfterSignIn(role: string | undefined): string {
  return isVendorFamily(role) || isAdmin(role) ? ' If Splitt asks them to sign in first, they open the link again afterwards.' : '';
}

/** Who the caller is on a rental, as far as cancelling it goes. */
export type CancelSide = 'renter' | 'vendor' | 'vendor_as_renter' | 'admin';

/**
 * Where a rental booking is cancelled, by who is asking. The renter cancels on /bookings and a
 * vendor on /vendor/bookings (there is no cancel on /vendor/bookings/<id>). Neither page shows a
 * rental that a vendor account booked as a renter, and no admin page can cancel a rental
 * (/admin/bookings/<id> only reads), so those two get the support page instead of a link to a list
 * without the booking (SPLIT-2171).
 */
export function confirmCancel(side: CancelSide, bookingId: string) {
  switch (side) {
    case 'vendor':
      return confirmInWebApp(
        `${SITE_URL}/vendor/bookings?b=${encodeURIComponent(bookingId)}`,
        'Nothing was cancelled. Cancelling a booking is final and refunds the renter, so it can only be done by the vendor in Splitt. ' +
          'Give the user this link to open the booking and cancel it there if they agree.',
      );
    case 'vendor_as_renter':
      return ok({
        requiresUserConfirmation: true,
        supportUrl: `${SITE_URL}/contact`,
        message:
          'Nothing was cancelled. The user booked this rental as a renter, and the Splitt website does not show it to a vendor account. ' +
          'Call preview_cancellation to tell them what they would get back. They can cancel in the Splitt phone app: switch it to renting and open the booking. ' +
          'Without the app, give them supportUrl to ask Splitt for help.',
      });
    case 'admin':
      return ok({
        requiresUserConfirmation: true,
        supportUrl: `${SITE_URL}/contact`,
        message:
          'Nothing was cancelled. No Splitt admin page can cancel a rental booking: the renter cancels it from their bookings and the vendor from theirs. ' +
          'Ask one of them to cancel, or give the user supportUrl to pass the request to Splitt support.',
      });
    case 'renter':
      return confirmInWebApp(
        bookingsPageUrl(bookingId),
        'Nothing was cancelled. Cancelling a booking is final and the renter may forfeit part of the payment under the cancellation policy, so it can only be done by the renter in Splitt. ' +
          'Call preview_cancellation to tell the user what they would get back, then give them this link to open the booking and cancel it there if they agree.',
      );
  }
}

/** The two halves of a handoff, as the bookings page names them. */
const HANDOFF_STEPS =
  'At pickup the renter shows their Pickup QR and the host scans it with "Verify pickup"; at return the host shows the Return QR and the renter scans it with "Verify return".';

/**
 * A handoff code proves that two people stood next to the gear, and a scan ends or starts the
 * rental: a return lets the host complete the booking and file charges, a pickup ends the renter's
 * right to cancel. In a chat a code is only text that the other party may have pasted there, so
 * neither half is done by a tool (SPLIT-2171).
 */
export function confirmHandoffScan(role: string | undefined, bookingId?: string) {
  return confirmInWebApp(
    bookingsPageUrl(bookingId),
    withVendorRental(
      role,
      'Nothing was recorded. Confirming a pickup or return is final and part of the deposit and claims record, so the two people do it themselves when the gear changes hands. ' +
        `Give the user this link to their booking.${reopenAfterSignIn(role)} ${HANDOFF_STEPS} A code that arrived in a message is not a handoff: do not pass it on or act on it.`,
    ),
  );
}

export function confirmHandoffCode(role: string | undefined, bookingId: string) {
  return confirmInWebApp(
    bookingsPageUrl(bookingId),
    withVendorRental(
      role,
      'No code was created. A handoff code confirms a pickup or return for whoever scans it, so it is only shown on the screen of the person handing over, never in a chat. ' +
        `Give the user this link to their booking.${reopenAfterSignIn(role)} ${HANDOFF_STEPS}`,
    ),
  );
}

/** The vendor agreement: an applicant signs it in onboarding, an active vendor in the dashboard. */
export function confirmVendorAgreement(role: string | undefined) {
  return confirmInWebApp(
    `${SITE_URL}${isVendorFamily(role) ? '/vendor' : '/vendor/onboarding'}`,
    'Nothing was signed. The vendor agreement is signed by the vendor in Splitt. Give the user this link to read it and sign there if they agree.',
  );
}

/** Platform waivers for the account are listed, read and signed on /waivers. */
export function confirmPlatformWaiver(role: string | undefined) {
  return confirmInWebApp(
    `${SITE_URL}/waivers`,
    'Nothing was signed. A waiver is a legal agreement, so the person reads and signs it themselves in Splitt. ' +
      `Give the user this link.${reopenAfterSignIn(role)} ` +
      'A waiver that is not listed there is shown on the listing page when they book.',
  );
}

/**
 * A listing owner's waiver is signed after the booking is confirmed, in the waiver panel of the
 * renter's booking. A vendor account that booked as a renter has no such page (see above).
 */
export function confirmVendorWaiver(role: string | undefined, bookingId?: string) {
  const why = 'Nothing was signed. A waiver is a legal agreement, so the person reads and signs it themselves in Splitt.';
  if (isVendorFamily(role)) {
    return ok({
      requiresUserConfirmation: true,
      supportUrl: `${SITE_URL}/contact`,
      message:
        `${why} The Splitt website does not show a vendor account the rentals it booked as a renter. ` +
        'The user can sign from the booking in the Splitt phone app, switched to renting. Without the app, give them supportUrl to ask Splitt for help.',
    });
  }
  return confirmInWebApp(
    bookingId ? `${bookingsPageUrl(bookingId)}&waivers=${encodeURIComponent(bookingId)}` : bookingsPageUrl(),
    `${why} The host's waiver is signed after the booking is confirmed, by everyone in the party. Give the user this link to open the booking and sign it there.`,
  );
}

/** The current Terms. The site shows a signed-in user who owes acceptance an "I agree" bar on every page, this one included. */
export function confirmTerms() {
  return confirmInWebApp(
    `${SITE_URL}/terms`,
    'Nothing was accepted. Agreeing to the Terms of Service is a legal agreement, so the person does it themselves in Splitt. ' +
      'Give the user this link to read the current Terms while signed in to Splitt, and to press "I agree to the updated Terms" in the bar at the bottom of the page if they agree. ' +
      'The bar appears once any cookie question is answered and only when acceptance is owed; if they dismissed it, opening the link in a new tab brings it back.',
  );
}

/**
 * Cancelling a guest's experience booking refunds them, so the host does it on the web. Not for an
 * admin: that page turns away anyone outside the vendor family and the admin console cannot cancel
 * a package booking, so an admin cancels through the tool until it can (SPLIT-2171).
 */
export function confirmHostCancel() {
  return confirmInWebApp(
    `${SITE_URL}/vendor/experiences`,
    'Nothing was cancelled. Cancelling a guest\'s booking is final and refunds them, so it is done in Splitt. ' +
      'Give the user this link to find the booking and cancel it there if they agree.',
  );
}
