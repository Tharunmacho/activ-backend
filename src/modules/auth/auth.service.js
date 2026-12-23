const jwt = require('jsonwebtoken');
const config = require('../../config');
const MemberDetails = require('../members/memberdetails.model');
const MemberAuth = require('./auth.model');
const ApiError = require('../../core/utils/ApiError');
const cacheClient = require('../../core/cache/cacheClient');
const { CACHE_KEYS, CACHE_TTL } = require('../../core/cache/cacheKeys');

const mongoose = require('mongoose');
const crypto = require('crypto');
const bcrypt = require('../common/passwordHash');
const logger = require('../../config/logger');
const adminRepository = require('../admin/admin.repository');
const regionService = require('../regions/region.service');
const { internationalFromPhone, validateMobile } = require('../common/phoneNumber');
const { findAccountByPhone } = require('./registrationContacts');
const mailer = require('../../core/utils/mailer');
const notificationService = require('../notifications/notification.service');
const accountCapabilities = require('./accountCapabilities');

/**
 * What a blocked member is told at sign-in.
 *
 * One constant because two paths reject the same person — the credential record
 * and the profile record — and they must not give different reasons for the same
 * state. It says WHO blocked them and WHAT to do, because "Account is
 * deactivated" reads like a fault in the system and sends the member to support
 * asking why the app is broken.
 *
 * It does NOT say why they were blocked. The reason is a matter between the
 * association and the member, not something to print on a login screen that
 * anyone who guesses an email can reach.
 */
const BLOCKED_MESSAGE =
    'Your account has been blocked by the organisation. '
    + 'Please contact the ACTIV administration if you believe this is a mistake.';

/**
 * How long a password-reset link stays usable.
 *
 * An hour is long enough to survive a slow mail server and a user who checks
 * email on another device, and short enough that a link sitting in an inbox is
 * not a standing key to the account.
 */
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;

/**
 * Only the hash of a reset token is ever stored.
 *
 * SHA-256 rather than bcrypt on purpose: the token is 32 bytes of CSPRNG
 * output, so it has nothing to brute-force and does not need a slow hash — and
 * a slow hash here would be paid on every click of every reset link.
 */
const hashResetToken = (token) => {
    const raw = String(token || '').trim();
    if (!raw) return '';
    return crypto.createHash('sha256').update(raw).digest('hex');
};

/**
 * Where the reset link points.
 *
 * `PASSWORD_RESET_URL` lets a deployment aim the link at the website's own
 * route; otherwise it is derived from FRONTEND_URL. The token travels in the
 * query string because the page needs to read it before any request is made.
 */
const buildResetUrl = (rawToken, kind = 'member') => {
    /* An admin's link opens the ADMIN reset screen, which only ever looks the
       token up among admin accounts — see `portalOf`. */
    const base = String(kind === 'admin'
        ? (process.env.ADMIN_PASSWORD_RESET_URL || `${config.frontendUrl}/admin/reset-password`)
        : (process.env.PASSWORD_RESET_URL || `${config.frontendUrl}/reset-password`))
        .trim()
        .replace(/\/+$/, '');
    const separator = base.includes('?') ? '&' : '?';
    return `${base}${separator}token=${encodeURIComponent(rawToken)}`;
};

/**
 * WHICH SIGN-IN SCREEN a reset belongs to.
 *
 * `'admin'` (the admin login's "Forgot password?") reaches ONLY admin accounts
 * that the Super Admin created and that are active. `'member'` reaches ONLY
 * member accounts. So typing an admin's address into the member form — or a
 * member's into the admin form — sends nothing at all, and the legacy scaffold
 * records (which were never real people) cannot be reset by anyone.
 *
 * `''` is the released mobile app, which sends no portal: member first, then a
 * provisioned admin, exactly as before but without the scaffold.
 */
const portalOf = (portal) => {
    const p = String(portal || '').toLowerCase();
    return p === 'admin' || p === 'member' ? p : '';
};

/** `ta•••@gmail.com` — enough for the owner to recognise, not enough to harvest. */
const maskEmail = (email) => {
    const [user = '', domain = ''] = String(email || '').split('@');
    if (!domain) return '';
    return `${user.slice(0, 2)}${'•'.repeat(Math.max(3, Math.min(6, user.length - 2)))}@${domain}`;
};

/**
 * Shared demo passwords, read once at boot.
 *
 * A startup warning is the point: an authentication bypass that is silently on
 * is far worse than one that announces itself in the logs every restart.
 */
const DEMO_PASSWORDS = (config.admin && config.admin.demoPasswords) || [];
if (DEMO_PASSWORDS.length > 0) {
    logger.warn(
        `SECURITY: ADMIN_DEMO_PASSWORDS is enabled with ${DEMO_PASSWORDS.length} shared password(s). ` +
        'Any admin account can be signed into with them. Unset this before production.'
    );
}

