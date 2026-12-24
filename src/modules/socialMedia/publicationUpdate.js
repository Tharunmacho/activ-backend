const { isReady } = require('./activationReadiness');
const ApiError = require('../../core/utils/ApiError');

async function updateEvent(Event, filter, fields) {
    const options = {
        new: true,
        runValidators: true
    };

    if (
        !isReady() ||
        fields.status !== 'published'
    ) {
        return Event.findOneAndUpdate(
            filter,
            { $set: fields },
            options
        ).lean();
    }

    const maxAttempts = 3;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {

        // Only a currently draft event can complete
        // a conditional publication transition.
        const published = await Event.findOneAndUpdate(
            {
                $and: [
                    filter,
                    { status: 'draft' }
                ]
            },
            { $set: { ...fields } },
            options
        ).lean();

        if (published) return published;

        // Preserve ordinary updates to published events.
        const existing = await Event.findOneAndUpdate(
            {
                $and: [
                    filter,
                    { status: 'published' }
                ]
            },
            { $set: { ...fields } },
            options
        ).lean();

        if (existing) return existing;

        // Distinguish a missing event from a concurrent
        // modification of an existing event.
        const current = await Event.findOne(filter)
            .select('_id status')
            .lean();

        if (!current) return null;
    }

    const error = ApiError.conflict(
        'Concurrent event modification; please retry'
    );

    error.code = 'EVENT_PUBLICATION_CONFLICT';

    throw error;
}

module.exports = { updateEvent };
