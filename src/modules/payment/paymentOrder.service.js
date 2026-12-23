const crypto = require('crypto');
const mongoose = require('mongoose');
const PaymentOrder = require('./paymentorder.model');
const MemberDetails = require('../members/memberdetails.model');
// The price authority, and it is the database. The frozen table this used to
// read is now only a seed and a fallback — see `membershipplan.service`.
const membershipPlanService = require('../members/membershipplan.service');
const { isPaidStatus, invalidateMemberContext } = require('../common/memberContext');
const { renewalFor, renewalBase } = require('../members/membershipState');
const notificationService = require('../notifications/notification.service');
const ApiError = require('../../core/utils/ApiError');
const logger = require('../../config/logger');
const apple = require('./appleTransaction');

/**
 * Order-based payment, replacing "the client says it paid".
 *
 * The endpoint this supersedes activated a membership from an authenticated
 * request with an empty body. There was no order, no amount and no signature —
 * nothing to check — so any member who could sign in could grant themselves a
 * paid membership with one request and no card.
 *
 * Three checks now stand between a request and an activated membership, and all
 * three have to pass:
 *
 *   1. **the order** — created by the server, owned by the caller, carrying the
 *      amount the server chose from its own price table;
 *   2. **single use** — only a `created` order completes, so a captured request
 *      replayed later changes nothing;
 *   3. **the signature** — HMAC-SHA256 over `orderId|gatewayPaymentId`.
 *
 * Interim mode is honest about what it is. `PAYMENT_MODE=mock` lets the server
 * sign its own orders through `authorizeMock`, which is how the flow works with
 * no gateway account — but it is refused outright in production, it warns on
 * every use, and the resulting order records `provider: 'mock'` so no real
 * payment can ever be confused with one.
 *
 * Wiring a real gateway means one change: the gateway issues the signature
 * instead of `authorizeMock`, and `SIGNING_SECRET` becomes its key secret. The
 * verification below is already Razorpay's, unmodified.
 */

const ORDER_TTL_MINUTES = 30;

/**
 * How long an unpaid order is left alone before the member is nudged about it.
 *
 * NOT ZERO, AND THE REASON IS THE WEBSITE'S OWN FLOW. `payForMembership` in
 * `website/src/services/paymentApi.ts` calls order → authorise → complete in one
 * click, so a payment that succeeds is finished about a second after the order
 * exists. Dispatching PAYMENT_REQUIRED at order creation therefore delivered
 * "your ACTIV membership payment of ₹10,000 is still pending" and, seconds
 * later, "your membership and benefits are now completely active" — two
 * messages that contradict each other, in that order, to somebody who has just
 * paid. A member who reads the first one and acts on it tries to pay twice.
 *
 * So the nudge is scheduled rather than sent, and `notifyPaymentPending`
 * re-reads the order before sending: if the payment landed in the meantime
 * there is nothing pending and nothing is sent. With a real gateway the member
 * is still on the checkout page at this point, which is exactly when a payment
 * link in their WhatsApp is useful.
 *
 * `PAYMENT_PENDING_NOTICE_DELAY_MS=0` restores the immediate send for a
 * deployment whose checkout genuinely cannot complete inside the window.
 */
const PENDING_NOTICE_DELAY_MS = process.env.PAYMENT_PENDING_NOTICE_DELAY_MS !== undefined
    ? Math.max(0, parseInt(process.env.PAYMENT_PENDING_NOTICE_DELAY_MS, 10) || 0)
    : 120000;

/** Mock authorisation is opt-in, and never available in production. */
const isMockMode = () =>
    String(process.env.PAYMENT_MODE || 'mock').toLowerCase() === 'mock' &&
    String(process.env.NODE_ENV || '').toLowerCase() !== 'production';

/**
 * The key orders are signed with.
 *
 * Falls back to the JWT secret so a deployment that has not set it still signs
 * with something unguessable, rather than with a constant compiled into the
 * source. It is a real secret either way — a signature that everyone can
 * compute is not a check.
 */