const normalizeRole = (r) => {
    if (!r) return 'member';
    const lower = r.toLowerCase();
    if (lower === 'blockadmin' || lower === 'block_admin') return 'block_admin';
    if (lower === 'districtadmin' || lower === 'district_admin') return 'district_admin';
    if (lower === 'stateadmin' || lower === 'state_admin') return 'state_admin';
    if (lower === 'superadmin' || lower === 'super_admin') return 'super_admin';
    if (lower === 'admin') return 'admin';
    /*
     * Everything else is a member.
     *
     * `createApplication` used to write the declared member type ('business' /
     * 'aspirant') into this field, so accounts that submitted an application
     * under that build still carry one of those words where an authorization
     * role belongs. Returning it verbatim minted tokens with `role: 'business'`,
     * and every `role === 'member'` check on both clients then failed — which is
     * what emptied the website's profile-completion bar to 0% after a logout.
     *
     * The write is gone; this folds the rows it already produced back to the
     * only role a record in the member collection can have, so those accounts
     * recover on their next sign-in without a migration.
     */
    return 'member';
};

class AuthService {
    async registerVerified(userData) {
        const verification = require('./registrationVerification');
        await verification.checkProof(userData);
        await MemberDetails.init();
        return this.register(userData, { verification });
    }

    async register(userData, { verification } = {}) {
        const email = String(userData.email || '').toLowerCase().trim();
        await require('../members/memberDeletion.service').releaseArchivedEmail(email);

        /*
         * Both collections, not just the profile one.
         *
         * A registration writes a profile to "web users" and a credential to
         * `auth`, and only `auth` carries the unique index on email. Checking
         * "web users" alone meant an address present in `auth` but missing from
         * "web users" sailed past this guard, and the request died on an E11000
         * from `memberAuth.save()` — *after* the profile row had already been
         * written. The production log shows exactly that pair: an E11000 at
         * 09:17:21, then the same address returning a clean 409 two minutes
         * later, because the failed attempt had left its orphan behind.
         */
        const [existingMember, existingAuth] = await Promise.all([
            MemberDetails.findOne({ email }).select('_id').lean(),
            MemberAuth.findOne({ email }).select('_id').lean()
        ]);

        if (existingMember || existingAuth) {
            const err = ApiError.conflict('Email already registered');
            err.fields = { email: 'This email is already registered. Please sign in instead.' };
            throw err;
        }

        if (await findAccountByPhone(userData.phoneNumber)) {
            const err = ApiError.conflict('Mobile number already registered');
            err.fields = { phoneNumber: 'This mobile number is already registered. Please sign in instead.' };
            throw err;
        }

        // An applicant may only register into a region that has an active admin
        // waiting to review them. The registration screen only offers such
        // regions, so this catches a stale client or a direct API call — the two
        // ways an orphaned application could otherwise still be created.
        //
        // The canonical spellings come back from the admin database and are what
        // gets stored. An applicant whose block name differs only in casing would
        // otherwise sit outside their own admin's geofence regex and never appear
        // in anyone's queue.
        /*
         * A MEMBER OUTSIDE INDIA has no region to validate. Decided from the
         * phone number (`internationalFromPhone`), never from the request: the
         * region tree is India's, their application routes to the Super Admin,
         * and any state/district/block a client sends for them is ignored.
         * What they give instead is the place they are in.
         */
        const abroad = internationalFromPhone(userData.phoneNumber);
        const place = String(userData.place || userData.city || '').trim().slice(0, 200);

        let region = { state: '', district: '', block: '' };
        if (abroad.international) {
            if (!place) throw ApiError.badRequest('Please enter the place you are in — your city and country.');
        } else {
            const coverage = await regionService.validateRegion({
                state: userData.state,
                district: userData.district,
                block: userData.block
            });

            if (!coverage.ok) {
                throw ApiError.badRequest(coverage.reason);
            }

            region = coverage.region || {
                state: userData.state,
                district: userData.district,
                block: userData.block
            };
        }

        if (verification) await verification.consume(userData);

        // Create member in "web users" collection (NO password here)
        /*
         * Both numbers are stored NORMALISED, as the bare ten national digits.
         *
         * The validator has already refused anything unusable, so this only
         * strips the `+91`, the spaces and the trunk zero that a person types.
         * Storing what was typed instead would put `+91 98765 43210` and
         * `9876543210` in the collection as two different strings for one
         * member — which is what makes a later lookup by phone number miss, and
         * what `botbeeWebhook.findMemberByPhone` currently has to compensate for
         * by querying four spellings of every number.
         *
         * `whatsappNumber` falls back to the phone number when the caller sent
         * none. Every client that has not been updated yet still registers
         * members, and an empty WhatsApp column on those rows would silently
         * exclude them from every WhatsApp notification the platform sends.
         */
        const phone = validateMobile(userData.phoneNumber);
        const whatsapp = validateMobile(userData.whatsappNumber);

        const memberDetails = new MemberDetails({
            fullName: userData.fullName,
            email,
            /*
             * `stored`, not `national`. For an Indian number the two are the
             * same bare ten digits, so nothing about existing rows changes; for
             * a foreign one `national` would drop the country code and leave a
             * number that cannot be dialled or messaged, with nothing on the
             * record to say which country it came from.
             */
            phoneNumber: phone.ok ? phone.stored : userData.phoneNumber,
            whatsappNumber: whatsapp.ok ? whatsapp.stored : (phone.ok ? phone.stored : ''),
            signupContactsVerifiedAt: verification ? new Date() : undefined,
            state: region.state,
            district: region.district,
            block: region.block,
            city: abroad.international ? place : (userData.city || ''),
            isInternational: abroad.international,
            country: abroad.country,
            place: abroad.international ? place : '',
            role: 'member',
            isActive: true,
            profileCompleted: false,
            membershipStatus: 'pending',
            membershipType: 'none'
        });

        try {
            await memberDetails.save();
        } catch (error) {
            if (error?.code === 11000 && error.keyPattern?.phoneNumber) {
                throw ApiError.conflict('Mobile number already registered');
            }
            throw error;
        }

        /*
         * The credential write is the one that can still fail — the unique index
         * on `auth.email` is the only real arbiter, and two requests for the same
         * address can both clear the check above. If it does fail, the profile
         * written a line earlier has to go, or the address is left half-registered:
         * a profile with no way to sign in, and a pre-check that will now reject
         * every honest retry with "Email already registered".
         *
         * Same compensating-delete shape as `commitFinalApproval()`, and for the
         * same reason — two collections, no transaction across them.
         */
        const memberAuth = new MemberAuth({
            email,
            password: userData.password,
            isActive: true
        });

        try {
            await memberAuth.save();
        } catch (err) {
            await MemberDetails.deleteOne({ _id: memberDetails._id }).catch((cleanupErr) => {
                logger.error('Registration rollback failed; orphaned member profile left behind', {
                    memberId: String(memberDetails._id),
                    email,
                    error: cleanupErr && cleanupErr.message
                });
            });

            // A duplicate key here is a race on the same address, not a fault.
            if (err && err.code === 11000) {
                throw ApiError.conflict('Email already registered');
            }
            throw err;
        }

        /*
         * Welcome the new account — bell, email and WhatsApp.
         *
         * After both writes succeed, await the durable queue write. The worker
         * performs provider calls after registration returns.
         * `dispatchInBackground` cannot throw, so a mail host that is
         * down cannot turn a created account into a failed registration — the
         * rollback above would not even fire, and the applicant would be told to
         * register again for an address that now exists.
         */
        await notificationService.dispatchInBackground('ACCOUNT_REGISTERED', {
            id: memberDetails._id,
            name: memberDetails.fullName,
            email: memberDetails.email,
            phone: memberDetails.phoneNumber,
            whatsapp: memberDetails.whatsappNumber,
            state: memberDetails.state,
            district: memberDetails.district,
            block: memberDetails.block
        });

        // Generate tokens
        const tokens = this.generateTokens({ _id: memberDetails._id, email: memberDetails.email, role: 'member' });

        // Cache user data
        await cacheClient.set(
            CACHE_KEYS.USER(memberDetails._id),
            memberDetails.toJSON(),
            CACHE_TTL.HOUR
        );

        return {
            user: {
                loginMethod: 'password',
                hasPassword: true, linkedProviders: [], passwordStatus: 'set',
                id: memberDetails._id,
                memberId: memberDetails._id,
                email: memberDetails.email,
                role: memberDetails.role
            },
            memberDetails: memberDetails.toJSON(),
            token: tokens.accessToken
        };
    }

