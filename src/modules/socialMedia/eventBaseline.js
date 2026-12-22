const Delivery = require('./socialMediaDelivery.model');
const { isEligible } = require('./eventEligibility');
const { DESTINATION } = require('./socialMediaQueue');

async function recordExistingEvent(event, now = Date.now()) {
    if (!isEligible(event, now)) return null;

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
                    status: 'skipped',
                    attempts: 0,
                    lastError: 'historical_event_baseline'
                }
            },
            { upsert: true }
        );
    } catch (error) {
        if (error.code === 11000) return null;
        throw error;
    }
}

module.exports = { recordExistingEvent };
