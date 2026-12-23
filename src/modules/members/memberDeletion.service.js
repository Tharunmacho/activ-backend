const mongoose = require('mongoose');
const Member = require('./memberdetails.model');
const Auth = require('../auth/auth.model');
const ApiError = require('../../core/utils/ApiError');
const layout = require('../../config/dataLayout');
const logger = require('../../config/logger');
const cache = require('../../core/cache/cacheClient');
const { CACHE_KEYS } = require('../../core/cache/cacheKeys');
const { invalidateMemberContext } = require('../common/memberContext');

const memberRoles = { $nin: ['super_admin', 'state_admin', 'district_admin', 'block_admin', 'cms_admin', 'events_admin', 'admin'] };
const collection = name => {
    const [area, table] = layout.MODELS[name];
    return mongoose.connection.getClient().db(layout.dbName(area)).collection(table);
};
const validId = value => {
    if (!mongoose.isValidObjectId(value)) throw ApiError.badRequest('Invalid member reference.');
    return new mongoose.Types.ObjectId(String(value));
};

/** Called only after authorization, or to finish an already-authorized deletion.
 * The profile holds its unique email until every dependent write succeeds.
 * A partial failure is retryable and never reported as a completed deletion.
 * The final operation physically deletes the profile; no archive copy is made.
 *
 * `actor.self` is the member deleting their own account. Their profile is NOT
 * locked first: a lock would refuse their session and their sign-in, so a
 * failure part-way would leave them unable to finish what they asked for.
 */