    /**
     * Turn whatever the sign-in form was given into the account's email.
     *
     * Both clients label the field "Email or Member ID", so it arrives as an
     * address or as a Member ID (which is `MemberDetails._id`). Credentials
     * live in the `auth` collection keyed by email alone, so a Member ID has to
     * be resolved through the profile first.
     *
     * A phone number is deliberately NOT accepted, even though the form used to
     * be able to send one. `phoneNumber` carries no unique index and the live
     * data shows why that matters: four of the five member rows share a single
     * number. Resolving it would sign the caller into whichever of those rows
     * Mongo happened to return — a login that hands out someone else's account.
     * Email and `_id` are the only two fields on this collection that identify
     * exactly one member.
     *
     * Returns '' when nothing matches — the caller reports invalid credentials
     * rather than distinguishing "no such account", so a stranger cannot use
     * this endpoint to discover which Member IDs exist.
     */
    async resolveLoginEmail(identifier) {
        const raw = String(identifier || '').trim();
        if (!raw) return '';
        if (raw.includes('@')) return raw.toLowerCase();

        // A Member ID is an ObjectId. `findById` on a malformed one throws a
        // CastError, so the shape is checked before the query rather than
        // catching a 500 after it. The round-trip comparison rejects the values
        // `isValid` accepts loosely (any 12-character string), which would
        // otherwise be cast into an unrelated id.
        if (!mongoose.Types.ObjectId.isValid(raw)) return '';
        if (String(new mongoose.Types.ObjectId(raw)) !== raw.toLowerCase()) return '';

        const profile = await MemberDetails.findById(raw).select('email');
        return String(profile?.email || '').toLowerCase();
    }

    /**
     * ======================================================================
     * WHICH SIGN-IN SCREEN THIS IS, AND WHO IT ACCEPTS
     * ======================================================================
     *
     * `portal` is `'admin'` for /admin/login and `'member'` for /login. The
     * endpoint is the same for both — one lookup across the member and admin
     * collections — so this is the only place that can refuse the wrong one,
     * and it refuses BEFORE any token is returned: a member who tries the
     * admin screen gets no session at all, not a session that is cleared
     * afterwards by the browser.
     *
     * Absent, it accepts either. Older clients (the mobile app) send no
     * portal and must keep working.
     */
    assertPortal(portal, role) {
        const wanted = String(portal || '').toLowerCase();
        if (!wanted) return;

        const isAdmin = !!role && role !== 'member';
        if (wanted === 'admin' && !isAdmin) {
            throw ApiError.unauthorized(
                'This sign-in is for ACTIV administrators. Members sign in on the member login page.',
            );
        }
        if (wanted === 'member' && isAdmin) {
            throw ApiError.unauthorized('Admins sign in on the admin login page.');
        }
    }

