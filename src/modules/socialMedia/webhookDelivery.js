const { getConfig } = require('./socialMediaConfig');

// Failures that prove n8n never ran the workflow, so sending again cannot
// post twice. A timeout or a 5xx proves nothing and is left for a person.
const NOT_CONNECTED = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'];
const NOT_ACCEPTED = [404, 429];

async function deliver(event) {
    const config = getConfig();

    if (!config.enabled) {
        return { status: 'disabled' };
    }

    if (
        config.webhookUrl !==
        'https://auto.scsthub.com/webhook/activ-new-event' ||
        !config.webhookKey
    ) {
        return { status: 'configuration_error' };
    }

    try {
        const response = await fetch(config.webhookUrl, {
            method: 'POST',
            redirect: 'error',
            headers: {
                'Content-Type': 'application/json',
                'X-ACTIV-Webhook-Key': config.webhookKey
            },
            body: JSON.stringify({
                eventId: String(event._id),
                slug: event.slug,
                status: 'published'
            }),
            signal: AbortSignal.timeout(config.timeoutMs)
        });

        if (!response.ok) {
            return {
                status: NOT_ACCEPTED.includes(response.status)
                    ? 'retry'
                    : 'needs_review',
                httpStatus: response.status,
                reason: `webhook_http_${response.status}`
            };
        }

        return {
            status: 'submitted',
            httpStatus: response.status
        };

    } catch (error) {
        const code = error && error.cause && error.cause.code;

        if (NOT_CONNECTED.includes(code)) {
            return { status: 'retry', reason: 'webhook_unreachable' };
        }

        return {
            status: 'needs_review',
            reason: 'webhook_delivery_uncertain'
        };
    }
}

module.exports = { deliver };
