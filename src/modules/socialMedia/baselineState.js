const dataLayout = require('../../config/dataLayout');
const { getActivationDate } = require('./activationGuard');
const { isReady } = require('./activationReadiness');

const BASELINE_ID = 'facebook:244470432383620';

function collection() {
    return dataLayout.collection('socialMediaActivation');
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