    /**
     * A signed-in member session for an account whose credential has ALREADY
     * been proven — by the password in `login`, or by Google / Facebook /
     * LinkedIn in `oauth.service`. Null when there is no member profile.
     *
     * One body for both, so the payment reconcile, the blocked check and the
     * portal check cannot drift between the two ways in.
     */
    async memberSession(normalizedEmail, portal = '', provider = 'password') {
        let memberDetails = await MemberDetails.findOne({ email: normalizedEmail });

        /* Sign-in decides paid vs unpaid dashboard from this record: a paid
           status whose payment was deleted is reset first (paymentReconcile). */
        if (memberDetails) {
            const { paymentIsGone, reconcileMember } = require('../members/paymentReconcile');
            if (await paymentIsGone(memberDetails)) {
                await reconcileMember(memberDetails.toObject());
                memberDetails = await MemberDetails.findOne({ email: normalizedEmail });
            }
        }

        /*
         * BOTH records decide. A member is a credential plus a profile, and
         * an admin blocking someone writes to both — but a record blocked
         * before that was true, or by a script, or by a future path that
         * touches only one of them, would otherwise still sign in. The check
         * sits after the password so a wrong password on a blocked account
         * still answers "Invalid credentials".
         */
        if (memberDetails && memberDetails.isActive === false) {
            throw ApiError.forbidden(BLOCKED_MESSAGE);
        }

        if (!memberDetails) return null;

        const userRole = normalizeRole(memberDetails.role);
        /* The member screen only — see `assertPortal`. */
        this.assertPortal(portal, userRole);
        // Location claims must ride in the token: the geofenced admin
        // dashboards read them off req.user to scope every query.
        const tokens = this.generateTokens({
            _id: memberDetails._id,
            email: memberDetails.email,
            role: userRole,
            authProvider: provider,
            block: memberDetails.block,
            district: memberDetails.district,
            state: memberDetails.state
        });

        await cacheClient.set(
            CACHE_KEYS.USER(memberDetails._id),
            memberDetails.toJSON(),
            CACHE_TTL.HOUR
        );

        await require('../audit/audit.service').record({
            action: 'auth.signed_in', category: 'authentication',
            summary: `${memberDetails.fullName || 'Member'} signed in using ${provider}`,
            actorId: String(memberDetails._id), actorEmail: memberDetails.email, actorName: memberDetails.fullName || 'Member',
            actorRole: userRole, targetId: String(memberDetails._id), metadata: { provider },
        });
        return {
            user: {
                loginMethod: provider,
                ...await accountCapabilities.forMemberEmail(memberDetails.email),
                id: memberDetails._id,
                memberId: memberDetails._id,
                email: memberDetails.email,
                fullName: memberDetails.fullName,
                role: userRole
            },
            memberDetails: memberDetails.toJSON(),
            token: tokens.accessToken,
            role: userRole
        };
    }

