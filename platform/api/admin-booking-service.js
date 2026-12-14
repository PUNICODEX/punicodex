/**
 * Admin booking actions shared by the local Express server and Vercel functions.
 */

const {
  getSlotById,
  createBooking,
  getBookingById,
  setBookingStatus,
  goLive,
  endBooking,
  getDashboardMetrics,
  updateBookingStripeSession,
  isBundleSlot,
  getBundleMembers,
} = require('./bookings');
const { createBookingCheckoutSession } = require('./stripe');
const { logAction } = require('./admin-actions');
const {
  notifyApplicationApproved,
  notifyApproved,
  notifyRejected,
  notifyLive,
  notifyTrialStarted,
  sendAnalyticsReport,
  sendBookingConfirmation,
  getSiteDisplayName,
  sandboxPanelUrl,
} = require('./email');
const { getAllBookings, getBookingCount, getBookingStats, getRevenueStats } = require('./admin');
const { run, transaction } = require('../db/operational');
const discountService = require('./discount-service');
const { runTrialReminders } = require('../scripts/trial-reminders');
const { runLeaseExpiry } = require('../scripts/lease-expiry');
const { validateMeta } = require('./booking-validation');

function computeBookingAmount(slot, months, trial) {
  const isTrial = trial > 0;
  const isYearly = months === 12 && !isTrial;
  return isTrial
    ? slot.price_cents
    : isYearly
      ? Math.round(slot.price_cents * 12 * 0.9)
      : slot.price_cents * months;
}

class AdminBookingError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Audit-trail actor. Legacy admin routes pass the raw x-admin-token string;
 * the unified admin portal passes the requirePortal auth object ({user,
 * role}) so the audit row records the portal user id instead.
 */
function auditActor(actor) {
  if (actor && typeof actor === 'object') return { adminUserId: actor.user?.id ?? null };
  return { adminToken: actor || null };
}

function parseMonths(value) {
  const months = parseInt(value, 10) || 12;
  if (![1, 12].includes(months)) {
    throw new AdminBookingError(400, 'leaseMonths must be 1 or 12');
  }
  return months;
}

function parseTrial(value) {
  const trial = parseInt(value, 10) || 0;
  if (![0, 3, 6].includes(trial)) {
    throw new AdminBookingError(400, 'trialMonths must be 0, 3, or 6');
  }
  return trial;
}

async function listBookings({ status, site } = {}) {
  return {
    bookings: await getAllBookings(status || null, site || null),
    stats: await getBookingStats(site || null),
  };
}

/**
 * Paged booking roster for the unified admin portal (Leasing section).
 * Returns the envelope the Leasing page renders: filtered/paged items, the
 * full stats block (incl. per-status counts) and a true 30-day revenue
 * summary derived from the daily revenue series.
 */
async function listBookingsPortal({ status, site, search, limit = 100, offset = 0 } = {}) {
  const [items, total, stats, revenue] = await Promise.all([
    getAllBookings(status || null, site || null, { search: search || null, limit, offset }),
    getBookingCount({ status: status || null, siteSlug: site || null, search: search || null }),
    getBookingStats(site || null),
    getRevenueStats(30),
  ]);
  const revenue30dCents = revenue.daily.reduce((sum, d) => sum + (Number(d.revenue_cents) || 0), 0);
  const bookings30d = revenue.daily.reduce((sum, d) => sum + (Number(d.bookings) || 0), 0);
  return {
    items,
    total,
    limit,
    offset,
    stats,
    revenue: {
      days: 30,
      revenueCents: revenue30dCents,
      revenueDollars: (revenue30dCents / 100).toFixed(2),
      bookings: bookings30d,
    },
  };
}

async function getRevenue({ days } = {}) {
  const d = parseInt(days, 10) || 30;
  return getRevenueStats(Math.min(d, 365));
}

