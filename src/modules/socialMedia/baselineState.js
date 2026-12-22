const Delivery = require('./socialMediaDelivery.model');
const { getActivationDate } = require('./activationGuard');
const { isReady } = require('./activationReadiness');

const BASELINE_ID = 'facebook:244470432383620';

function collection() {
    return Delivery.db.collection('social_media_activation');
}

async function hasCompletedBaseline() {
    if (!isReady()) return false;

    const activation = getActivationDate();

    const state = await collection().findOne({
        _id: BASELINE_ID,
        status: 'completed',
        activatedAt: activation
    });

    return Boolean(state);
}

module.exports = {
    BASELINE_ID,
    collection,
    hasCompletedBaseline
};