    async login(identifier, password, { portal = '' } = {}) {
        // `identifier` is an email or a Member ID; see resolveLoginEmail.
        const normalizedEmail = await this.resolveLoginEmail(identifier);

        if (!normalizedEmail) {
            throw ApiError.unauthorized('Invalid credentials');
        }

        // 1. Check "web auth" collection for regular members
        const memberAuth = await MemberAuth.findOne({ email: normalizedEmail })
            .select('+password');

        if (memberAuth) {
            if (!memberAuth.isActive) {
                throw ApiError.forbidden(BLOCKED_MESSAGE);
            }

            // Verify password
            const isPasswordValid = await memberAuth.comparePassword(password);
            if (!isPasswordValid) {
                throw ApiError.unauthorized('Invalid credentials');
            }

            // The profile decides the rest; null means a credential with no
            // profile, which falls through to the admin lookup as before.
            const session = await this.memberSession(normalizedEmail, portal);
            if (session) return session;
        }

        // 2. Admin sign-in. One lookup through the repository, which scans every
        // admin collection in both databases — so an account deleted from the
        // primary collection cannot keep signing in through a legacy mirror, and
        // an account that only exists in a mirror can still sign in.
        const adminHit = await adminRepository.findRawByEmail(normalizedEmail);
        const adminUser = adminHit ? adminHit.doc : null;

        if (adminUser) {
            const adminRow = adminRepository.toAdminRow(adminUser, adminHit.source);

            if (!adminRow.active) {
                throw ApiError.forbidden('Account is deactivated');
            }

            const storedHash = adminUser.password || adminUser.passwordHash || '';
            let isPasswordValid = false;
            let storedInPlaintext = false;

            if (storedHash && storedHash.startsWith('$2')) {
                try {
                    isPasswordValid = await bcrypt.compare(password, storedHash);
                } catch (bcryptErr) {
                    isPasswordValid = false;
                }
            } else if (storedHash) {
                // Some accounts were seeded with a plaintext password. Comparing
                // them is the only way those admins can sign in at all, so it is
                // kept — but the record is upgraded to a hash on the way through,
                // so each such account is plaintext for exactly one more login.
                isPasswordValid = storedHash === password;
                storedInPlaintext = isPasswordValid;
            }

            /**
             * Temporary shared-password fallback for the pre-seeded demo admins.
             *
             * Off unless ADMIN_DEMO_PASSWORDS is set. It is a real bypass — any
             * admin account can be signed into with one of these — so every use
             * is logged with the account it unlocked, and it is checked last so
             * a correct real password never takes this path.
             */
            if (!isPasswordValid && DEMO_PASSWORDS.length > 0 && DEMO_PASSWORDS.includes(password)) {
                isPasswordValid = true;
                logger.warn('Admin signed in with a shared demo password — ADMIN_DEMO_PASSWORDS is enabled', {
                    email: adminRow.email,
                    role: adminRow.role
                });
            }

            if (!isPasswordValid) {
                throw ApiError.unauthorized('Invalid credentials');
            }

            if (storedInPlaintext) {
                try {
                    const upgraded = await bcrypt.hash(password, 10);
                    await adminHit.handle.updateOne(
                        { _id: adminUser._id },
                        { $set: { password: upgraded }, $unset: { passwordHash: '' } }
                    );
                    logger.warn('Upgraded a plaintext admin password to bcrypt on login', { email: adminRow.email });
                } catch (upgradeErr) {
                    // Non-fatal: the credential was correct and the session is
                    // valid. It stays plaintext until the next successful login.
                    logger.warn('Could not upgrade a plaintext admin password', {
                        email: adminRow.email,
                        error: upgradeErr && upgradeErr.message
                    });
                }
            }

            const adminRole = adminRow.role || normalizeRole(adminUser.role || adminUser.adminType);
            /* The admin screen only — see `assertPortal`. */
            this.assertPortal(portal, adminRole);
            const tokens = this.generateTokens({
                _id: adminUser._id,
                email: adminRow.email,
                role: adminRole,
                block: adminRow.block,
                district: adminRow.district,
                state: adminRow.state
            });

            // Real values only. A hardcoded default region here is worse than an
            // empty one: it silently geofences the admin to somebody else's
            // district and shows them applications that are not theirs.
            const adminObj = {
                id: adminUser._id.toString(),
                _id: adminUser._id.toString(),
                memberId: adminUser._id.toString(),
                email: adminRow.email,
                fullName: adminRow.fullName || 'Admin User',
                // Carried so the settings screen can show it without a second
                // round trip. Its absence here is why the field rendered blank
                // for admins whose record has had a number all along.
                phoneNumber: adminRow.phoneNumber || '',
                role: adminRole,
                state: adminRow.state,
                district: adminRow.district,
                block: adminRow.block
            };

            await cacheClient.set(
                CACHE_KEYS.USER(adminUser._id.toString()),
                adminObj,
                CACHE_TTL.HOUR
            );

            adminObj.loginMethod = 'password';
            Object.assign(adminObj, { hasPassword: true, linkedProviders: [], passwordStatus: 'set' });
            await require('../audit/audit.service').record({
                action: 'auth.signed_in', category: 'authentication',
                summary: `${adminObj.fullName} signed in using password`,
                actorId: adminObj.id, actorEmail: adminObj.email, actorName: adminObj.fullName,
                actorRole: adminRole, targetId: adminObj.id, metadata: { provider: 'password' },
            });
            return {
                user: adminObj,
                memberDetails: adminObj,
                token: tokens.accessToken,
                role: adminRole
            };
        }

        throw ApiError.unauthorized('Invalid credentials');
    }

    async refreshToken(refreshToken) {
        try {
            const decoded = jwt.verify(refreshToken, config.jwt.refreshSecret);

            const memberDetails = await MemberDetails.findById(decoded.userId);

            if (!memberDetails || memberDetails.isActive === false) {
                throw ApiError.unauthorized('Invalid refresh token');
            }

            // Generate new tokens
            const tokens = this.generateTokens(memberDetails);

            return tokens;
        } catch (error) {
            throw ApiError.unauthorized('Invalid or expired refresh token');
        }
    }

    async logout(userId) {
        // Clear cache
        await cacheClient.del(CACHE_KEYS.USER(userId));

        return true;
    }

