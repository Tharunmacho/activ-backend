const axios = require('axios');
const crypto = require('crypto');
const config = require('../../config');
const MemberDetails = require('../members/memberdetails.model');
const membershipPlanService = require('../members/membershipplan.service');
const notificationService = require('../notifications/notification.service');
const membershipContext = require('../notifications/membershipContext');
/* The member context caches `isPaid`; every activation below tells it. */
const { invalidateMemberContext } = require('../common/memberContext');
const ApiError = require('../../core/utils/ApiError');
const logger = require('../../config/logger');

// Reconciliation must not send a backlog of failure notices on deployment.
// A configured rollout boundary survives restarts; the default only includes
// orders created since this process started. Direct callbacks/returns still
// verify and report their own attempts, including an older checkout.
const configuredFailureBoundary = Date.parse(process.env.PAYMENT_FAILURE_NOTICES_FROM || '');
const failureNoticeBoundary = Number.isFinite(configuredFailureBoundary) ? configuredFailureBoundary : Date.now();

/**
 * Tell a member their membership went live, on every channel they can be
 * reached on.
 *
 * THIS PATH ACTIVATED MEMBERSHIPS SILENTLY. `processPaymentWebhook` and
 * `renewMembership` both write `membershipStatus: 'active'` and both ended at a
 * `// TODO: Send notification to member`. A member who paid through Instamojo —
 * which is the route the mobile app uses — or whose renewal an admin recorded by
 * hand got the paid dashboard and no message at all, while a member paying the
 * same fee through the website got a bell entry, an email and a WhatsApp
 * message. Same event, same collection, two different experiences, decided by
 * which client they happened to use.
 *
 * `dispatchInBackground` cannot throw. Await its durable queue write; provider
 * calls run in the worker, so an unavailable mail host cannot turn a completed
 * payment into a webhook failure Instamojo then retries.
 */
const announceActivation = async (member, { amount, orderId, planName, paymentMode } = {}) => {
    if (!member) return;
    // Member ID and application reference exactly as the dashboard prints them.
    const ids = await require('../members/memberIds').idsFor(member).catch(() => ({ memberId: '', applicationRef: '' }));

    const rupees = Number(amount ?? member.paymentAmount ?? 0);

    await notificationService.dispatchInBackground('MEMBERSHIP_ACTIVATED', {
        id: member._id,
        name: member.fullName,
        email: member.email,
        phone: member.phoneNumber,
        whatsapp: member.whatsappNumber,
        state: member.state,
        district: member.district,
        block: member.block
    }, {
        // Derived exactly as `member.controller` derives it for the dashboard —
        // the field itself is not on the schema. See the note in payment.routes.
        membershipNumber: ids.memberId,
        applicationRef: ids.applicationRef,
        membershipType: member.membershipType,
        amountLabel: Number.isFinite(rupees) && rupees > 0
            ? `₹${rupees.toLocaleString('en-IN')}`
            : '',
        orderId: orderId || member.paymentId || '',
        planName: planName || '',
        paymentMode: paymentMode || '',
        receiptUrl: `${config.frontendUrl}/member/payment-success?view=receipt${orderId ? `&orderId=${encodeURIComponent(orderId)}` : ''}`,
        activatedLabel: membershipContext.dateLabel(new Date()),
        validUntilLabel: membershipContext.dateLabel(require('../members/membershipDates').lastValidDay(require('../members/membershipState').periodEnd(member))),
        stage: 'active',
        data: { membershipType: member.membershipType, orderId: orderId || '' }
    });
};

/**
 * ============================================================================
 * INSTAMOJO API v1.1 — AND IT MUST BE v1.1
 * ============================================================================
 *
 * This called `https://api.instamojo.com/v2/payment-requests/` with the
 * `X-Api-Key` / `X-Auth-Token` headers. Those are two different APIs mixed
 * together, and the result never worked:
 *
 *   POST /v2/payment-requests/   -> 404 "no Route matched with those values"
 *   POST /v2/payment_requests/   -> 401, and wants an OAuth2 Bearer token
 *   POST /api/1.1/payment-requests/ with the key+token -> 200
 *
 * v2 uses an underscore in the path AND OAuth2 (client id/secret exchanged for
 * a bearer token), which this code never obtained. v1.1 uses the key/token
 * header pair, which is exactly what the account is configured with — verified
 * against the live account, which answered 200 and listed its requests. So the
 * credentials were never the problem; the URL and the auth scheme were.
 *
 * TWO MORE THINGS v1.1 NEEDS that v2 does not, and both fail silently-ish:
 *
 *   - The request body is FORM-ENCODED, not JSON. v1.1 answers a JSON body
 *     with a 400 whose message names the fields as missing, which reads like
 *     a bug in the caller's data rather than in its Content-Type.
 *   - `allow_repeated_payments` must be a STRING ("False"), because a form
 *     body has no booleans. Sent as a real `false` it serialises to the string
 *     "false", which Instamojo's parser treats as truthy — leaving the link
 *     reusable after it has been paid, which is somebody paying twice.
 */
