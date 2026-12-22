const http = require('http');
const app = require('./app');

/*
 * Every model has now been loaded (by the routes). Refuse to start if any of
 * them is outside config/dataLayout.js: its data would land in a database
 * nobody looks at, silently. Failing here is loud and happens before any write.
 */
require('./config/dataLayout').assertAllModelsMapped();
const config = require('./config');
const connectDB = require('./config/db');
const { connectRedis, disconnectRedis } = require('./config/redis');
const logger = require('./config/logger');

// Create HTTP server
const server = http.createServer(app);

// Graceful shutdown
const gracefulShutdown = async() => {
    require('./modules/notifications/push.service').stop();
    require('./modules/notifications/lifecycleOutbox').stop();
    require('./modules/socialMedia/socialMediaScheduler').stop();
    logger.info('Shutting down gracefully...');

    server.close(async() => {
        logger.info('HTTP server closed');

        try {
            await disconnectRedis();
            logger.info('Redis disconnected');

            // Mongoose will disconnect automatically via db.js cleanup
            process.exit(0);
        } catch (error) {
            logger.error('Error during shutdown:', error);
            process.exit(1);
        }
    });

    // Force close after 10 seconds
    setTimeout(() => {
        logger.error('Forced shutdown');
        process.exit(1);
    }, 10000);
};