async function createBookingAdmin(
  {
    slotId,
    email,
    companyName,
    websiteUrl,
    customHeading,
    customSubtitle,
    leaseMonths = 12,
    trialMonths = 0,
  },
  adminToken
) {
  if (!slotId || !email) {
    throw new AdminBookingError(400, 'slotId and email required');
  }

  const months = parseMonths(leaseMonths);
  const trial = parseTrial(trialMonths);
  if (trial >= months) {
    throw new AdminBookingError(400, 'trialMonths must be less than leaseMonths');
  }

  const slot = await getSlotById(slotId);
  if (!slot) throw new AdminBookingError(404, 'Slot not found');

  const metaError = validateMeta(slot.width, customHeading, customSubtitle);
  if (metaError) throw new AdminBookingError(400, metaError);

  const siteSlug = slot.site_slug || 'nike';
  let bookingResult;
  try {
    bookingResult = await createBooking({
      slotId,
      email,
      companyName,
      websiteUrl,
      customHeading,
      customSubtitle,
      leaseMonths: months,
      trialMonths: trial,
      siteSlug,
    });
  } catch (err) {
    if (err.status === 409) {
      throw new AdminBookingError(409, err.message);
    }
    if (err.code === 'SQLITE_BUSY') {
      throw new AdminBookingError(409, 'This space was just claimed — please retry');
    }
    throw err;
  }
  const { id, token } = bookingResult;
  await setBookingStatus(id, 'pending_upload', 'Admin-created trial lease');

  await logAction({
    ...auditActor(adminToken),
    action: 'admin.booking.create',
    bookingId: id,
    payload: { siteSlug, leaseMonths: months, trialMonths: trial },
  });

  return {
    bookingId: id,
    token,
    status: 'pending_upload',
    leaseMonths: months,
    trialMonths: trial,
  };
}

