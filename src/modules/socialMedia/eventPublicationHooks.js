const { isReady } = require('./activationReadiness');
const { hasCompletedBaseline } = require('./baselineState');
const { isPublicationTransition } = require('./eventEligibility');

function install(schema) {
    async function notify(doc) {
        if (!isReady() || !doc) return;

        try {
            if (!await hasCompletedBaseline()) return;
            const { enqueue } = require('./socialMediaQueue');
            await enqueue(
                doc.toObject ? doc.toObject() : doc
            );
        } catch (error) {
            const logger = require('../../config/logger');
            logger.warn('Social media queue insertion failed', {
                code: error.code || 'queue/unavailable'
            });
        }
    }

    // Capture creation state before Mongoose completes the save.
    schema.pre('save', function() {
        const wasNew = this.isNew === true;

        this.$locals.socialMediaWasNew = wasNew;

        // Never trust a publication marker supplied on creation.
        if (wasNew) {
            this.socialPublicationAt = undefined;

            if (
                isReady() &&
                isPublicationTransition(
                    null,
                    this.toObject(),
                    { isNew: true }
                )
            ) {
                this.socialPublicationAt = new Date();
            }
        } else if (this.isModified('socialPublicationAt')) {
            // Existing markers cannot be changed through document saves.
            throw new Error(
                'Social publication marker is internally managed'
            );
        } else if (this.status === 'draft') {
            this.socialPublicationAt = undefined;
        }
    });

    schema.post('save', async function(doc) {
        const wasNew = doc.$locals.socialMediaWasNew === true;

        delete doc.$locals.socialMediaWasNew;

        if (
            !isReady() ||
            !wasNew ||
            !doc.socialPublicationAt
        ) return;

        const current = doc.toObject ? doc.toObject() : doc;

        if (!isPublicationTransition(
            null,
            current,
            { isNew: true }
        )) return;

        await notify(current);
    });

    // Capture previous state only for explicit publication requests.
    schema.pre('findOneAndUpdate', async function() {
        this._socialMediaBefore = null;

        const update = this.getUpdate() || {};

        // Pipeline updates require separate publication safeguards.
        if (Array.isArray(update)) {
            throw new Error(
                'Event update pipelines are not supported'
            );
        }

        // Reject direct changes to the internal publication marker.
        const protectedField = key =>
            key === 'socialPublicationAt' ||
            key.startsWith('socialPublicationAt.');

        for (const [key, value] of Object.entries(update)) {
            if (protectedField(key)) {
                throw new Error(
                    'Social publication marker is internally managed'
                );
            }

            if (
                key.startsWith('$') &&
                value &&
                typeof value === 'object'
            ) {
                for (const [field, target] of Object.entries(value)) {
                    if (
                        protectedField(field) ||
                        (
                            key === '$rename' &&
                            typeof target === 'string' &&
                            protectedField(target)
                        )
                    ) {
                        throw new Error(
                            'Social publication marker is internally managed'
                        );
                    }
                }
            }
        }

        const fields = update.$set || update;

        // Invalidate publication evidence even when
        // social automation is disabled.
        if (fields.status === 'draft') {
            update.$unset = {
                ...(update.$unset || {}),
                socialPublicationAt: 1
            };

            this.setUpdate(update);
            return;
        }

        if (!isReady()) return;

        if (fields.status !== 'published') return;

        // Only the conditional draft publication path
        // may assign publication evidence.
        const filter = this.getQuery();

        const draftOnly =
            Array.isArray(filter.$and) &&
            filter.$and.some(condition =>
                condition.status === 'draft'
            );

        if (!draftOnly) return;

        const before = await this.model
            .findOne(filter)
            .lean();

        if (!before || before.status !== 'draft') return;

        // Apply concurrency protection to every
        // conditional draft publication.
        if (!before.updatedAt) {
            throw new Error(
                'Event publication requires an update timestamp'
            );
        }

        this.setQuery({
            $and: [
                filter,
                { updatedAt: before.updatedAt }
            ]
        });

        const candidate = {
            ...before,
            ...fields
        };

        if (isPublicationTransition(before, candidate)) {
            fields.socialPublicationAt = new Date();
            this._socialMediaBefore = before;
        } else {
            // An ineligible publication must not retain
            // evidence from an earlier publication.
            update.$unset = {
                ...(update.$unset || {}),
                socialPublicationAt: 1
            };
        }

        this.setUpdate(update);
    });

    schema.post('findOneAndUpdate', async function(doc) {
        const before = this._socialMediaBefore;

        delete this._socialMediaBefore;

        if (!isReady() || !doc || !before) return;

        try {
            const current = await this.model
                .findById(doc._id).lean();

            if (!current || !current.socialPublicationAt) return;

            if (!isPublicationTransition(
                before,
                current
            )) return;

            await notify(current);
        } catch (error) {
            const logger = require('../../config/logger');
            logger.warn('Social media event lookup failed', {
                code: error.code || 'lookup/unavailable'
            });
        }
    });
}

module.exports = { install };