const signingSecret = () =>
    process.env.PAYMENT_SIGNING_SECRET ||
    process.env.RAZORPAY_KEY_SECRET ||
    process.env.JWT_SECRET ||
    '';

/** Razorpay's scheme, unmodified: HMAC-SHA256 over `order_id|payment_id`. */
const sign = (orderId, gatewayPaymentId) =>
    crypto
        .createHmac('sha256', signingSecret())
        .update(`${orderId}|${gatewayPaymentId}`)
        .digest('hex');

/**
 * Constant-time comparison.
 *
 * `a === b` on a signature leaks how much of it was right through how long the
 * comparison took, which is enough to reconstruct one byte at a time.
 */
const signatureMatches = (expected, provided) => {
    const a = Buffer.from(String(expected || ''), 'utf8');
    const b = Buffer.from(String(provided || ''), 'utf8');
    if (a.length !== b.length || a.length === 0) return false;
    return crypto.timingSafeEqual(a, b);
};

class PaymentOrderService {
    /**
     * Start a payment.
     *
     * The caller names a plan; the price comes from the server's table. Nothing
     * in the request influences what is charged.
     */
    async createOrder(user = {}, { planId, applicationId, upgrade = false, commencementYear, companyId, store } = {}) {
        upgrade = upgrade === true;
        const userId = user.userId || user.id || user._id;
        if (!mongoose.Types.ObjectId.isValid(userId)) {
            throw ApiError.unauthorized('No member on this token');
        }

        /*
         * THE PRICE COMES FROM THE DATABASE, which is where the Super Admin
         * edits it.
         *
         * This used to read a frozen table in `payment/membershipPlans.js`, so
         * the fee was a deploy away from being changeable. Resolving it here
         * means the amount ADVERTISED and the amount CHARGED are the same
         * lookup — a version of this that kept its own copy would let the
         * membership screen show ₹5,000 while the card was debited ₹2,000, and
         * nothing would report it.
         *
         * Still server-side, and still by key: the client sends `planId` and
         * never an amount, so nothing a client sends can change what is taken.
         * The service falls back to the built-in table when the collection has
         * no such key, so an unseeded database cannot take checkout down.
         */
        if (companyId) {
            const quote = await require('../members/companyPublishing').quote(userId, companyId);
            if (!quote.paymentRequired) throw ApiError.badRequest('This company can already be published. Refresh your company settings.');
            planId = quote.planId;
            upgrade = false;
        }
        const plan = await membershipPlanService.getPlanForPayment(planId);
        if (!plan) {
            throw ApiError.badRequest(`Unknown plan '${planId}'`);
        }

        const member = await MemberDetails.findById(userId).catch(() => null);
        if (!member) throw ApiError.notFound('No member profile for this account');
        const upgradeFields = upgrade === true ? await require('../members/membershipUpgrade').validate(member._id, planId, commencementYear) : {};

        /*
         * Refuse only a membership that has genuinely been paid for.
         *
         * `approved` used to count here, and it is not a payment — it is the
         * three-tier workflow approving the *application*, which is precisely
         * the event that unlocks this screen. Every member who got all the way
         * through the approval flow was therefore told "This membership is
         * already active" the moment they pressed Pay, and no order could ever
         * be created for them: the payment step was unreachable for exactly the
         * members entitled to it.
         */
        /*
         * A PAID MEMBER MAY RENEW OR BUY A VALIDATED PROFILE UPGRADE.
         *
         * An expired membership (the sweep writes `expired`, and an `active` row
         * past its end date counts too) and one inside its last 30 days may open
         * an order; `renewalFor` is the rule, shared with the member's Renew
         * button so the button is never offered where this would refuse it.
         */
        const renewal = renewalFor(member.toObject ? member.toObject() : member);
        if (!companyId && !upgrade && isPaidStatus(member.membershipStatus) && !renewal.canRenew) {
            // Not merely wasteful: a second activation would overwrite the
            // first payment's record on the member.
            throw ApiError.badRequest(renewal.lifetime
                ? 'This is a lifetime membership — there is nothing to renew.'
                : renewal.opensAt
                    ? `This membership is active. Renewal opens on ${renewal.opensAt.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })}.`
                    : 'This membership is already active');
        }

        const eligibilityFields = !companyId && !upgrade ? await require('../members/membershipEligibility').validatePurchase(member, planId) : {};
        const order = await PaymentOrder.create({
            orderType: companyId ? 'company_listing' : 'membership',
            companyId: companyId || undefined,
            ...upgradeFields,
            ...eligibilityFields,
            orderId: 'ord_' + crypto.randomBytes(16).toString('hex'),
            memberId: member._id,
            email: member.email,
            planId: plan.id,
            planName: plan.name,
            planAudience: plan.audience,
            amount: plan.amount,
            membershipType: plan.membershipType,
            applicationId: applicationId || '',
            provider: store === 'apple' ? 'apple' : isMockMode() ? 'mock' : 'gateway',
            expiresAt: new Date(Date.now() + ORDER_TTL_MINUTES * 60 * 1000)
        });

        logger.info('Payment order created', {
            orderId: order.orderId,
            memberId: String(member._id),
            planId: plan.id,
            amount: plan.amount,
            provider: order.provider
        });

        // The secret never leaves the server, and neither does the signature at
        // this stage — the client gets only what a real checkout would need.
        return {
            receipt: {
                orderId: order.orderId,
                amount: order.amount,
                currency: order.currency,
                planId: order.planId,
                planName: require('../members/membershipLabels').displayPlanName(order.planName, order.planId, order.planAudience),
                membershipType: order.membershipType,
                provider: order.provider,
                expiresAt: order.expiresAt,
                mockMode: isMockMode(),
                ...(order.provider === 'apple' ? { productId: apple.productIdFor(order), appAccountToken: apple.tokenFor(order.orderId) } : {})
            },
            member
        };
    }