async function approveApplication(id, adminToken) {
  const booking = await getBookingById(id);
  if (!booking) throw new AdminBookingError(404, 'Booking not found');
  if (booking.status !== 'pending_application') {
    throw new AdminBookingError(400, 'Booking is not pending application');
  }

  const slot = await getSlotById(booking.slot_id);
  if (!slot) throw new AdminBookingError(404, 'Slot not found');

  let months = booking.lease_months || 1;
  const trial = booking.trial_months || 0;
  const originalMonths = months;
  const baseAmountCents = computeBookingAmount(slot, originalMonths, trial);
  const siteSlug = slot.site_slug || 'nike';
  const siteName = getSiteDisplayName(siteSlug);

  // Sponsorship discount codes (bookings only — this system never touches
  // patrons). The code was stored unvalidated at application time;
  // re-validate authoritatively now. A code that died since application must
  // never block approval: fall back to full price and note it for the admin.
  let amountCents =
    booking.pricing_model === 'quoted' && Number(booking.quoted_amount_cents) > 0
      ? Number(booking.quoted_amount_cents)
      : baseAmountCents;
  if (booking.pricing_model === 'complimentary') amountCents = 0;
  let effectiveTrial = trial;
  let appliedDiscount = null;
  let discountNote = null;

  if (booking.discount_code) {
    const check = await discountService.validateCode({
      code: booking.discount_code,
      siteSlug,
      leaseMonths: originalMonths,
      priceCents: slot.price_cents,
      slotId: booking.slot_id,
    });
    if (check.valid) {
      const terms = check.terms;
      if (terms.kind === 'free_months') {
        // Complimentary for N months: the placement IS the free term — no
        // Stripe, no card, ends with the term. Persist the adjusted lease so
        // goLive ends it correctly.
        months = terms.freeMonths;
        amountCents = 0;
      } else if (terms.kind === 'free_months_then_price') {
        // Stripe subscription with free_months×30 trial days, recurring
        // then_price_cents/mo.
        effectiveTrial = terms.freeMonths;
        amountCents = terms.thenPriceCents;
      } else if (terms.kind === 'trial_extension') {
        // Trial-month terms on a carded subscription: extend the booking's
        // trial; the recurring price is the slot's monthly price.
        effectiveTrial = trial + terms.freeMonths;
        amountCents = slot.price_cents;
      } else {
        amountCents = discountService.computePrice({
          priceCents: baseAmountCents,
          leaseMonths: originalMonths,
          ...terms,
        }).finalCents;
      }
      appliedDiscount = check;
    } else {
      discountNote = `Discount code ${booking.discount_code} not applied (${check.reason}); full price charged.`;
    }
  }

  // The effective free term (raw trial + code-granted months) must stay
  // strictly inside the lease — the same rule the customer path enforces — so
  // a code can never push billing to/past the lease end.
  if (effectiveTrial >= months) {
    throw new AdminBookingError(400, 'Effective trial must be shorter than the lease');
  }

  // ── Complimentary redemption (founding-sponsor pitches) ────────────────
  // A code that reduces the term to nil never touches Stripe: no card, no
  // checkout, no auto-renewal. The booking goes straight to 'approved' (the
  // same state a paid booking reaches after payment) and the sponsor
  // receives their dashboard link instead of a payment page.
  if (amountCents === 0 && (appliedDiscount || booking.pricing_model === 'complimentary')) {
    const note = discountNote
      ? [booking.admin_note, discountNote].filter(Boolean).join(' | ')
      : null;
    await setBookingStatus(booking.id, 'approved', note);
    if (months !== originalMonths) {
      await run('UPDATE bookings SET lease_months = $1 WHERE id = $2', [months, booking.id]);
    }

    if (appliedDiscount) {
      const redemption = await discountService.redeem({
        codeId: appliedDiscount.codeId,
        bookingId: booking.id,
        email: booking.email,
        originalCents: baseAmountCents,
        finalCents: 0,
      });
      if (!redemption.ok) {
        console.error(
          `Discount code ${booking.discount_code} redemption failed (${redemption.reason}) for complimentary booking ${booking.id}`
        );
      }
    }

    const updated = await getBookingById(booking.id);
    const panelUrl = await sandboxPanelUrl(booking.email);
    sendBookingConfirmation({
      email: booking.email,
      slotName: slot.name,
      companyName: booking.company_name,
      amountCents: 0,
      token: booking.analytics_token,
      customHeading: booking.custom_heading,
      customSubtitle: booking.custom_subtitle,
      leaseMonths: months,
      trialMonths: 0,
      siteSlug,
      complimentary: true,
      panelUrlOverride: panelUrl,
    }).catch(() => {});

    await logAction({
      ...auditActor(adminToken),
      action: 'admin.booking.approve-application',
      bookingId: booking.id,
      payload: {
        amountCents: 0,
        complimentary: true,
        discountCode: appliedDiscount?.code || null,
        originalCents: baseAmountCents,
      },
    });

    return {
      success: true,
      status: 'approved',
      complimentary: true,
      discount: appliedDiscount
        ? {
            code: appliedDiscount.code,
            kind: appliedDiscount.terms.kind,
            originalCents: baseAmountCents,
            finalCents: 0,
          }
        : null,
      booking: updated,
    };
  }

  // ── Redeem BEFORE creating the Stripe session ──────────────────────────
  // redeem() is atomic (guarded UPDATE + transaction): when two approvals
  // race over the same single-use code, exactly one wins. The loser must
  // abort here — before any checkout session exists, before the status
  // flips, before the sponsor is emailed — otherwise both sides produce
  // discounted sessions for one code use. (The complimentary path above
  // keeps its own semantics: no Stripe session is ever created there.)
  if (appliedDiscount) {
    const redemption = await discountService.redeem({
      codeId: appliedDiscount.codeId,
      bookingId: booking.id,
      email: booking.email,
      originalCents: baseAmountCents,
      finalCents: amountCents,
    });
    if (!redemption.ok) {
      throw new AdminBookingError(
        409,
        `Discount code ${booking.discount_code} could not be redeemed (${redemption.reason}); approval aborted, no checkout session created`
      );
    }
  }

  let stripeResult;
  try {
    stripeResult = await createBookingCheckoutSession({
      bookingId: booking.id,
      email: booking.email,
      slotName: slot.name,
      amountCents,
      token: booking.analytics_token,
      leaseMonths: months,
      trialMonths: effectiveTrial,
      siteSlug,
      siteName,
    });
  } catch (stripeErr) {
    // The redemption already happened; without compensation a Stripe outage
    // burns the code while the sponsor was never charged. Roll it back and
    // rethrow so the admin can retry the approval.
    if (appliedDiscount) {
      try {
        await discountService.unredeem({
          codeId: appliedDiscount.codeId,
          bookingId: booking.id,
        });
      } catch (rollbackErr) {
        console.error(`Discount rollback failed for booking ${booking.id}:`, rollbackErr.message);
      }
    }
    throw stripeErr;
  }

  await updateBookingStripeSession(booking.id, stripeResult.sessionId);
  // Append the dead-code note without clobbering the sponsor's application
  // note, and persist adjusted trial terms for goLive / trial reminders.
  const note = discountNote ? [booking.admin_note, discountNote].filter(Boolean).join(' | ') : null;
  await setBookingStatus(booking.id, 'pending_payment', note);
  if (effectiveTrial !== trial) {
    await run('UPDATE bookings SET trial_months = $1 WHERE id = $2', [effectiveTrial, booking.id]);
  }

  notifyApplicationApproved({
    email: booking.email,
    slotName: slot.name,
    companyName: booking.company_name,
    stripeUrl: stripeResult.sessionUrl,
    siteSlug,
  }).catch(() => {});

  await logAction({
    ...auditActor(adminToken),
    action: 'admin.booking.approve-application',
    bookingId: booking.id,
    payload: {
      amountCents,
      sessionId: stripeResult.sessionId,
      ...(appliedDiscount
        ? { discountCode: appliedDiscount.code, originalCents: baseAmountCents }
        : {}),
    },
  });

  return {
    success: true,
    status: 'pending_payment',
    stripeUrl: stripeResult.sessionUrl,
    ...(appliedDiscount
      ? {
          discount: {
            code: appliedDiscount.code,
            kind: appliedDiscount.terms.kind,
            originalCents: baseAmountCents,
            finalCents: amountCents,
            freeMonths: appliedDiscount.pricing.freeMonths,
            thenPriceCents: appliedDiscount.pricing.thenPriceCents,
          },
        }
      : {}),
  };
}

