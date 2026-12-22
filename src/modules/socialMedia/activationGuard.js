function getActivationDate() {
    const value = process.env.ACTIV_N8N_ACTIVATED_AT;

    if (!value) return null;

    const date = new Date(value);

    if (!Number.isFinite(date.getTime())) return null;
    if (date.getTime() > Date.now()) return null;

    return date;
}

function isAfterActivation(event) {
    const activation = getActivationDate();

    if (!activation || !event || !event.createdAt) {
        return false;
    }

    const created = new Date(event.createdAt);

    if (!Number.isFinite(created.getTime())) {
        return false;
    }

    return created.getTime() >= activation.getTime();
}

function getRecoveryDate() {
    const activation = getActivationDate();
    const value = process.env.ACTIV_N8N_RECOVERY_AT;

    if (!activation || !value) return null;

    const recovery = new Date(value);
    const timestamp = recovery.getTime();

    if (!Number.isFinite(timestamp)) return null;
    if (timestamp > Date.now()) return null;
    if (timestamp < activation.getTime()) return null;

    return recovery;
}

function hasPublicationEvidence(event, now = Date.now()) {
    const recovery = getRecoveryDate();

    if (!recovery || !event || !event.socialPublicationAt) {
        return false;
    }

    const published = new Date(
        event.socialPublicationAt
    ).getTime();

    if (!Number.isFinite(published)) return false;

    return published >= recovery.getTime() &&
        published <= now;
}

module.exports = {
    getActivationDate,
    isAfterActivation,
    getRecoveryDate,
    hasPublicationEvidence
};
