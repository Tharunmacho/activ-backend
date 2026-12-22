const mongoose = require('mongoose');
const dataLayout = require('../../config/dataLayout');

const schema = new mongoose.Schema({
    eventId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    eventSlug: {
        type: String,
        required: true
    },
    destination: {
        type: String,
        required: true
    },
    status: {
        type: String,
        enum: [
            'pending',
            'processing',
            'submitted',
            'completed',
            'failed',
            'needs_review',
            'skipped'
        ],
        default: 'pending'
    },
    attempts: {
        type: Number,
        default: 0
    },
    nextAttemptAt: {
        type: Date,
        default: Date.now
    },
    leaseUntil: {
        type: Date,
        default: null
    },
    worker: {
        type: String,
        default: ''
    },
    externalPostId: {
        type: String,
        default: ''
    },
    deliveredAt: {
        type: Date,
        default: null
    },
    lastError: {
        type: String,
        default: ''
    }
}, { timestamps: true });

schema.index(
    { eventId: 1, destination: 1 },
    { unique: true }
);

schema.index({
    status: 1,
    nextAttemptAt: 1,
    leaseUntil: 1
});

module.exports = dataLayout.model(
    'SocialMediaDelivery',
    schema
);