async function approveBooking(id, note, adminToken, { notify = true } = {}) {
  const booking = await getBookingById(id);
  if (!booking) throw new AdminBookingError(404, 'Booking not found');
  // Approval is the creative-review gate: only a booking awaiting review may
  // be approved. Without this guard an admin could approve an ended/rejected
  // booking (resurrecting a dead lease with its slots already released) or
  // re-approve an approved/live one (duplicate sponsor notification, audit
  // noise). pending_upload stays approvable: admin-created trial leases are
  // approved before the first creative arrives (the upload then re-enters
  // review as pending_approval).
  if (!['pending_upload', 'pending_approval'].includes(booking.status)) {
    throw new AdminBookingError(400, `Cannot approve a booking in status: ${booking.status}`);
  }
  await setBookingStatus(id, 'approved', note || null);
  await logAction({
    ...auditActor(adminToken),
    action: 'admin.booking.approve',
    bookingId: booking.id,
    payload: { note: note || null },
  });
  // notify=false suppresses the publish-hint mail: approveAndGoLive publishes
  // immediately, so the sponsor must hear only the go-live notice (audit
  // logging above is unconditional).
  if (notify) {
    notifyApproved({
      email: booking.email,
      slotName: booking.slot_name,
      companyName: booking.company_name,
      bookingToken: booking.analytics_token,
      siteSlug: booking.site_slug,
    }).catch(() => {});
  }
  return { success: true, status: 'approved' };
}