    /**
     * The signed-in account, resolved from the database rather than from cache.
     *
     * This used to read `MemberAuth.findById(userId)`. The id in the token is
     * `MemberDetails._id` — a different collection with different ids — so that
     * lookup never matched, and the endpoint only appeared to work because the
     * login handler had just written the profile into cache under the same key.
     * With Redis disabled that cache is per-process and one hour long, so
     * /auth/me answered correctly right after signing in and 404'd after a
     * restart. Callers that had been given a profile then silently got nothing.
     *
     * The database is consulted first now and the cache is only a shortcut, so
     * the endpoint is correct on a cold process. The shape is the flat profile
     * the clients already read (`fullName`, `phoneNumber`, …); `details` is kept
     * as an alias because existing screens probe for it first.
     *
     * Admins have no row in `users`, so they resolve through the admin
     * repository — otherwise every admin got a 404 from their own profile call.
     */
    async getCurrentUser(userId, user = {}) {
        const cached = await cacheClient.get(CACHE_KEYS.USER(userId));
        if (cached && (cached.email || cached.fullName)) {
            // Profile caches may predate a newly linked provider or password.
            const credentials = !cached.role || ['member', 'business', 'student', 'aspirant'].includes(cached.role)
                ? await accountCapabilities.forMemberEmail(cached.email)
                : { hasPassword: true, linkedProviders: [], passwordStatus: 'set' };
            return { ...cached, ...credentials, ...(cached.details && { details: { ...cached.details, ...credentials } }) };
        }

        const memberDetails = await MemberDetails.findById(userId).catch(() => null);

        if (memberDetails) {
            const profile = { ...memberDetails.toJSON(), ...await accountCapabilities.forMemberEmail(memberDetails.email) };
            const result = {
                ...profile,
                id: memberDetails._id,
                memberId: memberDetails._id,
                // Kept for the screens that probe `payload.details.fullName`
                // before falling back to the flat shape.
                details: profile
            };

            await cacheClient.set(CACHE_KEYS.USER(userId), result, CACHE_TTL.HOUR);
            return result;
        }

        // No member profile: this is an admin account. Their record lives in one
        // of the admin collections, which only the repository knows how to scan.
        const email = String(user.email || '').toLowerCase();
        if (email) {
            const hit = await adminRepository.findRawByEmail(email).catch(() => null);
            if (hit) {
                const row = adminRepository.toAdminRow(hit.doc, hit.source);
                const result = {
                    id: String(hit.objectId),
                    hasPassword: true, linkedProviders: [], passwordStatus: 'set',
                    memberId: String(hit.objectId),
                    fullName: row.fullName,
                    email: row.email,
                    phoneNumber: row.phoneNumber,
                    role: row.role || user.role || '',
                    state: row.state,
                    district: row.district,
                    block: row.block
                };
                result.details = { ...result };

                await cacheClient.set(CACHE_KEYS.USER(userId), result, CACHE_TTL.HOUR);
                return result;
            }
        }

        throw ApiError.notFound('User not found');
    }

    /**
     * The account an email may reset, on this screen — or null.
     *
     * Returns a `write` that stores reset fields wherever the account lives, so
     * callers never need to know which collection that is.
     */
    async resettableByEmail(email, portal = '') {
        const normalizedEmail = String(email || '').toLowerCase().trim();
        if (!normalizedEmail) return null;
        const wanted = portalOf(portal);

        if (wanted !== 'admin') {
            const memberAuth = await MemberAuth.findOne({ email: normalizedEmail }).catch(() => null);
            if (memberAuth) {
                const details = await MemberDetails.findOne({ email: normalizedEmail })
                    .select('fullName isActive').lean().catch(() => null);
                if (memberAuth.isActive === false || (details && details.isActive === false)) return null;
                return {
                    kind: 'member',
                    email: normalizedEmail,
                    fullName: (details && details.fullName) || '',
                    write: (set) => MemberAuth.updateOne({ _id: memberAuth._id }, { $set: set })
                };
            }
            if (wanted === 'member') return null;
        }

        const hit = await adminRepository.findRawByEmail(normalizedEmail).catch(() => null);
        if (!hit) return null;
        const row = adminRepository.toAdminRow(hit.doc, hit.source);
        // Only a real, active account the Super Admin created. The pre-seeded
        // scaffold shares one password and belongs to nobody.
        if (!row.active || !adminRepository.isProvisioned(hit.doc, hit.source)) return null;
        return {
            kind: 'admin',
            email: normalizedEmail,
            notificationEmail: row.notificationEmail || normalizedEmail,
            fullName: row.fullName || '',
            write: (set) => adminRepository.updateById(hit, set)
        };
    }

    /** Issue a single-use reset token for a resolved account; returns the RAW token. */
    async issueResetToken(account, ttlMs = RESET_TOKEN_TTL_MS) {
        const rawToken = crypto.randomBytes(32).toString('hex');
        await account.write({
            resetPasswordToken: hashResetToken(rawToken),
            resetPasswordExpires: new Date(Date.now() + ttlMs)
        });
        return rawToken;
    }

    /**
     * Start a password reset by EMAIL.
     *
     * Always resolves the same way whether or not the address exists. An
     * endpoint that answers "no such account" is an account-enumeration oracle,
     * and this one is public and unauthenticated.
     *
     * `portal` keeps the two sign-in screens apart — see `portalOf`. The link
     * only lets the mailbox owner CHOOSE a new password; no password is ever
     * sent or shown to anybody.
     */
    async requestPasswordReset(email, { portal = '' } = {}) {
        const normalizedEmail = String(email || '').toLowerCase().trim();
        const generic = {
            channel: 'email',
            message: 'Your reset request has been received. If that email is registered, check the account recovery inbox for a reset link.'
        };

        if (!normalizedEmail) return generic;

        const account = await this.resettableByEmail(normalizedEmail, portal);
        if (!account) {
            // Logged so a genuine support request can be traced, but the caller
            // is told the same thing either way.
            logger.info('Password reset requested for an unknown, inactive or out-of-portal account', {
                email: normalizedEmail, portal: portalOf(portal) || 'any'
            });
            return generic;
        }

        const rawToken = await this.issueResetToken(account);
        const resetUrl = buildResetUrl(rawToken, account.kind);
        const delivery = await mailer.sendPasswordReset({
            email: account.notificationEmail || normalizedEmail,
            fullName: account.fullName,
            resetUrl,
            expiresInMinutes: RESET_TOKEN_TTL_MS / 60000,
            // Member or admin — shown in the Super Admin delivery log.
            portal: account.kind
        });

        if (!delivery.sent) {
            logger.warn('Password reset email was not delivered', {
                email: normalizedEmail,
                skipped: delivery.skipped,
                error: delivery.error
            });
        }

        return generic;
    }