class PaymentService {
    announceMembershipActivation(member, payload) {
        return announceActivation(member, payload);
    }
    async announceCompanyPayment(order, company) {
        if (!order || order.status !== 'paid' || !company) return;
        try {
            const member = await MemberDetails.findById(order.memberId);
            if (!member || member.deletedAt) return;
            await notificationService.dispatchInBackground('COMPANY_PAYMENT_CONFIRMED', membershipContext.recipientFromMember(member), {
                companyName: company.businessName || 'Your company',
                planName: require('../members/membershipLabels').displayPlanName(order.planName, order.planId, order.planAudience),
                reference: order.orderId, orderId: order.orderId,
                amountLabel: `₹${Number(order.amount || 0).toLocaleString('en-IN')}`,
                paymentId: order.gatewayPaymentId || '', paymentMode: order.paymentMethod || order.provider || '',
                paidAtLabel: membershipContext.dateLabel(order.paidAt),
                receiptUrl: `${String(config.frontendUrl || '').replace(/\/+$/, '')}/payment-success?orderId=${encodeURIComponent(order.orderId)}&view=receipt`,
                data: { orderId: order.orderId, companyId: String(order.companyId || company._id), orderType: 'company_listing' }
            });
        } catch (error) {
            logger.warn('Company payment notice could not be prepared', { orderId: order.orderId, error: error && error.message });
        }
    }
    constructor() {
        this.apiKey = config.instamojo.apiKey;
        this.authToken = config.instamojo.authToken;
        this.privateSalt = config.instamojo.privateSalt;
        this.baseUrl = config.instamojo.baseUrl || 'https://www.instamojo.com/api/1.1';
    }

    /** Is there an account to talk to at all? */
    isConfigured() {
        return !!(this.apiKey && this.authToken);
    }

    /** The two headers every v1.1 call carries. */
    authHeaders() {
        return { 'X-Api-Key': this.apiKey, 'X-Auth-Token': this.authToken };
    }

    /**
     * Create payment request on Instamojo
     * @param {Object} paymentData - Payment details
     * @returns {Promise<Object>} Payment request details
     */
    async createPaymentRequest(paymentData) {
        try {
            const { amount, purpose, buyerName, email, phone, redirectUrl, webhookUrl } = paymentData;

            if (!this.isConfigured()) {
                throw ApiError.badRequest('The payment gateway is not configured.');
            }

            /*
             * `purpose` is capped, and the cap is NOT the 30 characters the
             * older docs give: a 45-character purpose was accepted by this
             * account, and the account already holds a 32-character one. 45 is
             * what was actually tested, so 45 is what is trusted — a tighter
             * guess would silently truncate "ACTIV Membership - startup-company"
             * to something an editor never wrote, on every receipt.
             */
            const shortPurpose = String(purpose || 'ACTIV').trim().slice(0, 45);

            /*
             * =============================================================
             * INSTAMOJO VALIDATES THE NUMBER AGAINST REAL INDIAN RANGES
             * =============================================================
             *
             * Not a regex. `+919876543210` and `9999999999` are both rejected
             * with "Enter a valid phone number" even though both are ten
             * digits starting 6-9 — they are not numbers a carrier has been
             * assigned. `+918056127890` is accepted.
             *
             * Two consequences. A real member's number is fine, so this is
             * not a problem in practice; and a TEST number is not, so anybody
             * debugging this with 9999999999 will conclude the integration is
             * broken when it is the number that is wrong.
             *
             * The number is normalised to `+91XXXXXXXXXX`, which is the shape
             * every request on the account is stored in. A blank phone is sent
             * as no field at all rather than as an empty one: Instamojo accepts
             * a request with no `phone` key and rejects one with an empty
             * value, and the difference is a member who cannot pay.
             */
            const digits = String(phone || '').replace(/\D/g, '');
            const national = digits.length > 10 ? digits.slice(-10) : digits;
            const normalisedPhone = national.length === 10 ? `+91${national}` : '';

            /*
             * Form-encoded, and every value a string — see the note above the
             * class. `URLSearchParams` is what makes axios send
             * `application/x-www-form-urlencoded` without the header being set
             * by hand, so the two cannot drift apart.
             */
            const body = new URLSearchParams({
                amount: Number(amount).toFixed(2),
                purpose: shortPurpose,
                buyer_name: String(buyerName || '').slice(0, 100),
                email: String(email || ''),
                /* Omitted entirely when there is none — see above. */
                ...(normalisedPhone ? { phone: normalisedPhone } : {}),
                redirect_url: redirectUrl || `${config.frontendUrl}/payment-success`,
                webhook: webhookUrl || require('../../config/publicUrl').instamojoWebhookUrl(),
                send_email: 'True',
                send_sms: 'True',
                /* "False" as a STRING — see the note above the class. */
                allow_repeated_payments: 'False'
            });

            logger.info('Creating Instamojo payment request', {
                email,
                amount,
                purpose: shortPurpose
            });

            const response = await axios.post(
                `${this.baseUrl}/payment-requests/`,
                body.toString(),
                {
                    headers: {
                        ...this.authHeaders(),
                        'Content-Type': 'application/x-www-form-urlencoded'
                    },
                    timeout: 20000
                }
            );

            if (response.data.success) {
                logger.info('Payment request created successfully', {
                    paymentRequestId: response.data.payment_request.id,
                    email
                });

                return {
                    success: true,
                    payment_url: response.data.payment_request.longurl,
                    payment_request_id: response.data.payment_request.id,
                    status: response.data.payment_request.status
                };
            } else {
                throw new Error('Failed to create payment request');
            }
        } catch (error) {
            logger.error('Instamojo payment request failed', {
                error: error.message,
                status: error.response ? error.response.status : null,
                response: error.response ? error.response.data : null
            });

            /*
             * SAY WHICH FIELD, because Instamojo already told us.
             *
             * This threw a flat "Failed to create payment request" and dropped
             * the body, so the two most likely real failures —
             *
             *     {"phone":["Enter a valid phone number"]}
             *     {"amount":["Amount cannot be less than INR 9.00."]}
             *
             * — reached the member as the same unactionable sentence, and
             * reached the log only because the log kept the body. A member
             * whose profile number is wrong can fix it the moment they are
             * told; they cannot guess it.
             *
             * `message` on a v1.1 error is an OBJECT of field -> [messages],
             * not a string. Flattened here, capped, and nothing else from the
             * gateway response is passed through.
             */
            const detail = error.response && error.response.data && error.response.data.message;
            const fields = detail && typeof detail === 'object'
                ? Object.keys(detail)
                    .map((key) => `${key}: ${[].concat(detail[key]).join(' ')}`)
                    .join('; ')
                    .slice(0, 300)
                : (typeof detail === 'string' ? detail.slice(0, 300) : '');

            throw ApiError.badRequest(
                fields
                    ? `The payment could not be started — ${fields}`
                    : 'The payment could not be started. Please try again.'
            );
        }
    }

