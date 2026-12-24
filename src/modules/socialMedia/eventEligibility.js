const {
    isOnboardingContent
} = require('../events/onboardingVisibility');

const {
    isPastEvent
} = require('../events/eventLifecycle');

function isEligible(event, now = Date.now()) {
    if (!event || !event._id) return false;

    if (event.status !== 'published') return false;

    if (event.archivedAt || event.deletedAt) return false;

    if (event.bookingHistoryOnly) return false;

    if (event.audience !== 'all') return false;

    if (!isOnboardingContent(event)) return false;

    // Automatic social publishing requires a confirmed start date.
    if (!event.startAt) return false;

    const start = new Date(event.startAt).getTime();

    if (!Number.isFinite(start)) return false;

    if (isPastEvent(event, now)) return false;

    // The CMS allows an unfinished event; a public post needs its name.
    if (!String(event.title || '').trim()) return false;

    if (typeof event.slug !== 'string') return false;

    if (event.slug.length > 200) return false;

    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(event.slug)) {
        return false;
    }

    return true;
}

function becameEligible(before, after, now = Date.now()) {
    return isEligible(after, now) &&
        !isEligible(before, now);
}

// Require a confirmed creation or draft-to-published transition.
// An unknown previous state is not sufficient evidence.
function isPublicationTransition(
    before,
    after,
    { isNew = false, now = Date.now() } = {}
) {
    if (!isEligible(after, now)) return false;

    if (isNew === true) return before == null;

    if (!before || !before._id) return false;

    if (String(before._id) !== String(after._id)) {
        return false;
    }

    return before.status === 'draft';
}

module.exports = {
    isEligible,
    becameEligible,
    isPublicationTransition
};
