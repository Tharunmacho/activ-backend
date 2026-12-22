const { getConfig } = require('./socialMediaConfig');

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
                status: 'needs_review',
                httpStatus: response.status
            };
        }

        return {
            status: 'submitted',
            httpStatus: response.status
        };

    } catch (error) {
        return {
            status: 'needs_review',
            reason: 'webhook_delivery_uncertain'
        };
    }
}

module.exports = { deliver };