    /**
     * Verify webhook signature from Instamojo
     * @param {Object} webhookData - Webhook payload
     * @returns {Boolean} Verification status
     */
    /*
     * =====================================================================
     * EVERY POSTED FIELD, SORTED BY KEY — not a chosen five
     * =====================================================================
     *
     * This built the string from five named fields:
     *
     *     [payment_id, payment_request_id, payment_status, buyer, amount]
     *
     * Instamojo does not compute it that way. The MAC is HMAC-SHA1, keyed on
     * the private salt, over EVERY field in the POST except `mac` itself,
     * sorted by field NAME, values joined with "|". A webhook carries around
     * twenty fields, so the five-field string could never match — meaning
     * every genuine webhook this server ever received was rejected as
     * "Invalid webhook signature", and no membership was ever activated by
     * one. The gateway's URL being wrong meant no webhook ever arrived to
     * expose it.
     *
     * Two details that look like nothing and are not:
     *
     *   - The sort is over the KEYS and the join is over their VALUES. Sorting
     *     the values instead produces a plausible-looking string that never
     *     verifies.
     *   - `timingSafeEqual`, not `===`. A MAC compared with `===` leaks how
     *     much of a guess was right through how long the comparison took, and
     *     this MAC is the only thing standing between a forged POST and an
     *     activated membership. Lengths are checked first because
     *     `timingSafeEqual` throws on a mismatch.
     */
    verifyWebhookSignature(webhookData) {
        try {
            const received = String((webhookData || {}).mac || '');
            if (!received || !this.privateSalt) return false;

            const message = Object.keys(webhookData)
                .filter((key) => key !== 'mac')
                .sort()
                .map((key) => String(webhookData[key] ?? ''))
                .join('|');

            const calculated = crypto
                .createHmac('sha1', this.privateSalt)
                .update(message)
                .digest('hex');

            const a = Buffer.from(calculated, 'utf8');
            const b = Buffer.from(received, 'utf8');
            const isValid = a.length === b.length && crypto.timingSafeEqual(a, b);

            logger.info('Webhook signature verification', {
                paymentId: webhookData.payment_id,
                isValid
            });

            return isValid;
        } catch (error) {
            logger.error('Webhook signature verification failed', {
                error: error.message
            });
            return false;
        }
    }