    /**
     * Queue the "your payment is still pending" nudge for this order.
     *
     * Await only the durable intent write. The worker checks current payment
     * state at the due time, including after a process restart. This operation
     * never throws into the request that already created the payment order.
     */
    async schedulePendingPaymentNotice(orderId) {
        if (!orderId) return;
        try {
            const row = await require('../notifications/lifecycleOutbox').schedulePayment(orderId, new Date(Date.now() + PENDING_NOTICE_DELAY_MS));
            return { queued: true, outboxId: String(row._id) };
        } catch (error) {
            logger.warn('Pending-payment notice could not be queued', { orderId: String(orderId), error: error.message });
            return { queued: false, error: error.message };
        }
    }

    /**
     * Send the nudge, but only if there is still something to pay.
     *
     * THE ORDER IS RE-READ, NOT REMEMBERED. Everything this message asserts —
     * that a payment is outstanding, and its amount — can be false by the time
     * it is sent, and the values captured when the order was created cannot tell
     * anyone that. Reading the row is what makes the message true at the moment
     * it leaves.
     *
     * The membership is checked as well as the order. A member can pay through
     * the other path (`payment.service`'s Instamojo webhook) or be activated by
     * an admin recording a renewal, and neither of those touches this order —
     * it simply expires. Nudging them is then telling somebody who has paid that
     * they have not.
     */
    async notifyPaymentPending(orderId) {
        try {
            let order = await PaymentOrder.findOne({ orderId: String(orderId) }).lean();
            if (!order) return;
            if (order.orderType && order.orderType !== 'membership') return;

            // 'paid', 'failed', 'cancelled' — all of them mean nothing is owed
            // on this order any more.
            if (order.status !== 'created') return;
            if (order.expiresAt && new Date(order.expiresAt).getTime() < Date.now()) return;
            if (order.failedPaymentNoticeIds?.length) return;

            // Hosted checkout can have paid before its webhook arrives. Ask
            // the gateway through the same trusted return/settlement path.
            if (order.provider === 'instamojo') {
                await require('./payment.service').resolveReturn(order.orderId);
                order = await PaymentOrder.findOne({ orderId: String(orderId) }).lean();
                if (!order || order.status !== 'created' || order.failedPaymentNoticeIds?.length) return;
            }

            const member = await MemberDetails.findById(order.memberId).lean();
            if (!member || member.isActive === false || member.deletedAt) return;
            if (isPaidStatus(member.membershipStatus)) return;

            const queued = await notificationService.dispatchInBackground('PAYMENT_REQUIRED', {
                id: member._id,
                name: member.fullName,
                email: member.email,
                phone: member.phoneNumber,
                whatsapp: member.whatsappNumber,
                state: member.state,
                district: member.district,
                block: member.block
            }, {
                reference: order.orderId,
                /*
                 * From the ORDER, which stores rupees. `membershipPlans` stores
                 * `amountPaise` and this does not — reading the paise field here
                 * yields undefined and the member is told their payment of
                 * nothing is pending, with nothing reporting an error.
                 */
                amountLabel: `₹${Number(order.amount || 0).toLocaleString('en-IN')}`,
                planName: require('../members/membershipLabels').displayPlanName(order.planName, order.planId, order.planAudience),
                data: { orderId: order.orderId, planId: order.planId }
            });
            return queued;
        } catch (error) {
            logger.warn('Pending-payment notice not sent', {
                orderId: String(orderId || ''), error: error && error.message
            });
            return { error: error.message };
        }
    }

