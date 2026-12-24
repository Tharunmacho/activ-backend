const Delivery = require('./socialMediaDelivery.model');
const { isEligible } = require('./eventEligibility');
const { isReady } = require('./activationReadiness');
const { hasPublicationEvidence } = require('./activationGuard');
const { hasCompletedBaseline } = require('./baselineState');

const DESTINATION = 'facebook:244470432383620';

async function enqueue(event) {
    if (!isReady()) return null;
    if (!hasPublicationEvidence(event)) return null;
    if (!isEligible(event)) return null;
    if (!await hasCompletedBaseline()) return null;

    const now = new Date();

    try {
        return await Delivery.updateOne(
            {
                eventId: event._id,
                destination: DESTINATION
            },
            {
                $setOnInsert: {
                    eventId: event._id,
                    eventSlug: event.slug,
                    destination: DESTINATION,
                    status: 'pending',
                    attempts: 0,
                    nextAttemptAt: now,
                    createdAt: now,
                    updatedAt: now
                }
            },
            {
                upsert: true,
                timestamps: false
            }
        );
    } catch (error) {
        if (error.code === 11000) return null;
        throw error;
    }
}

module.exports = {
    enqueue,
    DESTINATION
};