    /**
     * Process payment webhook and activate membership
     * @param {Object} webhookData - Webhook payload from Instamojo
     * @returns {Promise<Object>} Processed result
     */
    async processPaymentWebhook(webhookData) {
        try {
            // Verify webhook signature
            if (!this.verifyWebhookSignature(webhookData)) {
                throw ApiError.unauthorized('Invalid webhook signature');
            }

            const { payment_id, buyer, amount } = webhookData;
            // The webhook uses `status`; `payment_status` belongs to the redirect.
            const payment_status = webhookData.status || webhookData.payment_status;
            if (!payment_id || !webhookData.payment_request_id) {
                throw ApiError.badRequest('Missing gateway payment identifiers');
            }

            // Pending/unknown status is not a failed payment. Instamojo signs
            // the explicit Failed status for an unsuccessful payment attempt.
            if (!['Credit', 'Failed'].includes(payment_status)) {
                logger.warn('Payment not successful', {
                    paymentId: payment_id,
                    status: payment_status
                });
                return {
                    success: false,
                    message: 'Payment not successful'
                };
            }

            // Look up the order we created before sending the user to Instamojo
            const PaymentOrder = require('./paymentorder.model');
            const order = await PaymentOrder.findOne({ provider: 'instamojo', $or: [
                { gatewayRequestId: webhookData.payment_request_id },
                { gatewayPaymentId: webhookData.payment_request_id },
                { gatewayPaymentId: payment_id, status: 'paid' }
            ] });

            if (!order) {
                logger.error('No matching order found for Instamojo payment', { payment_request_id: webhookData.payment_request_id });
                throw ApiError.notFound('Matching order not found');
            }

            if (order.status === 'paid') {
                return { success: true, message: 'Already processed' };
            }

            if (payment_status === 'Failed') {
                // A delayed Failed webhook may follow a successful retry.
                const verdict = await this.verifyPaymentWithGateway(
                    String(order.gatewayRequestId || order.gatewayPaymentId), '', order.amount);
                if (verdict.paid && ['membership', 'company_listing', 'event_booking'].includes(order.orderType)) {
                    if (order.orderType === 'event_booking') await this.settleEventBookingOrder(order, verdict.paymentId);
                    else await this.settleMembershipOrder(order, verdict.paymentId);
                    return { success: true, message: 'Successful payment retry confirmed' };
                }
                await this.announceFailedPaymentAttempt(order, payment_id);
                return { success: false, message: 'Payment attempt failed' };
            }

            logger.info('Processing successful payment', {
                paymentId: payment_id,
                email: buyer,
                amount: amount
            });

            const paidAmount = parseFloat(amount);

            // A DONATION: settled by the one idempotent function the return
            // page also uses (donations/donation.service.settleOrder).
            if (order.orderType === 'donation') {
                if (paidAmount + 0.001 < Number(order.amount)) {
                    logger.error('Donation webhook amount is below the order amount', {
                        orderId: order.orderId, paid: paidAmount, expected: order.amount
                    });
                    return { success: false, message: 'Amount mismatch' };
                }
                const donation = await require('../donations/donation.service').settleOrder(order, payment_id, 'online');
                return { success: true, message: 'Donation received', receiptNumber: donation && donation.receiptNumber };
            }

            if (order.orderType === 'event_booking') {
                // The same floor the return page and the reconcile apply: the
                // gateway must say at least the order's amount was credited.
                if (!(paidAmount + 0.001 >= Number(order.amount || 0))) {
                    logger.error('Event booking webhook amount is below the order amount', {
                        orderId: order.orderId, paid: paidAmount, expected: order.amount
                    });
                    return { success: false, message: 'Amount mismatch' };
                }
                const booking = await this.settleEventBookingOrder(order, payment_id);
                return {
                    success: true,
                    message: 'Event booking paid successfully',
                    booking
                };
            }
            if (!(paidAmount > 0 && paidAmount + 0.001 >= Number(order.amount))
                || (webhookData.currency && webhookData.currency !== order.currency)) {
                throw ApiError.badRequest('Payment amount or currency does not match the order');
            }
            return this.settleMembershipOrder(order, payment_id);
        } catch (error) {
            logger.error('Payment webhook processing failed', {
                error: error.message,
                paymentId: webhookData.payment_id
            });
            throw error;
        }
    }

    /** Called only after a verified provider failure, never from a client status. */
    async announceFailedPaymentAttempt(order, paymentId) {
        if (!order || order.provider !== 'instamojo' || order.status !== 'created' || !paymentId
            || !['membership', 'company_listing', 'event_booking'].includes(order.orderType)) return false;

        let recipient, booking;
        if (order.orderType === 'event_booking') {
            booking = await require('../events/eventbooking.model').findOne({ bookingRef: order.bookingRef }).lean();
            // A different order may have paid this booking while this attempt failed.
            if (!booking || booking.payment?.status === 'paid' || booking.status === 'cancelled') return false;
            recipient = { id: booking.userId || undefined, name: booking.bookedBy?.name,
                email: booking.bookedBy?.email, phone: booking.bookedBy?.phone };
        } else {
            const member = await MemberDetails.findById(order.memberId).lean();
            if (!member) return false; // An account deleted by its owner/admin stays deleted.
            recipient = { id: member._id, name: member.fullName, email: member.email,
                phone: member.phoneNumber, whatsapp: member.whatsappNumber,
                state: member.state, district: member.district, block: member.block };
        }
        const PaymentOrder = require('./paymentorder.model');
        const claimed = await PaymentOrder.findOneAndUpdate({ _id: order._id, provider: 'instamojo',
            status: 'created', failedPaymentNoticeIds: { $ne: String(paymentId) },
            $or: [{ settlementStartedAt: { $exists: false } }, { settlementStartedAt: null }]
        }, { $addToSet: { failedPaymentNoticeIds: String(paymentId) } }, { new: true });
        if (!claimed) return false;

        // Preserve created: Failed describes this attempt, not all future
        // attempts on the gateway request. A later Credit must still settle.
        const isEvent = order.orderType === 'event_booking';
        const retryUrl = `${String(config.frontendUrl || '').replace(/\/+$/, '')}/payment-success?orderId=${encodeURIComponent(order.orderId)}`;
        await notificationService.dispatchInBackground(isEvent ? 'EVENT_PAYMENT_FAILED' : 'PAYMENT_FAILED', recipient, {
            orderType: order.orderType, reference: order.orderId, orderId: order.orderId,
            paymentId: String(paymentId), amountLabel: `₹${Number(order.amount || 0).toLocaleString('en-IN')}`,
            planName: require('../members/membershipLabels').displayPlanName(order.planName, order.planId, order.planAudience),
            eventTitle: booking?.eventTitle || '', bookingRef: order.bookingRef || '', retryUrl,
            data: { orderId: order.orderId, paymentId: String(paymentId), orderType: order.orderType,
                eventId: booking?.eventId ? String(booking.eventId) : order.eventId || '', bookingRef: order.bookingRef || '' }
        });
        return true;
    }

