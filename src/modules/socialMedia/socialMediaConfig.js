function isEnabled() {
    return process.env.ACTIV_N8N_ENABLED === 'true';
}

function getConfig() {
    return {
        enabled: isEnabled(),
        webhookUrl: process.env.ACTIV_N8N_WEBHOOK_URL || '',
        webhookKey: process.env.ACTIV_N8N_WEBHOOK_KEY || '',
        timeoutMs: 5000,
        workerIntervalMs: 15000,
        reconciliationIntervalMs: 300000,
        maxAttempts: 5
    };
}

module.exports = {
    isEnabled,
    getConfig
};
