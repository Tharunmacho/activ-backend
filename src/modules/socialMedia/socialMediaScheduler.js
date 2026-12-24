const { getConfig } = require('./socialMediaConfig');
const { isReady } = require('./activationReadiness');
const { hasCompletedBaseline } = require('./baselineState');
const { processBatch } = require('./socialMediaWorker');
const { reconcile } = require('./eventReconciliation');

let timer = null;
let running = false;
let lastReconciliation = 0;

async function tick() {
    const config = getConfig();

    if (!isReady() || running) return;

    running = true;

    try {
        if (!await hasCompletedBaseline()) return;

        const now = Date.now();

        if (
            now - lastReconciliation >=
            config.reconciliationIntervalMs
        ) {
            lastReconciliation = now;

            try {
                await reconcile();
            } catch (error) {
                const logger = require('../../config/logger');

                logger.warn('Social media reconciliation failed', {
                    code: error.code || 'reconciliation/error'
                });
            }
        }

        await processBatch();

    } catch (error) {
        const logger = require('../../config/logger');

        logger.warn('Social media scheduler failed', {
            code: error.code || 'scheduler/error'
        });
    } finally {
        running = false;
    }
}

function start() {
    const config = getConfig();

    if (timer || !config.enabled) return;

    timer = setInterval(
        () => void tick(),
        config.workerIntervalMs
    );

    timer.unref();
}

function stop() {
    if (timer) clearInterval(timer);
    timer = null;
}

module.exports = { start, stop, tick };