    /**
     * Confirm an event booking whose payment has been VERIFIED — by the
     * webhook's MAC, or by asking Instamojo directly (`verifyPaymentWithGateway`).
     *
     * Idempotent, because both paths can arrive for the same payment and in
     * either order: the webhook and the buyer's browser leave Instamojo at the
     * same moment. Whichever loses finds the booking already paid and answers
     * with it rather than failing. `completePayment` claims the booking with a
     * conditional update, so the seats are confirmed and the confirmation
     * email / WhatsApp goes out exactly once.
     */
    async settleEventBookingOrder(order, paymentId) {
        const eventBookingService = require('../events/eventbooking.service');

        let booking;
        try {
            booking = await eventBookingService.completePayment(order.bookingRef, {
                gatewayPaymentId: paymentId,
                signature: 'instamojo_webhook_verified', // verified by the caller, see above
                mode: 'online'
            });
        } catch (error) {
            // Already paid by the other path: that is success, not failure.
            booking = await eventBookingService.getBooking(order.bookingRef).catch(() => null);
            if (!booking || !booking.payment || booking.payment.status !== 'paid') throw error;
        }

        if (order.status !== 'paid') {
            order.status = 'paid';
            order.gatewayRequestId = order.gatewayRequestId || order.gatewayPaymentId;
            order.gatewayPaymentId = paymentId || order.gatewayPaymentId;
            order.paidAt = new Date();
            order.paymentMethod = 'instamojo';
            await order.save();
        }

        return booking;
    }

