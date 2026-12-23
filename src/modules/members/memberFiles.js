const fs = require('fs').promises;
const path = require('path');
const mongoose = require('mongoose');
const layout = require('../../config/dataLayout');
const logger = require('../../config/logger');
const uploadStore = require('../../core/storage/uploadStore');

/**
 * The uploaded files that belong to ONE member, for account deletion.
 *
 * `collectOwned` runs before the rows are dropped; `removeOwned` runs after, so
 * its reference check only sees records that are staying. Several upload fields
 * accept a path typed by the client, so a stored path alone never proves the
 * file may go: a member-photo folder must end in this member's exact id, chat
 * files need the signed upload record, and anything a surviving record still
 * uses is kept. When the check itself cannot run, nothing is removed.
 */

const BUDGET_MS = 25000;
const LOCAL_URL = /^(?:https?:\/\/(?:[\w-]+\.)*activ\.org\.in(?::\d+)?)?\/uploads\/([^?#\s]+)(?:[?#]\S*)?$/i;
const CHAT_FILE = /^chat-(?:files|images|audio)\/[a-f\d-]{36}\/[\w-][\w.-]*$/i;

const raw = name => {
    const [area, table] = layout.MODELS[name];
    return mongoose.connection.getClient().db(layout.dbName(area)).collection(table);
};
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Plain path segments only: no dot-names, no `..`, nothing outside the folder. */
const cleanName = value => {
    const parts = String(value || '').split('/');
    return parts.length <= 4 && parts.every(part => /^[\w-][\w.-]*$/.test(part)) ? parts.join('/') : '';
};

/** The upload a stored URL names, when it can be this member's own; otherwise ''. */
const ownName = (url, id) => {
    const name = cleanName((LOCAL_URL.exec(String(url || '').trim()) || [])[1]);
    if (!name) return '';
    const parts = name.split('/');
    if (parts[0] === 'members') return parts.length > 2 && parts[1].endsWith(`-${id}`) ? name : '';
    // Flat names are how uploads were stored before each got its own folder.
    if (parts.length === 1) return path.extname(name) ? name : '';
    return ['media', 'business', 'products'].includes(parts[0]) ? name : '';
};

const walk = (value, visit) => {
    if (typeof value === 'string') return visit(value);
    if (Array.isArray(value)) return value.forEach(item => walk(item, visit));
    if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        Object.values(value).forEach(item => walk(item, visit));
    }
    return undefined;
};

async function collectOwned(member, owner, companyIds) {
    const id = String(member._id), names = new Set();
    const take = url => { const name = ownName(url, id); if (name) names.add(name); };
    walk(member, take);
    for (const [name, filter] of [
        ['Application', { userId: owner }], ['PersonalInfo1', { userId: owner }], ['BusinessInfo', { userId: owner }],
        ['MemberFinancialInfo', { memberId: owner }], ['MemberDeclaration', { $or: [{ userId: owner }, { memberId: owner }] }],
        ['PlatinumRequest', { memberId: owner }], ['Company', { userId: owner }],
        ['Product', { $or: [{ userId: owner }, { companyId: companyIds }] }],
    ]) walk(await raw(name).find(filter).toArray(), take);
    const sent = await raw('Message').find({ senderId: owner, 'attachment.storageName': { $type: 'string' } },
        { projection: { 'attachment.storageName': 1 } }).toArray();
    for (const row of sent) if (CHAT_FILE.test(row.attachment.storageName)) names.add(row.attachment.storageName);
    return [...names];
}

// Where another account, or a report, can point at an upload.
const REFERENCES = {
    MemberDetails: ['profilePhoto'],
    MemberAuth: ['profilePhoto'],
    Application: ['profilePhoto', 'data.personalDetails.profilePhoto', 'data.personal.profilePhoto', 'documents.url'],
    Company: ['logo', 'banner'],
    Product: ['imageUrl'],
    Message: ['attachmentUrl', 'attachment.storageName'],
    CmsContactMessage: ['reportedAttachment.storageName', 'message'],
};
// Editor-written content can mention a file anywhere, including inside HTML.
const CONTENT = Object.keys(layout.MODELS).filter(name => layout.MODELS[name][0] === 'website' && name !== 'CmsContactMessage')
    .concat('Event', 'Announcement', 'PublicNotice', 'ContentBroadcast', 'SuperAdmin', 'StateAdmin', 'DistrictAdmin', 'BlockAdmin');

async function stillReferenced(names, exceptIds) {
    const found = new Set();
    const note = text => names.forEach(name => { if (text.includes(name)) found.add(name); });
    for (let at = 0; at < names.length; at += 50) {
        const pattern = new RegExp(`(?:^|/)(?:${names.slice(at, at + 50).map(escape).join('|')})(?![\\w.-])`);
        for (const [model, fields] of Object.entries(REFERENCES)) {
            const filter = { $or: fields.map(field => ({ [field]: pattern })) };
            if (model === 'MemberDetails' || model === 'MemberAuth') filter._id = { $nin: exceptIds };
            const projection = Object.fromEntries(fields.map(field => [field, 1]));
            for await (const row of raw(model).find(filter, { projection })) note(JSON.stringify(row));
        }
    }
    for (const model of CONTENT) for await (const row of raw(model).find({})) note(JSON.stringify(row));
    return found;
}

/** Remove files nothing uses any more. Never throws; problems go in the log TEXT, because the log format prints nothing else. */
async function removeUnreferenced(candidates, exceptIds = []) {
    const names = [...new Set(candidates)].filter(name => cleanName(name) === name);
    if (!names.length) return { removed: [], failed: [] };
    const removed = [], failed = [];
    try {
        const used = await stillReferenced(names, exceptIds);
        const queue = names.filter(name => !used.has(name));
        const stopAt = Date.now() + BUDGET_MS;
        await Promise.all(Array.from({ length: 5 }, async() => {
            while (queue.length) {
                const name = queue.shift();
                (Date.now() < stopAt && await uploadStore.removeEverywhere(name) ? removed : failed).push(name);
            }
        }));
    } catch (error) {
        logger.error(`Uploads were kept: their references could not be checked (${error.message}): ${names.join(', ')}`);
        return { removed, failed: names.filter(name => !removed.includes(name)) };
    }
    if (failed.length) logger.error(`Some uploads could not be removed: ${failed.join(', ')}`);
    return { removed, failed };
}

/** After the member's rows are gone: their listed files and their own photo folder. */
async function removeOwned(memberId, authId, listed = []) {
    const id = String(memberId);
    const folder = await uploadStore.listMemberFiles(id).catch(error => {
        logger.error(`The photo folder of deleted member ${id} could not be listed: ${error.message}`);
        return [];
    });
    const result = await removeUnreferenced([...listed, ...folder], [memberId, authId].filter(Boolean));
    // Empty version folders carry the member's name. Only this member's folder.
    const root = path.join(uploadStore.UPLOADS_DIR, 'members');
    const own = (await fs.readdir(root).catch(() => [])).filter(name => name.endsWith(`-${id}`) && cleanName(name));
    for (const name of own) {
        for (const child of await fs.readdir(path.join(root, name)).catch(() => [])) await fs.rmdir(path.join(root, name, child)).catch(() => null);
        await fs.rmdir(path.join(root, name)).catch(() => null);
    }
    return result;
}

module.exports = { collectOwned, removeOwned, removeUnreferenced, ownName, CHAT_FILE };