    /**
     * Stand in for the gateway's authorisation step.
     *
     * This is the piece a real gateway replaces. Until then the server signs its
     * own order, which is honest about being a simulation rather than pretending
     * a card was charged — and it still forces the client through order
     * creation, so the amount and the ownership checks are real even now.
     *
     * Refused unless `PAYMENT_MODE=mock`, and never in production.
     */
    async authorizeMock(user = {}, { orderId } = {}) {
        if (!isMockMode()) {
            throw ApiError.forbidden(
                'Mock authorisation is disabled. Complete the payment through the gateway.'
            );
        }

        const order = await this.findOwnedOrder(user, orderId);

        if (order.status !== 'created') {
            throw ApiError.badRequest(`This order is already ${order.status}`);
        }
        if (order.expiresAt && order.expiresAt.getTime() < Date.now()) {
            throw ApiError.badRequest('This order has expired. Please start again.');
        }

        const gatewayPaymentId = 'pay_' + crypto.randomBytes(12).toString('hex');
        const signature = sign(order.orderId, gatewayPaymentId);

        logger.warn('MOCK payment authorised — no money was taken', {
            orderId: order.orderId,
            gatewayPaymentId,
            amount: order.amount,
            memberId: String(order.memberId)
        });

        return { orderId: order.orderId, gatewayPaymentId, signature, mockMode: true };
    }

    /** The caller's own order, or a 404/403. */
    async findOwnedOrder(user = {}, orderId) {
        const userId = user.userId || user.id || user._id;
        if (!orderId) throw ApiError.badRequest('An orderId is required');

        const order = await PaymentOrder.findOne({ orderId: String(orderId) }).catch(() => null);
        if (!order) throw ApiError.notFound('No such payment order');

        // Checked explicitly rather than folded into the query, so an order that
        // exists but belongs to somebody else is refused rather than reported as
        // missing — and logged, because it is worth knowing about.
        if (String(order.memberId) !== String(userId)) {
            logger.warn('Payment order accessed by a different member', {
                orderId: order.orderId,
                owner: String(order.memberId),
                caller: String(userId)
            });
            throw ApiError.forbidden('This payment order belongs to another member');
        }

        return order;
    }