    /** Activate an order whose payment was checked by a trusted caller. */
    async settleMembershipOrder(order, paymentId, { provider = 'instamojo', paymentMethod = provider } = {}) {
        if (!paymentId || !['membership', 'company_listing'].includes(order.orderType) || order.provider !== provider) {
            throw ApiError.badRequest('Invalid verified membership payment');
        }
        const PaymentOrder = require('./paymentorder.model');
        const token = crypto.randomBytes(16).toString('hex');
        const claimed = await PaymentOrder.findOneAndUpdate({
            _id: order._id, status: 'created',
            $or: [{ settlementStartedAt: { $exists: false } }, { settlementStartedAt: null },
                { settlementStartedAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) } }]
        }, { $set: { settlementToken: token, settlementStartedAt: new Date() } }, { new: true });
        if (!claimed) {
            const fresh = await PaymentOrder.findById(order._id);
            if (fresh && fresh.status === 'paid') {
                if (fresh.orderType === 'company_listing') await require('../members/companyMembership').ensureCompanyNumber(fresh);
                return { success: true, message: 'Already processed' };
            }
            throw ApiError.badRequest('This payment is already being confirmed. Please retry shortly.');
        }
        try {
            if (claimed.orderType === 'company_listing') {
                const company = await require('../members/company.model').findOneAndUpdate(
                    { _id: claimed.companyId, userId: claimed.memberId }, { $set: { isActive: true, status: 'active' } }, { new: true });
                if (!company) throw ApiError.notFound('The paid company could not be found. Please contact ACTIV with your payment reference.');
                const settled = await PaymentOrder.findOneAndUpdate({ _id: claimed._id, status: 'created', settlementToken: token }, {
                    $set: { status: 'paid', gatewayRequestId: claimed.gatewayRequestId || claimed.gatewayPaymentId,
                        gatewayPaymentId: paymentId, paymentMethod, paidAt: new Date() },
                    $unset: { settlementToken: '', settlementStartedAt: '' }
                }, { new: true });
                if (!settled) throw ApiError.badRequest('Payment confirmation is being retried');
                await require('../members/companyMembership').ensureCompanyNumber(settled);
                await this.announceCompanyPayment(settled, company);
                return { success: true, message: 'Company publishing payment confirmed' };
            }
            let member = await MemberDetails.findById(claimed.memberId);
            if (!member) throw ApiError.notFound('Member profile not found');
            // A retry after a partial write must not add a second year.
            if (member.paymentId !== paymentId) {
                const { renewalFor, renewalBase } = require('../members/membershipState');
                const renewing = ['active', 'expired'].includes(renewalFor(member).state);
                const expiresAt = claimed.membershipType === 'lifetime' ? null
                    : require('../members/membershipDates').annualExpiry(renewing && claimed.purchasePurpose !== 'upgrade' ? renewalBase(member) : new Date());
                member = await MemberDetails.findByIdAndUpdate(claimed.memberId, { $set: {
                    membershipStatus: 'active', membershipType: claimed.membershipType,
                    ...(claimed.purchasePurpose === 'upgrade' ? { memberType: claimed.upgradeKind, registrationType: claimed.upgradeKind } : {}),
                    membershipActivatedAt: renewing && member.membershipActivatedAt || new Date(),
                    membershipExpiresAt: expiresAt, paymentId,
                    // Gateway fees do not change the plan purchased or its price.
                    paymentAmount: claimed.amount, lastPaymentDate: new Date()
                } }, { new: true });
                if (!member) throw ApiError.notFound('Member profile not found');
            }
            invalidateMemberContext(member._id);
            const assigned = await require('../members/memberNumber').assignMembershipNumber(member);
            if (assigned) member.membershipNumber = assigned;
            await require('../members/membershipUpgrade').applyPaidProfile(claimed);
            const settled = await PaymentOrder.findOneAndUpdate({
                _id: claimed._id, status: 'created', settlementToken: token
            }, { $set: {
                status: 'paid', gatewayRequestId: claimed.gatewayRequestId || claimed.gatewayPaymentId,
                gatewayPaymentId: paymentId, paymentMethod, paidAt: new Date()
            }, $unset: { settlementToken: '', settlementStartedAt: '' } }, { new: true });
            if (!settled) throw ApiError.badRequest('Payment confirmation is being retried');
            await announceActivation(member, { amount: claimed.amount, orderId: claimed.orderId, planName: claimed.planName });
            return { success: true, message: 'Membership activated successfully', member };
        } catch (error) {
            await PaymentOrder.updateOne({ _id: claimed._id, status: 'created', settlementToken: token },
                { $unset: { settlementToken: '', settlementStartedAt: '' } }).catch(() => null);
            throw error;
        }
    }

    /**
     * Ask INSTAMOJO whether a payment request has been paid.
     *
     * The payment request id comes from OUR stored order, never from the
     * browser — so what is being verified is the order this server created,
     * and a query string cannot point it at somebody else's payment. Returns
     * `{ paid, paymentId }`; any error answers `paid: false` and the caller
     * keeps waiting for the webhook.
     */
    async verifyPaymentWithGateway(paymentRequestId, paymentId = '', expectedAmount = 0) {
        if (!paymentRequestId || !this.isConfigured()) return { paid: false };

        const amountOk = (value) => Number.isFinite(Number(value)) && Number(value) > 0
            && Number(value) + 0.001 >= Number(expectedAmount);

        const failed = new Set();
        let unsettledAttempt = false;
        const rememberFailure = (payment, fallbackId = '') => {
            if (!payment || typeof payment !== 'object') return;
            const status = String(payment.status || '').toLowerCase();
            const id = String(payment.payment_id || fallbackId || '');
            if (status === 'failed' && id) failed.add(id);
            else unsettledAttempt = true;
        };
        try {
            if (paymentId) {
                // A stale browser payment ID must not prevent checking our request.
                try {
                    const res = await axios.get(
                        `${this.baseUrl}/payment-requests/${encodeURIComponent(paymentRequestId)}/${encodeURIComponent(paymentId)}/`,
                        { headers: this.authHeaders(), timeout: 20000 }
                    );
                    const payment = res.data && res.data.payment_request && res.data.payment_request.payment;
                    if (payment && String(payment.status).toLowerCase() === 'credit' && amountOk(payment.amount)) {
                        return { paid: true, paymentId: payment.payment_id || paymentId };
                    }
                    rememberFailure(payment, paymentId);
                } catch { /* Still verify the stored request below. */ }
            }

            const res = await axios.get(
                `${this.baseUrl}/payment-requests/${encodeURIComponent(paymentRequestId)}/`,
                { headers: this.authHeaders(), timeout: 20000 }
            );
            const request = (res.data && res.data.payment_request) || {};
            const payments = Array.isArray(request.payments) ? request.payments : [];
            const credited = payments.find((p) => p && typeof p === 'object'
                && p.payment_id && String(p.status).toLowerCase() === 'credit' && amountOk(p.amount));
            if (credited) return { paid: true, paymentId: credited.payment_id };
            for (const payment of payments.filter(p => p && typeof p === 'object')) rememberFailure(payment);
            // Some API responses contain only IDs. Fetch the payment itself.
            for (const id of payments.filter(p => typeof p === 'string')) {
                const detail = await axios.get(
                    `${this.baseUrl}/payment-requests/${encodeURIComponent(paymentRequestId)}/${encodeURIComponent(id)}/`,
                    { headers: this.authHeaders(), timeout: 20000 }
                );
                const payment = detail.data && detail.data.payment_request && detail.data.payment_request.payment;
                if (payment && String(payment.status).toLowerCase() === 'credit' && amountOk(payment.amount)) {
                    return { paid: true, paymentId: payment.payment_id || id };
                }
                if (!payment) unsettledAttempt = true;
                else rememberFailure(payment, id);
            }
            // Request status Sent/Completed and an abandoned checkout alone do
            // not prove failure. Explicit failed attempts must come from the API.
            if (failed.size && !unsettledAttempt) return { paid: false, failedPaymentIds: [...failed] };
        } catch (error) {
            logger.warn('Instamojo payment verification failed', {
                paymentRequestId, error: error && error.message
            });
        }
        return { paid: false };
    }

    /**
     * Where the buyer lands after Instamojo — `GET /payment/return/:orderId`.
     *
     * PUBLIC, because a GUEST pays for seats and has no token. What it reveals
     * is the order's own state and booking reference, to whoever holds the
     * random 32-hex order id that was only ever in that buyer's return URL.
     *
     * For an unpaid membership or event order it asks Instamojo directly, and
     * confirms the booking when Instamojo says the money is credited. So the
     * booking — and its email / WhatsApp — no longer waits on the webhook
     * reaching this server, which on a local or mis-configured deployment it
     * never did: the seats sat unpaid until an admin confirmed them by hand.
     */
    async resolveReturn(orderId, { paymentId = '' } = {}) {
        const PaymentOrder = require('./paymentorder.model');
        const order = await PaymentOrder.findOne({ orderId: String(orderId || '') }).catch(() => null);
        if (!order) throw ApiError.notFound('No such payment order');

        if (['event_booking', 'membership', 'company_listing'].includes(order.orderType) && order.status === 'created'
            && order.provider === 'instamojo') {
            const requestId = String(order.gatewayRequestId || order.gatewayPaymentId || '');
            if (requestId && !requestId.startsWith('ord_')) {
                const verdict = await this.verifyPaymentWithGateway(requestId, paymentId, order.amount);
                if (verdict.paid) {
                    const settle = order.orderType === 'event_booking' ? this.settleEventBookingOrder : this.settleMembershipOrder;
                    await settle.call(this, order, verdict.paymentId).catch((error) => {
                        logger.error('Verified payment could not be settled', {
                            orderId: order.orderId, bookingRef: order.bookingRef, error: error && error.message
                        });
                    });
                } else {
                    for (const failedPaymentId of verdict.failedPaymentIds || []) {
                        await this.announceFailedPaymentAttempt(order, failedPaymentId);
                    }
                }
            }
        }

        /*
         * THE ANSWER AFTER SETTLING, and the event from the BOOKING.
         *
         * `order` was read before the gateway check above, so the call that
         * confirmed the payment used to report it as still pending. And orders
         * written while the client supplied the event id have none, which left
         * the return page unable to open the booking ("still confirming"
         * forever, and a View-my-booking button pointing at a missing page).
         * The booking always knows its event, so it is asked.
         */
        const fresh = await PaymentOrder.findOne({ orderId: order.orderId }).lean().catch(() => null) || order;
        let eventId = fresh.eventId ? String(fresh.eventId) : '';
        let eventSlug = '';
        if (fresh.orderType === 'event_booking' && fresh.bookingRef) {
            const EventBooking = require('../events/eventbooking.model');
            const booking = await EventBooking.findOne({ bookingRef: fresh.bookingRef }).select('eventId').lean().catch(() => null);
            if (!eventId && booking && booking.eventId) eventId = String(booking.eventId);
            if (eventId) {
                const Event = require('../events/event.model');
                const ev = await Event.findById(eventId).select('slug').lean().catch(() => null);
                eventSlug = (ev && ev.slug) || '';
            }
        }

        return {
            orderId: fresh.orderId,
            orderType: fresh.orderType || 'membership',
            companyId: fresh.companyId ? String(fresh.companyId) : '',
            status: fresh.status,
            amount: fresh.amount,
            planName: require('../members/membershipLabels').displayPlanName(fresh.planName, fresh.planId, fresh.planAudience),
            paymentId: fresh.status === 'paid' ? fresh.gatewayPaymentId || '' : '',
            paidAt: fresh.status === 'paid' ? fresh.paidAt || null : null,
            bookingRef: fresh.bookingRef || '',
            eventId,
            // The readable address to send the buyer to (events/eventSlug.js).
            eventSlug
        };
    }

    /**
     * =====================================================================
     * THE SAFETY NET: a payer who paid and closed the tab is still confirmed
     * =====================================================================
     *
     * A paid booking used to confirm on exactly two signals — Instamojo's
     * webhook (which never arrived: it was addressed to a dead host) or the
     * payer's browser returning to /payment-success. A payer who paid and shut
     * the tab had their money taken and heard nothing.
     *
     * This asks Instamojo about membership and event orders still `created`,
     * ONE AT A TIME, and settles it through the same idempotent path the
     * webhook and the return page use — so the confirmation goes out exactly
     * once whichever of the three gets there first.
     *
     * NEVER MARKS ANYTHING PAID ON ITS OWN SAY. `verifyPaymentWithGateway` must
     * report a Credit payment of at least the order's amount; anything else —
     * including a network error — leaves the order alone for the next pass.
     *
     * Window: orders created in the last `PAYMENT_RECONCILE_LOOKBACK_HOURS`
     * (default 48). That is wider than the 30-minute hold on purpose:
     * `completePayment` accepts a lapsed hold, because money that verifiably
     * moved wins over a timer.
     */
    async reconcilePendingOrders({ limit = 20 } = {}) {
        if (!this.isConfigured()) return { checked: 0, settled: 0 };

        const PaymentOrder = require('./paymentorder.model');
        const hours = Math.max(1, parseInt(process.env.PAYMENT_RECONCILE_LOOKBACK_HOURS, 10) || 48);
        const orders = await PaymentOrder.find({
            orderType: { $in: ['event_booking', 'membership', 'company_listing'] },
            status: 'created',
            provider: 'instamojo',
            createdAt: { $gte: new Date(Date.now() - hours * 60 * 60 * 1000) },
            // Only a real Instamojo request id can be asked about.
            gatewayPaymentId: { $exists: true, $nin: ['', null], $not: /^ord_/ }
        })
            .sort({ createdAt: 1 })
            .limit(Math.max(1, Math.min(limit, 50)))
            .catch(() => []);

        let settled = 0;
        for (const order of orders || []) {
            try {
                const verdict = await this.verifyPaymentWithGateway(String(order.gatewayRequestId || order.gatewayPaymentId), '', order.amount);
                if (!verdict.paid) {
                    const createdAt = new Date(order.createdAt).getTime();
                    if (Number.isFinite(createdAt) && createdAt >= failureNoticeBoundary) {
                        for (const failedPaymentId of verdict.failedPaymentIds || []) {
                            await this.announceFailedPaymentAttempt(order, failedPaymentId);
                        }
                    }
                    continue;
                }
                if (order.orderType !== 'event_booking') await this.settleMembershipOrder(order, verdict.paymentId);
                else await this.settleEventBookingOrder(order, verdict.paymentId);
                settled += 1;
                logger.warn('Paid order confirmed by the reconcile (no webhook, no return visit)', {
                    orderId: order.orderId, bookingRef: order.bookingRef, paymentId: verdict.paymentId
                });
            } catch (error) {
                logger.error('Reconcile could not settle a verified event payment — needs a person', {
                    orderId: order.orderId, bookingRef: order.bookingRef, error: error && error.message
                });
            }
        }
        return { checked: (orders || []).length, settled };
    }

    /** Start the reconcile timer. Idempotent; `server.js` calls it once. */
    startReconcileScheduler() {
        if (this.reconcileTimer) return;
        if (String(process.env.PAYMENT_RECONCILE_ENABLED || 'true').toLowerCase() === 'false') return;
        if (!this.isConfigured()) return;

        const every = Math.max(2, parseInt(process.env.PAYMENT_RECONCILE_INTERVAL_MINUTES, 10) || 5) * 60 * 1000;
        let running = false;
        const tick = () => {
            if (running) return; // a slow gateway never stacks passes
            running = true;
            this.reconcilePendingOrders()
                .catch((error) => logger.warn('Payment reconcile pass failed', { error: error && error.message }))
                .finally(() => { running = false; });
        };

        this.reconcileTimer = setInterval(tick, every);
        if (this.reconcileTimer.unref) this.reconcileTimer.unref();
        const first = setTimeout(tick, 60 * 1000);
        if (first.unref) first.unref();
    }

    /**
     * Check payment status from Instamojo
     * @param {String} paymentRequestId - Payment request ID
     * @returns {Promise<Object>} Payment status
     */
    async checkPaymentStatus(paymentRequestId) {
        try {
            const response = await axios.get(
                `${this.baseUrl}/payment-requests/${paymentRequestId}/`,
                { headers: this.authHeaders(), timeout: 20000 }
            );

            if (response.data.success) {
                const paymentRequest = response.data.payment_request;
                return {
                    success: true,
                    status: paymentRequest.status,
                    payments: paymentRequest.payments || []
                };
            }

            throw new Error('Failed to fetch payment status');
        } catch (error) {
            logger.error('Payment status check failed', {
                error: error.message,
                paymentRequestId
            });
            throw ApiError.badRequest('Failed to check payment status');
        }
    }

    /**
     * Process manual membership renewal
     * @param {String} memberId - Member ID
     * @param {Number} amount - Payment amount
     * @returns {Promise<Object>} Updated member
     */
    async renewMembership(memberId, amount) {
        try {
            const member = await MemberDetails.findById(memberId);
            if (!member) {
                throw ApiError.notFound('Member not found');
            }

            /* The same lookup the activation path uses — see it for why the
               amount is not interpreted with a rule of thumb. */
            const paidAmount = parseFloat(amount);
            const paidPlan = paidAmount > 0
                ? await membershipPlanService.resolveByAmount(paidAmount).catch(() => null)
                : null;

            /*
             * A renewal that matches no current plan LEAVES THE MEMBER'S KIND
             * ALONE and extends them by a year. It is a renewal: what they hold
             * is already the right answer to "what kind of membership is this",
             * and the payment is about how long it runs.
             */
            const membershipType = paidPlan?.membershipType || member.membershipType || 'annual';
            let membershipExpiresAt = null;

            if (membershipType !== 'lifetime' && paidAmount > 0) {
                // Extend from current expiry or today, whichever is later.
                const baseDate = member.membershipExpiresAt && member.membershipExpiresAt > new Date() ?
                    member.membershipExpiresAt :
                    new Date();
                membershipExpiresAt = require('../members/membershipDates').annualExpiry(baseDate);
            }

            member.membershipStatus = 'active';
            invalidateMemberContext(member._id);

            // The one activity a member most expects to see recorded.
            try {
                const { recordActivity } = require('../members/memberExtras.controller');
                await recordActivity(member._id, 'membership_activated', 'Payment', member._id,
                    'Membership activated');
            } catch { /* a feed entry is never worth failing a payment over */ }
            member.membershipType = membershipType;
            member.membershipExpiresAt = membershipExpiresAt;
            member.lastPaymentDate = new Date();
            member.paymentAmount = paidAmount;

            await member.save();

            logger.info('Membership renewed', {
                memberId,
                membershipType,
                expiresAt: membershipExpiresAt
            });

            // A renewal recorded by an admin is still the member's membership
            // going live, and it is the one they are least likely to have seen
            // happen — they were not at a checkout when it did.
            await announceActivation(member, { amount: paidAmount });

            return member;
        } catch (error) {
            logger.error('Membership renewal failed', {
                error: error.message,
                memberId
            });
            throw error;
        }
    }
}

module.exports = new PaymentService();