    /**
     * Check a token before showing the "choose a new password" form.
     *
     * Looked up ONLY among the accounts the screen serves: an admin token opens
     * on /admin/reset-password and a member token on /reset-password.
     */
    async verifyResetToken(token, { portal = '' } = {}) {
        const tokenHash = hashResetToken(token);
        if (!tokenHash) return { valid: false };
        const wanted = portalOf(portal);

        if (wanted !== 'admin') {
            const memberAuth = await MemberAuth.findOne({
                resetPasswordToken: tokenHash,
                resetPasswordExpires: { $gt: new Date() }
            }).catch(() => null);
            if (memberAuth && memberAuth.isActive !== false) {
                const profile = await MemberDetails.findOne({ email: memberAuth.email }).select('isActive').lean();
                if (profile?.isActive !== false) return { valid: true, email: maskEmail(memberAuth.email), kind: 'member' };
            }
        }

        if (wanted !== 'member') {
            const hit = await adminRepository.findRawByResetToken(tokenHash).catch(() => null);
            if (hit) {
                const row = adminRepository.toAdminRow(hit.doc, hit.source);
                if (row.active && adminRepository.isProvisioned(hit.doc, hit.source)) {
                    return { valid: true, email: maskEmail(row.email), kind: 'admin' };
                }
            }
        }

        return { valid: false };
    }

    /**
     * Consume a reset token and set the new password.
     *
     * The token is cleared in the same write that sets the password, so a link
     * works exactly once. The account is re-checked at this moment too: an admin
     * deactivated after the link was sent cannot use it.
     */
    async resetPassword(token, newPassword, { portal = '' } = {}) {
        const password = String(newPassword || '');
        if (password.length < 6) {
            throw ApiError.badRequest('Password must be at least 6 characters long');
        }

        const invalid = 'This reset link is invalid or has expired. Please request a new one.';
        const tokenHash = hashResetToken(token);
        if (!tokenHash) throw ApiError.badRequest(invalid);
        const wanted = portalOf(portal);

        if (wanted !== 'admin') {
            const memberAuth = await MemberAuth.findOne({
                resetPasswordToken: tokenHash,
                resetPasswordExpires: { $gt: new Date() }
            }).select('+password').catch(() => null);

            if (memberAuth) {
                if (memberAuth.isActive === false) throw ApiError.badRequest(invalid);
                const profile = await MemberDetails.findOne({ email: memberAuth.email }).select('_id isActive').lean();
                if (profile?.isActive === false) throw ApiError.badRequest(invalid);
                // A first password needs the same mailbox proof as a reset.
                // Consume its hash atomically: concurrent submissions must not
                // both choose a password with the same emailed token.
                const passwordHash = await bcrypt.hash(password, 10);
                const updated = await MemberAuth.findOneAndUpdate({
                    _id: memberAuth._id, isActive: { $ne: false },
                    resetPasswordToken: tokenHash, resetPasswordExpires: { $gt: new Date() },
                }, { $set: { password: passwordHash, passwordLoginEnabled: true },
                    $unset: { resetPasswordToken: '', resetPasswordExpires: '' } }, { new: true });
                if (!updated) throw ApiError.badRequest(invalid);

                await cacheClient.del(CACHE_KEYS.USER(String(profile?._id || memberAuth._id)));
                logger.info('Password reset completed', { email: memberAuth.email, kind: 'member' });
                return { email: memberAuth.email, kind: 'member' };
            }
        }

        if (wanted !== 'member') {
            const hit = await adminRepository.findRawByResetToken(tokenHash).catch(() => null);
            if (hit) {
                const row = adminRepository.toAdminRow(hit.doc, hit.source);
                if (!row.active || !adminRepository.isProvisioned(hit.doc, hit.source)) {
                    throw ApiError.badRequest(invalid);
                }
                // The repository translates `passwordHash` to whichever spelling
                // the holding collection uses.
                const passwordHash = await bcrypt.hash(password, 10);
                await adminRepository.updateById(hit, {
                    passwordHash,
                    resetPasswordToken: '',
                    resetPasswordExpires: null,
                    mustResetPassword: false
                });

                const email = String(hit.doc.email || '').toLowerCase();
                await cacheClient.del(CACHE_KEYS.USER(String(hit.objectId)));
                logger.info('Password reset completed', { email, kind: 'admin' });
                return { email, kind: 'admin' };
            }
        }

        throw ApiError.badRequest(invalid);
    }

