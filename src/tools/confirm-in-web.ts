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
import { isVendorFamily } from '@/lib/roles';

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
 * The page where the caller can cancel one rental booking. A vendor cancels
 * from the vendor bookings list (there is no cancel on /vendor/bookings/<id>);
 * a renter from the role-aware list. `?b=` opens the list on that booking and
 * highlights it. Any role that is not clearly a vendor falls back to the renter
 * list, which is where an admin acting as a renter lands too.
 */
export function bookingConfirmUrl(role: string | undefined, bookingId: string): string {
  const base = isVendorFamily(role) ? '/vendor/bookings' : '/bookings';
  return `${SITE_URL}${base}?b=${encodeURIComponent(bookingId)}`;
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