// Start server
const startServer = async() => {
    try {
        // Connect to MongoDB
        await connectDB();

        // Warm the legacy `adminsdb` connection, which holds the per-tier admin
        // collections. Doing it here rather than on first use keeps the initial
        // admin request off the connection latency, and surfaces an unreachable
        // adminsdb at boot instead of as a failed admin creation later.
        const adminsDb = require('./modules/admin/adminsDb');
        const adminsDbReady = await adminsDb.ensureReady();
        if (adminsDbReady) logger.info('adminsdb connected (per-tier admin collections)');
        else logger.warn('adminsdb is unreachable — admin creation will fail until it recovers');

        /*
         * EVERY LINK IN EVERY MESSAGE COMES FROM `FRONTEND_URL`.
         *
         * Notification emails and WhatsApp messages carry absolute links built
         * from it — "Complete your application", "Pay now", "Track your
         * application". Left at localhost while a real mail host and a real
         * WhatsApp provider are configured, the platform sends real members
         * links to their own machine, and every one of them is a dead end that
         * nothing reports: the mail is delivered, the send succeeds, the log row
         * is green, and the member simply cannot get in.
         *
         * Checked at boot rather than at send time because there is no send-time
         * surface anyone watches, and because the answer never varies between
         * one message and the next — it is a deployment fact, and boot is when
         * deployment facts are worth stating.
         *
         * Local development trips neither branch: with no SMTP host and no
         * BotBee token, a localhost URL is simply correct.
         */
        const frontendIsLocal = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|10\.0\.2\.2)(:|\/|$)/i
            .test(String(config.frontendUrl || ''));
        const messagingIsLive = !!(config.email && config.email.host) || config.botbee.isConfigured;

        if (frontendIsLocal && messagingIsLive) {
            logger.warn(
                'FRONTEND_URL is a local address while messaging is configured — '
                + 'every link sent to a member will be a dead end',
                {
                    frontendUrl: config.frontendUrl,
                    email: !!(config.email && config.email.host),
                    whatsapp: config.botbee.isConfigured
                }
            );
        }

        // Connect to Redis (optional)
        const redisClient = await connectRedis();

        /*
         * Warm the admin roster before the port opens, then keep it warm.
         *
         * Every dashboard needs the roster (for the admin's own scope) and the
         * coverage map built from it (for orphan-fallback routing). Both come
         * from one scan of eight collections — 448 rows, already parallel and
         * projected, but ~3.5s against the remote cluster because the cost is
         * round trips rather than work. Measured cold, a district dashboard took
         * 9.2s end to end; warm it is 0.7s.
         *
         * `findAll` already spares callers a refresh inside its five-minute
         * stale window, so the only requests that ever paid full price were the
         * first one after a restart and the first one after five idle minutes.
         * This closes both, off the request path.
         *
         * Awaited, so the first admin to load a dashboard after a deploy does
         * not race the warm-up — and non-fatal, because a warm-up is an
         * optimisation and must never stop the server coming up.
         */
        const adminRepository = require('./modules/admin/admin.repository');
        await adminRepository.startRosterRefresh().catch((err) => {
            logger.warn('Admin roster warm-up failed; first request will be slower', {
                error: err && err.message
            });
        });

        /*
         * Event booking reminders, sent at the hours-before offsets each event
         * sets. Non-fatal: a reminder sweep can never be a reason not to boot.
         * `EVENT_REMINDERS_ENABLED=false` turns it off.
         */
        try {
            require('./modules/events/eventbooking.service').startReminderScheduler();
        } catch (error) {
            logger.warn('Event reminder scheduler not started', { error: error && error.message });
        }

        /*
         * The public API address Instamojo and Meta are handed, probed once
         * (and every 6 h) so a dead BACKEND_URL is noticed — config/publicUrl.js.
         * Then the paid-booking reconcile: an unpaid event-booking order whose
         * payer closed the tab is asked of Instamojo directly, and confirmed
         * only when Instamojo says the money is credited.
         * `PAYMENT_RECONCILE_ENABLED=false` turns the reconcile off.
         */
        try {
            require('./config/publicUrl').startValidation();
            require('./modules/payment/payment.service').startReconcileScheduler();
        } catch (error) {
            logger.warn('Payment reconcile not started', { error: error && error.message });
        }

        // Email health check (every 15 min) + automatic retry of failures that
        // can heal (every 10 min). `NOTIFICATION_AUTO_RETRY=false` turns the retry off.
        try {
            require('./modules/notifications/deliveryGuard').start();
        } catch (error) {
            logger.warn('Delivery guard not started', { error: error && error.message });
        }

        require('./modules/notifications/push.service').start();
        require('./modules/notifications/lifecycleOutbox').start();
        require('./modules/socialMedia/socialMediaScheduler').start();

        // Renewal reminders: 30 days, 7 days, and on expiry.
        // `MEMBERSHIP_RENEWAL_REMINDERS=false` turns it off.
        try {
            require('./modules/notifications/membershipRenewal.service').start();
            require('./modules/notifications/membershipProgression.service').start();
        } catch (error) {
            logger.warn('Membership renewal reminders not started', { error: error && error.message });
        }
        // Donations: each donor's final 80G statement, emailed once after 31 March.
        // `DONATION_STATEMENTS=false` turns it off.
        try {
            require('./modules/donations/donation.service').start();
        } catch (error) {
            logger.warn('Donation statement sweep not started', { error: error && error.message });
        }

        /*
         * Upload bucket. Checked at boot so a key without permission on the
         * bucket is reported once, here, instead of once per upload. Then
         * copy across anything uploaded while the bucket was unavailable —
         * off the startup path, since it can take a while.
         */
        const objectStore = require('./core/storage/objectStore');
        if (objectStore.isEnabled()) {
            const probe = await objectStore.probe();
            if (probe.ok) {
                logger.info('S3 upload bucket is writable', { bucket: config.objectStorage.bucket });
                require('./core/storage/uploadStore').syncToBucket()
                    .then((r) => { if (r.copied || r.failed) logger.info('Synced pending uploads to the S3 bucket', r); })
                    .catch((err) => logger.warn('Upload sync to S3 failed', { error: err && err.message }));
            } else {
                logger.error('S3 upload bucket is NOT usable — uploads are going to GridFS instead', {
                    bucket: config.objectStorage.bucket,
                    endpoint: config.objectStorage.endpoint,
                    status: probe.status,
                    reason: probe.reason,
                });
            }
        } else {
            logger.warn('No S3 upload bucket configured (AWS_BUCKET_NAME / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY) — uploads go to GridFS');
        }

        /*
         * Start listening — DUAL-STACK (`::` takes IPv6 and IPv4 alike).
         *
         * Bound to '0.0.0.0' (IPv4 only), every request to `localhost:5000`
         * paid ~200 ms before the first byte on Windows: `localhost` resolves to
         * `::1` first, the IPv6 connect is refused, and only then does the
         * client fall back to 127.0.0.1. The website's dev config and the
         * mobile app both call `localhost`, so that was 200 ms on EVERY API call.
         * A host with IPv6 disabled cannot bind `::`; it falls back to IPv4.
         */
        const onListening = () => {
            // Keep the landing page's public reads warm — see publicCache.
            require('./core/middleware/publicCache').warm(config.port, `/api/${config.apiVersion}`);
            logger.info(`
╔═══════════════════════════════════════╗
║   ACTIV Backend Server Started   ║
╠═══════════════════════════════════════╣
║ Environment: ${config.env.padEnd(23)}║
║ Port: ${config.port.toString().padEnd(30)}║
║ API Version: ${config.apiVersion.padEnd(24)}║
║ MongoDB: Connected                    ║
║ Redis: ${(redisClient ? 'Connected' : 'Disconnected (memory cache)').padEnd(29)}║
╚═══════════════════════════════════════╝
      `);
        };
        const listenIPv4 = () => server.listen(config.port, '0.0.0.0', onListening);
        const onBindError = (err) => {
            if (err && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) {
                logger.warn('IPv6 unavailable — listening on IPv4 only', { code: err.code });
                listenIPv4();
                return;
            }
            throw err;
        };
        server.once('error', onBindError);
        server.listen({ port: config.port, host: '::', ipv6Only: false }, () => {
            server.removeListener('error', onBindError);
            onListening();
        });

        // Handle shutdown signals
        process.on('SIGTERM', gracefulShutdown);
        process.on('SIGINT', gracefulShutdown);

    } catch (error) {
        logger.error('Failed to start server:', error);
        process.exit(1);
    }
};

// Handle uncaught exceptions.
// An uncaught *exception* leaves the process in an unknown state, so exiting is
// correct — the supervisor (pm2) restarts us.
process.on('uncaughtException', (error) => {
    logger.error(`Uncaught Exception: ${error && error.message}`, { stack: error && error.stack });
    process.exit(1);
});

/**
 * An unhandled *rejection* is usually one request's error escaping its handler.
 * Killing the process drops every other in-flight request and takes the API
 * down for all users — a bad-input 400 must never become an outage. Operational
 * errors (our own ApiError) are logged and shrugged off; anything else is
 * logged loudly but still does not take the server with it.
 */
process.on('unhandledRejection', (reason) => {
    const isOperational = reason && reason.isOperational === true;
    const message = (reason && reason.message) || String(reason);

    if (isOperational) {
        logger.warn(`Unhandled operational rejection (request-scoped, ignored): ${message}`);
        return;
    }

    logger.error(`Unhandled Rejection: ${message}`, { stack: reason && reason.stack });
});

// Start the server
startServer();