async function rejectBooking(id, note, adminToken) {
  const booking = await getBookingById(id);
  if (!booking) throw new AdminBookingError(404, 'Booking not found');
  // Rejection is only meaningful while the booking awaits payment, an
  // application decision, or creative review. Rejecting a live/ended booking
  // would run the slot-release below against inventory that may since have
  // been resold — the exact wipe this guard prevents.
  if (!['pending_application', 'pending_approval', 'pending_upload'].includes(booking.status)) {
    throw new AdminBookingError(400, `Cannot reject a booking in status: ${booking.status}`);
  }
  const reason = note || 'Does not meet guidelines';

  // Stop the money before touching the DB: abort entirely when Stripe is
  // unreachable so the admin can retry without a half-rejected booking.
  if (booking.stripe_subscription_id) {
    try {
      const { getStripe } = require('./stripe');
      await getStripe().subscriptions.cancel(booking.stripe_subscription_id);
    } catch (stripeErr) {
      throw new AdminBookingError(
        502,
        `Stripe unreachable — subscription NOT cancelled, booking NOT rejected, retry (${stripeErr.message})`
      );
    }
  }

  const members = (await isBundleSlot(booking.slot_id))
    ? await getBundleMembers(booking.slot_id)
    : [];

  await transaction(async ({ run: tRun }) => {
    await tRun(
      `UPDATE bookings SET status = 'rejected', admin_note = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [reason, id]
    );

    // Rejecting always frees the frame — a rejected booking must never keep a
    // slot reserved. The current_booking_id predicate ensures a slot that has
    // since been resold to a newer booking is untouched.
    await tRun(
      `UPDATE ad_slots SET status = 'available', current_booking_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND current_booking_id = $2`,
      [booking.slot_id, id]
    );
    for (const memberId of members) {
      await tRun(
        `UPDATE ad_slots SET status = 'available', current_booking_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND current_booking_id = $2`,
        [memberId, id]
      );
    }
  });

  await logAction({
    ...auditActor(adminToken),
    action: 'admin.booking.reject',
    bookingId: booking.id,
    payload: { note: reason },
  });
  notifyRejected({
    email: booking.email,
    slotName: booking.slot_name,
    companyName: booking.company_name,
    note: reason,
    bookingToken: booking.analytics_token,
    siteSlug: booking.site_slug,
  }).catch(() => {});
  return { success: true, status: 'rejected', slotReleased: true };
}

async function goLiveBooking(id, adminToken) {
  const booking = await getBookingById(id);
  if (!booking) throw new AdminBookingError(404, 'Booking not found');
  await goLive(id);
  await logAction({
    ...auditActor(adminToken),
    action: 'admin.booking.golive',
    bookingId: booking.id,
    payload: { trialMonths: booking.trial_months, leaseMonths: booking.lease_months },
  });

  const isTrial = (booking.trial_months || 0) > 0;
  if (isTrial) {
    notifyTrialStarted({
      email: booking.email,
      slotName: booking.slot_name,
      companyName: booking.company_name,
      trialMonths: booking.trial_months,
      trialEndsAt: booking.trial_ends_at,
      bookingToken: booking.analytics_token,
      siteSlug: booking.site_slug,
    }).catch(() => {});
  } else {
    notifyLive({
      email: booking.email,
      slotName: booking.slot_name,
      companyName: booking.company_name,
      bookingToken: booking.analytics_token,
      leaseMonths: booking.lease_months,
      siteSlug: booking.site_slug,
    }).catch(() => {});
  }

  return { success: true, status: 'live', trial: isTrial };
}

/**
 * One-step creative approval + publication for reviewers who have already
 * judged the creative: approveBooking's audit, then goLive's. Exactly ONE
 * sponsor mail goes out — the live/trial notice from goLiveBooking; the
 * publish-hint mail would contradict it seconds earlier.
 */
async function approveAndGoLive(id, note, adminToken) {
  await approveBooking(id, note, adminToken, { notify: false });
  return goLiveBooking(id, adminToken);
}

async function endBookingAdmin(id, adminToken) {
  const booking = await getBookingById(id);
  if (!booking) throw new AdminBookingError(404, 'Booking not found');
  if (['ended', 'cancelled', 'canceled', 'rejected'].includes(booking.status)) {
    throw new AdminBookingError(400, `Booking is already ${booking.status}`);
  }

  if (booking.stripe_subscription_id) {
    try {
      const { getStripe } = require('./stripe');
      await getStripe().subscriptions.cancel(booking.stripe_subscription_id);
    } catch (stripeErr) {
      // ABORT the whole End: an ended booking can never be retried (the
      // already-ended guard above blocks it), so proceeding would strand a
      // live subscription behind a dead lease with no way back.
      throw new AdminBookingError(
        502,
        `Stripe unreachable — booking NOT ended, retry (${stripeErr.message})`
      );
    }
  }

  await endBooking(id, { skipStripeCancel: true });

  // The sponsor always hears about a revocation: placement ends immediately,
  // the creative is purged after the 30-day grace period (lease-expiry cron).
  try {
    const { notifyRevoked } = require('./email');
    await notifyRevoked({
      email: booking.email,
      slotName: booking.slot_name,
      companyName: booking.company_name,
      siteSlug: booking.site_slug,
    });
  } catch (mailErr) {
    console.error('Revocation email failed:', mailErr.message);
  }

  await logAction({
    ...auditActor(adminToken),
    action: 'admin.booking.end',
    bookingId: booking.id,
  });
  return { success: true, status: 'ended' };
}

async function sendBookingReport(id, adminToken) {
  const booking = await getBookingById(id);
  if (!booking) throw new AdminBookingError(404, 'Booking not found');
  const metrics = await getDashboardMetrics(booking.analytics_token);
  if (!metrics) throw new AdminBookingError(404, 'Booking metrics not found');
  await sendAnalyticsReport({
    email: booking.email,
    booking: metrics.booking,
    metrics: metrics.metrics,
  });
  await logAction({
    ...auditActor(adminToken),
    action: 'admin.booking.report',
    bookingId: booking.id,
  });
  return { sent: true };
}

async function runTrialRemindersAdmin(adminToken) {
  const result = await runTrialReminders();
  await logAction({
    ...auditActor(adminToken),
    action: 'admin.trial-reminders',
    payload: result,
  });
  return { success: true, ...result };
}

async function runLeaseExpiryAdmin(adminToken) {
  const result = await runLeaseExpiry();
  await logAction({
    ...auditActor(adminToken),
    action: 'admin.lease-expiry',
    payload: result,
  });
  return { success: true, ...result };
}

module.exports = {
  AdminBookingError,
  listBookings,
  listBookingsPortal,
  getRevenue,
  createBookingAdmin,
  approveApplication,
  approveBooking,
  rejectBooking,
  goLiveBooking,
  approveAndGoLive,
  endBookingAdmin,
  sendBookingReport,
  runTrialRemindersAdmin,
  runLeaseExpiryAdmin,
};