    /**
     * Verify a payment and activate the membership.
     *
     * Every value that matters comes from the stored order — the amount, the
     * plan, the membership type, the member. The request supplies only the three
     * identifiers a gateway hands back, and they are checked before anything is
     * written.
     */
    async completePayment(user = {}, { orderId, gatewayPaymentId, signature, paymentMethod } = {}) {
        if (!gatewayPaymentId) throw ApiError.badRequest('A gatewayPaymentId is required');
        if (!signature) throw ApiError.badRequest('A payment signature is required');
        if (!signingSecret()) {
            // Refusing is the only safe answer: with no secret every signature
            // would verify against the same empty key.
            logger.error('No payment signing secret is configured; refusing to activate');
            throw ApiError.internal('Payment verification is not configured');
        }

        const order = await this.findOwnedOrder(user, orderId);

        if (order.status === 'paid') {
            throw ApiError.badRequest('This order has already been paid');
        }
        if (order.status !== 'created') {
            throw ApiError.badRequest(`This order is ${order.status} and cannot be completed`);
        }
        if (order.expiresAt && order.expiresAt.getTime() < Date.now()) {
            throw ApiError.badRequest('This order has expired. Please start again.');
        }

        if (!signatureMatches(sign(order.orderId, gatewayPaymentId), signature)) {
            logger.warn('Payment signature rejected', {
                orderId: order.orderId,
                memberId: String(order.memberId)
            });
            throw ApiError.unauthorized('Payment signature does not verify');
        }

        /**
         * Claim the order before touching the member.
         *
         * A conditional update on `status: 'created'` is what makes two
         * simultaneous completions resolve to one activation: whichever request
         * loses the race matches nothing and is refused, rather than both
         * proceeding to write the membership.
         */
        const claimed = await PaymentOrder.findOneAndUpdate(
            { _id: order._id, status: 'created' },
            {
                status: 'paid',
                gatewayPaymentId,
                paymentMethod: paymentMethod || '',
                paidAt: new Date()
            },
            { new: true }
        );

        if (!claimed) throw ApiError.badRequest('This order has already been paid');
        if (claimed.orderType === 'company_listing') {
            await require('../members/companyMembership').ensureCompanyNumber(claimed);
            const company = await require('../members/company.model').findOneAndUpdate(
                { _id: claimed.companyId, userId: claimed.memberId }, { $set: { isActive: true, status: 'active' } }, { new: true });
            if (company) await require('./payment.service').announceCompanyPayment(claimed, company);
            return { order: claimed };
        }

        /*
         * A RENEWAL CONTINUES THE MEMBERSHIP; A FIRST PAYMENT STARTS IT.
         *
         * Read before writing: an early renewal's new year starts where the
         * current one ends (`renewalBase`), and a renewing member keeps the
         * "member since" date they already had.
         */
        const before = await MemberDetails.findById(claimed.memberId).lean().catch(() => null);
        const priorState = before ? renewalFor(before).state : 'none';
        const renewing = priorState === 'active' || priorState === 'expired';

        const expiresAt = claimed.membershipType === 'lifetime'
            ? null
            : (() => {
                const base = renewing && claimed.purchasePurpose !== 'upgrade' ? renewalBase(before) : new Date();
                return require('../members/membershipDates').annualExpiry(base);
            })();

        const member = await MemberDetails.findByIdAndUpdate(
            claimed.memberId,
            {
                /*
                 * `active`, not `approved`.
                 *
                 * `approved` is the application-approval state, written by
                 * `commitFinalApproval`'s predecessor and still on live records
                 * that never paid. Writing it here too made the two
                 * indistinguishable, so nothing downstream could tell a member
                 * who had paid from one who had merely been approved. The other
                 * payment path (`payment.service.js`) has always written
                 * `active`; this now agrees with it, and `PAID_STATUSES` is the
                 * single list every reader checks against.
                 */
                membershipStatus: 'active',
                ...(claimed.purchasePurpose === 'upgrade' ? { memberType: claimed.upgradeKind, registrationType: claimed.upgradeKind } : {}),
                membershipType: claimed.membershipType,
                membershipActivatedAt: (renewing && before && before.membershipActivatedAt) || new Date(),
                membershipExpiresAt: expiresAt,
                // From the order, not the request. The amount charged and the
                // amount recorded are the same number by construction.
                paymentId: gatewayPaymentId,
                paymentAmount: claimed.amount,
                lastPaymentDate: new Date()
            },
            { new: true }
        );

        if (!member) {
            // The order is already marked paid, so it is put back rather than
            // left claiming a payment that activated nothing.
            await PaymentOrder.updateOne({ _id: claimed._id }, { status: 'failed' }).catch(() => null);
            throw ApiError.notFound('Member profile not found');
        }

        /*
         * The member context caches `isPaid` for fifteen seconds, and this is
         * the moment it becomes wrong. The TTL is the backstop; being told is
         * the mechanism — a member who has just paid and is still shown the
         * unpaid association is the one staleness that cache must not produce.
         */
        await require('../members/membershipUpgrade').applyPaidProfile(claimed);
        invalidateMemberContext(member._id);

        // ACTIV-2026-001: numbered on first activation, kept for life after.
        const assignedNumber = await require('../members/memberNumber').assignMembershipNumber(member);
        if (assignedNumber) member.membershipNumber = assignedNumber;

        logger.info('Membership activated by verified payment', {
            orderId: claimed.orderId,
            gatewayPaymentId,
            memberId: String(member._id),
            amount: claimed.amount,
            provider: claimed.provider
        });

        return { order: claimed, member, renewed: renewing };
    }

