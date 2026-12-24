const crypto = require('node:crypto');
const Delivery = require('./socialMediaDelivery.model');
const { isEligible } = require('./eventEligibility');
const { isReady } = require('./activationReadiness');
const { hasPublicationEvidence } = require('./activationGuard');
const { getConfig } = require('./socialMediaConfig');
const { deliver } = require('./webhookDelivery');
const { hasCompletedBaseline } = require('./baselineState');

async function processBatch() {
    const config = getConfig();

    if (!isReady()) return;
    if (!await hasCompletedBaseline()) return;

    if (
        config.webhookUrl !==
        'https://auto.scsthub.com/webhook/activ-new-event' ||
        !config.webhookKey
    ) return;

    const now = new Date();
    const worker = crypto.randomUUID();

    await Delivery.updateMany(
        {
            status: 'processing',
            destination: 'facebook:244470432383620',
            leaseUntil: { $lte: now }
        },
        {
            $set: {
                status: 'needs_review',
                lastError: 'processing_lease_expired',
                leaseUntil: null
            }
        }
    );

    const job = await Delivery.findOneAndUpdate(
        {
            status: 'pending',
            destination: 'facebook:244470432383620',
            nextAttemptAt: { $lte: now }
        },
        {
            $set: {
                status: 'processing',
                worker,
                leaseUntil: new Date(Date.now() + 120000)
            },
            $inc: { attempts: 1 }
        },
        {
            new: true,
            sort: { createdAt: 1 }
        }
    ).lean();

    if (!job) return;

    const filter = {
        _id: job._id,
        worker,
        status: 'processing'
    };

    let result;

    try {
        const Event = require('../events/event.model');
        const event = await Event.findById(job.eventId).lean();

        if (!hasPublicationEvidence(event)) {
            result = {
                status: 'needs_review',
                lastError: 'publication_evidence_missing_or_invalid'
            };
        } else if (!isEligible(event)) {
            result = {
                status: 'skipped',
                lastError: 'event_no_longer_eligible'
            };
        } else {
            const active = await Delivery.exists({
                ...filter,
                leaseUntil: { $gt: new Date() }
            });

            if (!active) return;

            if (
                !isReady() ||
                !await hasCompletedBaseline()
            ) {
                throw new Error('Social automation readiness lost');
            }

            // Reload the event immediately before
            // attempting external delivery.
            const Event = require('../events/event.model');

            const latestEvent = await Event
                .findById(event._id)
                .lean();

            if (
                !latestEvent ||
                !hasPublicationEvidence(latestEvent) ||
                !isEligible(latestEvent)
            ) {
                throw new Error(
                    'Event no longer eligible for social publication'
                );
            }

            if (
                new Date(latestEvent.socialPublicationAt).getTime() !==
                new Date(event.socialPublicationAt).getTime()
            ) {
                throw new Error(
                    'Event publication evidence changed during processing'
                );
            }

            const response = await deliver(latestEvent);

            const retry = response.status === 'retry' &&
                job.attempts < config.maxAttempts;

            result = {
                status: response.status === 'submitted'
                    ? 'submitted'
                    : retry ? 'pending' : 'needs_review',
                // 5, 10, 20, then 40 minutes.
                ...(retry && {
                    nextAttemptAt: new Date(
                        Date.now() + 300000 * 2 ** (job.attempts - 1)
                    )
                }),
                eventSlug: event.slug,
                lastError: response.status === 'submitted'
                    ? ''
                    : response.reason || response.status
            };
        }
    } catch (error) {
        result = {
            status: 'needs_review',
            lastError: 'worker_processing_error'
        };
    }

    if (result.status === 'needs_review') {
        const logger = require('../../config/logger');

        logger.warn(
            `Facebook event post needs a manual check: event ${job.eventId}, ${result.lastError}`
        );
    }

    await Delivery.updateOne(filter, {
        $set: {
            ...result,
            leaseUntil: null,
            worker: ''
        }
    });
}

module.exports = { processBatch };