async function purgeMember(id, actor = {}) {
    const _id = validId(id);
    let member = await Member.collection.findOne({ _id, role: memberRoles });
    if (!member) {
        if (await Member.collection.findOne({ _id }, { projection: { _id: 1 } })) {
            throw ApiError.forbidden('Administrator accounts cannot be deleted from membership records.');
        }
        await invalidateMemberContext(String(_id));
        await cache.del(CACHE_KEYS.USER(String(_id)));
        await cache.delPattern(CACHE_KEYS.PATTERNS.APPLICATION);
        await cache.delPattern(CACHE_KEYS.PATTERNS.ADMIN_DASHBOARD);
        return { id: String(_id), deleted: true, removed: {} };
    }
    if (member.deletionAuthId === undefined) {
        const credential = await Auth.findOne({ email: member.email }).select('_id').lean();
        await Member.collection.updateOne({ _id, email: member.email, role: memberRoles, deletionAuthId: { $exists: false } }, {
            $set: actor.self ? { deletionAuthId: credential?._id || null } : { deletionAuthId: credential?._id || null, deletedAt: member.deletedAt || new Date(),
                deletedBy: String(actor.userId || actor.id || actor._id || member.deletedBy || ''),
                isActive: false, membershipStatus: 'cancelled' }
        });
        // Never delete credentials using an email lookup after this point: a
        // concurrent retry could otherwise remove a fresh registration's login.
        member = await Member.collection.findOne({ _id, role: memberRoles });
        if (!member) return { id: String(_id), deleted: true, removed: {} };
    } else if (!actor.self) {
        await Member.collection.updateOne({ _id }, { $set: { deletedAt: member.deletedAt || new Date(), isActive: false, membershipStatus: 'cancelled' } });
    }
    await invalidateMemberContext(String(_id));
    await cache.del(CACHE_KEYS.USER(String(_id)));
    const strings = [...new Set([_id, member.deletionAuthId].filter(Boolean).map(String))];
    const owner = { $in: [...strings, ...strings.filter(value => mongoose.isValidObjectId(value)).map(value => new mongoose.Types.ObjectId(value))] };
    // Keep only the counter/ID reservation, never a member archive. Issued IDs
    // must not be reassigned to a different person later.
    const numbers = require('./memberNumber');
    for (const number of new Set([member.membershipNumber, ...(member.legacyMembershipNumbers || [])].filter(Boolean))) {
        await numbers.reserveMembershipNumber(member, number);
    }
    const companies = await collection('Company').find({ userId: owner }, { projection: { _id: 1 } }).toArray();
    const companyIds = { $in: companies.map(row => row._id) };
    // Remembered on the profile, which goes last, so a retry after some rows are
    // gone still knows every file. Deliberately not a schema path: nothing a
    // profile update sends may ever add to this list.
    const files = require('./memberFiles');
    const owned = await files.collectOwned(member, owner, companyIds);
    if (owned.length) await Member.collection.updateOne({ _id }, { $addToSet: { deletionFiles: { $each: owned } } });
    const removed = {};
    const drop = async (name, filter) => { removed[name] = (removed[name] || 0) + (await collection(name).deleteMany(filter)).deletedCount; };
    const dropContact = async () => {
        const conversations = await collection('Conversation').find({ participants: owner }, { projection: { _id: 1 } }).toArray();
        await drop('Message', { $or: [{ conversationId: { $in: conversations.map(row => row._id) } }, { senderId: owner }] });
        await drop('Conversation', { participants: owner });
        await drop('PushDevice', { user: owner });
        await drop('Notification', { user: owner });
        await drop('NotificationLog', { $or: [{ user: owner }, { 'data.memberId': owner }, { 'data.userId': owner }, { 'data.member._id': owner }] });
        await drop('LifecycleOutbox', { $or: [{ 'recipient.id': owner }, { 'recipient.id._id': owner }] });
    };
    // Dependency-first writes work on standalone MongoDB too. Any failure
    // propagates, leaving the locked root available for a safe retry.
    await dropContact();
    await drop('Connection', { $or: [{ senderId: owner }, { recipientId: owner }] });
    await drop('TrustedCompany', { $or: [{ userId: owner }, { companyId: companyIds }] });
    await drop('StockMovement', { $or: [{ userId: owner }, { companyId: companyIds }] });
    await drop('Product', { $or: [{ userId: owner }, { companyId: companyIds }] });
    await drop('Company', { userId: owner });
    await drop('Engagement', { $or: [{ ownerId: owner }, { viewerId: owner }, { targetId: owner }] });
    await drop('BusinessInfo', { userId: owner });
    await drop('MemberFinancialInfo', { memberId: owner });
    await drop('MemberDeclaration', { $or: [{ userId: owner }, { memberId: owner }] });
    await drop('PersonalInfo1', { userId: owner });
    await drop('Application', { userId: owner });
    await drop('PlatinumRequest', { memberId: owner });
    await drop('Activity', { memberId: owner });
    // Enquiries sent while signed in. Abuse reports stay: moderation needs them.
    // Reports filed before `kind` existed are known by their subject.
    await drop('CmsContactMessage', { memberId: { $in: strings }, kind: { $ne: 'report' },
        $nor: [{ source: 'member_dashboard', subject: /^Content report: / }] });
    await drop('PaymentOrder', { memberId: owner, orderType: { $in: ['membership', 'company_listing', null] } });
    // Event, booking and donation history keep their existing behavior.
    // Never throws: a file that cannot be removed is logged, not a failed deletion.
    const listed = await Member.collection.findOne({ _id }, { projection: { deletionFiles: 1 } });
    await files.removeOwned(_id, member.deletionAuthId, [...new Set([...owned, ...(listed?.deletionFiles || [])])]);
    if (member.deletionAuthId) {
        const authId = new mongoose.Types.ObjectId(String(member.deletionAuthId));
        const identities = await collection('OAuthIdentity').find({ authId }, { projection: { provider: 1, subject: 1 } }).toArray();
        // Keep the captured credential ID, never a live email lookup. Expire
        // pending sign-ins before removing their links so a partial purge can
        // retry safely and old callbacks cannot recreate this deleted account.
        if (identities.length) await drop('OAuthFlow', { $or: identities.map(row => ({ provider: row.provider, subject: row.subject })) });
        await drop('OAuthIdentity', { authId });
        await drop('MemberAuth', { _id: authId });
    }
    removed.MemberDetails = (await Member.collection.deleteOne({ _id, role: memberRoles })).deletedCount;
    // An unlocked profile could still be written to while the above ran.
    if (actor.self) await dropContact().catch(error => logger.error(`Late rows of deleted member ${_id} may remain: ${error.message}`));
    await invalidateMemberContext(String(_id));
    await cache.del(CACHE_KEYS.USER(String(_id)));
    await cache.delPattern(CACHE_KEYS.PATTERNS.APPLICATION);
    await cache.delPattern(CACHE_KEYS.PATTERNS.ADMIN_DASHBOARD);
    return { id: String(_id), deleted: true, removed };
}
async function remove(id, actor) {
    if (actor?.role !== 'super_admin') throw ApiError.forbidden('Only the Super Admin can delete a membership account.');
    return purgeMember(id, actor);
}
/**
 * A member deleting their OWN account from the app. The id comes from their
 * token. The typed word is always required; the password is too whenever the
 * account is known to have one (a social-only member has nothing to enter).
 */
async function removeOwn(id, { confirmation, password } = {}) {
    if (String(confirmation || '').trim().toUpperCase() !== 'DELETE') throw ApiError.badRequest('Type DELETE to confirm.');
    const member = await Member.collection.findOne({ _id: validId(id), role: memberRoles });
    if (!member) throw ApiError.forbidden('Only a member account can be deleted here.');
    const capabilities = require('../auth/accountCapabilities');
    if ((await capabilities.forMemberEmail(member.email)).passwordStatus === 'set') {
        const credential = await Auth.findOne({ email: member.email }).select('+password');
        if (!password || !credential || !(await credential.comparePassword(String(password)))) {
            throw ApiError.badRequest('Your password is incorrect. Your account has not been deleted.');
        }
    }
    try {
        const { deleted } = await purgeMember(id, { userId: id, self: true });
        return { deleted };
    } catch (error) {
        logger.error(`Member ${id} could not finish deleting their account: ${error.message}`);
        throw ApiError.internal('Your account could not be fully deleted. Some of your data may already be removed. Please try again to finish.');
    }
}
async function releaseArchivedEmail(email) {
    const archived = await Member.collection.findOne({ email, deletedAt: { $ne: null }, role: memberRoles });
    if (archived) await purgeMember(archived._id);
}
module.exports = { remove, removeOwn, purgeMember, releaseArchivedEmail };
