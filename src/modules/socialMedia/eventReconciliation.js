const { isReady } = require('./activationReadiness');
const {
    getRecoveryDate,
    hasPublicationEvidence
} = require('./activationGuard');
const { isEligible } = require('./eventEligibility');
const { enqueue } = require('./socialMediaQueue');
const { hasCompletedBaseline } = require('./baselineState');

async function reconcile() {
    if (!isReady()) return { scanned: 0 };

    const recovery = getRecoveryDate();

    if (!recovery) return { scanned: 0 };
    if (!await hasCompletedBaseline()) return { scanned: 0 };

    const Event = require('../events/event.model');

    const cursor = Event.find({
        status: 'published',
        audience: 'all',
        archivedAt: null,
        socialPublicationAt: {
            $gte: recovery,
            $lte: new Date()
        }
    }).lean().cursor();

    let scanned = 0;
    let eligible = 0;
    let inserted = 0;

    for await (const event of cursor) {
        scanned++;

        if (!hasPublicationEvidence(event)) continue;
        if (!isEligible(event)) continue;

        eligible++;

        const result = await enqueue(event);

        if (result && result.upsertedCount === 1) {
            inserted++;
        }
    }

    return { scanned, eligible, inserted };
}

module.exports = { reconcile };
