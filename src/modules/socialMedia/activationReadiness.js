const { isEnabled } = require('./socialMediaConfig');
const {
    getActivationDate,
    getRecoveryDate
} = require('./activationGuard');

function isReady() {
    return isEnabled() &&
        Boolean(getActivationDate()) &&
        Boolean(getRecoveryDate()) &&
        process.env.ACTIV_N8N_BASELINE_READY === 'true';
}

module.exports = { isReady };