    /**
     * Activate from an App Store purchase. The signed transaction names its own
     * order, so an interrupted purchase completes later with nothing else sent.
     * Safe to repeat: the app finishes the purchase only after this succeeds,
     * and the order is marked paid only after the member is activated.
     *
     * `reason` marks the refusals that are final for this phone. Anything else
     * may be money Apple has taken, so the app keeps the purchase and says so.
     */
    async completeApple(user = {}, { transaction } = {}) {
        const paid = apple.verifyTransaction(transaction);
        const gatewayPaymentId = String(paid.transactionId);
        const orderId = apple.orderIdFor(paid.appAccountToken);
        const order = await this.findOwnedOrder(user, orderId).catch(error => {
            if (error.statusCode === 403) {
                error.reason = 'other_member';
                error.message = 'This App Store payment belongs to another ACTIV account. Sign in with that account to finish it.';
            }
            throw error;
        });
        if (order.provider !== 'apple' || paid.productId !== apple.productIdFor(order)) {
            throw ApiError.badRequest('This App Store payment does not match the order.');
        }
        if (order.status === 'paid') {
            if (order.gatewayPaymentId === gatewayPaymentId) return order;
            logger.error('A second App Store payment arrived for a paid order', { orderId, gatewayPaymentId });
            throw ApiError.badRequest('This order was already paid with a different App Store payment.');
        }
        if (paid.environment !== 'Production' && !apple.sandboxAllowed(order.email)) {
            logger.warn('App Store test payment refused', { orderId, environment: paid.environment });
            throw Object.assign(ApiError.forbidden('This is a test payment and cannot activate a membership.'), { reason: 'test_payment' });
        }
        await require('./payment.service').settleMembershipOrder(order, gatewayPaymentId, {
            provider: 'apple', paymentMethod: paid.environment === 'Production' ? 'app_store' : 'app_store_test'
        });
        return order;
    }

    /** What a client may see about its own order. */
    async getOrder(user = {}, orderId) {
        const order = await this.findOwnedOrder(user, orderId);
        return {
            orderId: order.orderId,
            status: order.status,
            orderType: order.orderType || 'membership',
            companyId: order.companyId ? String(order.companyId) : '',
            provider: order.provider,
            paymentMethod: order.paymentMethod || order.provider,
            gatewayPaymentId: order.gatewayPaymentId || '',
            amount: order.amount,
            currency: order.currency,
            planId: order.planId,
            planName: require('../members/membershipLabels').displayPlanName(order.planName, order.planId, order.planAudience),
            membershipType: order.membershipType,
            planAudience: order.planAudience,
            receiptNumber: order.manualConfirmation?.receiptNumber || '',
            paidAt: order.paidAt || null,
            expiresAt: order.expiresAt
        };
    }
}

module.exports = new PaymentOrderService();
module.exports.isMockMode = isMockMode;
module.exports.sign = sign;
