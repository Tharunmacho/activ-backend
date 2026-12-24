const Delivery = require('./socialMediaDelivery.model');
const { recordExistingEvent } = require('./eventBaseline');
const { isEligible } = require('./eventEligibility');
const { isEnabled } = require('./socialMediaConfig');
const { getActivationDate } = require('./activationGuard');
const { BASELINE_ID, collection } = require('./baselineState');

async function initializeBaseline() {
    if (isEnabled()) {
        throw new Error('Disable automation before baseline initialization');
    }

    const activation = getActivationDate();

    if (!activation) {
        throw new Error('Valid activation timestamp required');
    }

    await Delivery.createIndexes();

    const existing = await Delivery.exists({});

    if (existing) {
        throw new Error(
            'Baseline requires an empty delivery collection'
        );
    }

    await collection().insertOne({
        _id: BASELINE_ID,
        status: 'initializing',
        activatedAt: activation,
        startedAt: new Date()
    });

    const Event = require('../events/event.model');
    const now = Date.now();

    const cursor = Event.find({
        status: 'published',
        audience: 'all',
        archivedAt: null
    }).lean().cursor();

    let scanned = 0;
    let eligible = 0;
    let inserted = 0;

    for await (const event of cursor) {
        scanned++;

        if (!isEligible(event, now)) continue;

        eligible++;

        const result = await recordExistingEvent(event, now);

        if (result && result.upsertedCount === 1) {
            inserted++;
        }
    }

    const result = await collection().updateOne(
        {
            _id: BASELINE_ID,
            status: 'initializing',
            activatedAt: activation
        },
        {
            $set: {
                status: 'completed',
                completedAt: new Date(),
                scanned,
                eligible,
                inserted
            }
        }
    );

    if (result.modifiedCount !== 1) {
        throw new Error('Baseline completion could not be recorded');
    }

    return { scanned, eligible, inserted };
}

module.exports = { initializeBaseline };