    async setFirstPassword(session, newPassword, confirmPassword) {
        if (!['google', 'facebook', 'linkedin'].includes(session?.authProvider)
            || !Number.isFinite(session?.iat) || Date.now() / 1000 - session.iat > 3600) {
            throw ApiError.unauthorized('Sign in again with your linked social account, then set your ACTIV password.');
        }
        if (typeof newPassword !== 'string' || newPassword.length < 8 || Buffer.byteLength(newPassword, 'utf8') > 72) {
            throw ApiError.badRequest('Use at least 8 characters and no more than 72 bytes for your password.');
        }
        if (newPassword !== confirmPassword) throw ApiError.badRequest('New password and confirm password do not match.');
        const member = await MemberDetails.findById(session.userId).select('email isActive role').lean();
        if (!member || member.isActive === false || /admin/i.test(String(member.role || ''))
            || member.email !== session.email) throw ApiError.forbidden('This member account is unavailable.');
        const auth = await MemberAuth.findOne({ email: member.email, isActive: { $ne: false } }).select('+password').lean();
        if (!auth || auth.passwordLoginEnabled !== false || auth.password) {
            throw ApiError.conflict('This account already has a password. Use Change password or Forgot password.');
        }
        if (!await require('./oauthIdentity.model').exists({ authId: auth._id, provider: session.authProvider })) {
            throw ApiError.forbidden('Sign in with a linked social account to set your first password.');
        }
        const password = await bcrypt.hash(newPassword, 10);
        // Only one concurrent first-password save can win. Never replace a
        // password installed by a reset, another tab or an existing account.
        const saved = await MemberAuth.findOneAndUpdate({ _id: auth._id, email: member.email,
            isActive: { $ne: false }, passwordLoginEnabled: false,
            $or: [{ password: { $exists: false } }, { password: null }, { password: '' }],
        }, { $set: { password, passwordLoginEnabled: true },
            $unset: { resetPasswordToken: '', resetPasswordExpires: '' } }, { new: true });
        if (!saved) throw ApiError.conflict('Your account changed. Sign in again before updating your password.');
        await cacheClient.del(CACHE_KEYS.USER(String(member._id)));
        return accountCapabilities.forMemberEmail(member.email);
    }

    async changePassword(userId, oldPassword, newPassword) {
        if (typeof newPassword !== 'string' || newPassword.length < 6) throw ApiError.badRequest('Password must be at least 6 characters long');
        // Tokens carry the profile ID; the credential document has its own ID.
        const member = await MemberDetails.findById(userId).select('email');
        const memberAuth = member
            ? await MemberAuth.findOne({ email: member.email }).select('+password')
            : null;

        /*
         * AN ADMIN CHANGING THEIR OWN PASSWORD.
         *
         * This only ever looked in the member credential collection, so every
         * admin who used "Change Password" on their Settings screen — block,
         * district, state, events — was told "User not found" and kept the
         * password they were trying to replace. Admins live in `adminsdb`,
         * reached only through `admin.repository`, which also translates
         * `passwordHash` to the spelling the holding collection uses.
         */
        if (!memberAuth) {
            const hit = await adminRepository.findRawById(String(userId || '')).catch(() => null);
            if (!hit) throw ApiError.notFound('User not found');

            const stored = hit.doc.passwordHash || hit.doc.password || '';
            const matches = stored.startsWith('$2')
                ? await bcrypt.compare(String(oldPassword || ''), stored).catch(() => false)
                : (!!stored && stored === oldPassword);
            if (!matches) throw ApiError.badRequest('Current password is incorrect');

            await adminRepository.updateById(hit, { passwordHash: await bcrypt.hash(String(newPassword), 10) });
            await cacheClient.del(CACHE_KEYS.USER(String(hit.objectId)));
            logger.info('Admin changed their own password', { email: String(hit.doc.email || '').toLowerCase() });
            return true;
        }

        if (!accountCapabilities.hasPassword(memberAuth)) {
            throw ApiError.badRequest('You do not have an ACTIV password. Continue with your linked sign-in provider, or use the email password reset link to choose your first password.');
        }
        // A linked provider never bypasses an existing password check.
        const isPasswordValid = await memberAuth.comparePassword(oldPassword);
        if (!isPasswordValid) {
            throw ApiError.badRequest('Current password is incorrect');
        }

        // Update password
        memberAuth.password = newPassword;
        await memberAuth.save();

        // Clear cache
        await cacheClient.del(CACHE_KEYS.USER(userId));

        return true;
    }

    generateTokens(memberAuth) {
        const payload = {
            userId: memberAuth._id,
            email: memberAuth.email,
            role: memberAuth.role || 'member',
            block: memberAuth.block,
            district: memberAuth.district,
            state: memberAuth.state,
            ...(memberAuth.authProvider ? { authProvider: memberAuth.authProvider } : {})
        };

        const accessToken = jwt.sign(payload, config.jwt.secret, {
            expiresIn: config.jwt.expiresIn
        });

        const refreshToken = jwt.sign({ userId: memberAuth._id },
            config.jwt.refreshSecret, { expiresIn: config.jwt.refreshExpiresIn }
        );

        return {
            accessToken,
            refreshToken
        };
    }
}

module.exports = new AuthService();
