// Facebook event posts, against a disposable loopback MongoDB and a fake n8n. Nothing leaves this machine.
const assert = require('node:assert/strict');
const path = require('node:path');
const { MongoMemoryServer } = require('mongodb-memory-server-core');
const mongoose = require('mongoose');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'local-facebook-test-only';
for (const key of Object.keys(process.env)) if (key.startsWith('ACTIV_N8N_')) delete process.env[key];
const HOUR = 3600000;
const URL_N8N = 'https://auto.scsthub.com/webhook/activ-new-event';
const calls = [];
let reply = () => ({ ok: true, status: 200 });
global.fetch = async (url, options) => { calls.push({ url, options, body: JSON.parse(options.body) }); return reply(); };
let mongod;

async function main() {
    mongod = await MongoMemoryServer.create({
        binary: { downloadDir: process.env.MONGOMS_DOWNLOAD_DIR || path.resolve(__dirname, '../node_modules/.cache/mongodb-memory-server') },
        instance: { ip: '127.0.0.1' },
    });
    const uri = mongod.getUri();
    assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\//, 'writes require the disposable loopback database');
    process.env.MONGODB_URI = uri;
    await mongoose.connect(uri, { autoIndex: false });

    const Event = require('../src/modules/events/event.model');
    const cms = require('../src/modules/cms/cms.service');
    const events = require('../src/modules/events/event.service');
    const Delivery = require('../src/modules/socialMedia/socialMediaDelivery.model');
    const { initializeBaseline } = require('../src/modules/socialMedia/initializeBaseline');
    const { collection } = require('../src/modules/socialMedia/baselineState');
    const { reconcile } = require('../src/modules/socialMedia/eventReconciliation');
    const { processBatch } = require('../src/modules/socialMedia/socialMediaWorker');
    require('../src/modules/events/eventChanges.service').announceChange = () => {};

    const admin = { email: 'admin@example.test', role: 'super_admin' };
    const soon = () => new Date(Date.now() + 72 * HOUR).toISOString();
    let n = 0;
    const create = (extra = {}) => cms.createEvent({ title: `Trade meet ${++n}`, startAt: soon(), status: 'published', channel: 'public', ...extra }, admin);
    const job = id => Delivery.findOne({ eventId: id }).lean();
    const work = async (times = 1) => { for (let i = 0; i < times; i++) await processBatch(); };

    // Switched off: the CMS behaves as before and nothing is recorded or sent.
    const old = await create();
    const oldDraft = await create({ status: 'draft' });
    await cms.updateEvent(String(old._id), { title: 'Old event, edited' });
    await reconcile(); await work();
    assert.equal(await Delivery.countDocuments(), 0);
    assert.equal((await Event.findById(old._id).lean()).socialPublicationAt, undefined);

    // Baseline: events that were already live are recorded as skipped.
    const activated = new Date(Date.now() - 1000).toISOString();
    process.env.ACTIV_N8N_ACTIVATED_AT = activated;
    await initializeBaseline();
    assert.equal((await job(old._id)).status, 'skipped');
    const native = mongoose.connection.getClient().db(Delivery.db.name).collection('social_media_activation');
    assert.equal(await native.countDocuments({ status: 'completed' }), 1, 'the baseline stays where the live server already keeps it');
    assert.equal(await collection().countDocuments(), 1);
    Object.assign(process.env, { ACTIV_N8N_RECOVERY_AT: activated, ACTIV_N8N_BASELINE_READY: 'true', ACTIV_N8N_ENABLED: 'true',
        ACTIV_N8N_WEBHOOK_URL: URL_N8N, ACTIV_N8N_WEBHOOK_KEY: 'test-only-key' });

    // 1. A new published event is posted once, with only its id and address.
    const fresh = await create();
    await work(3);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, URL_N8N);
    assert.equal(calls[0].options.headers['X-ACTIV-Webhook-Key'], 'test-only-key');
    assert.deepEqual(calls[0].body, { eventId: String(fresh._id), slug: fresh.slug, status: 'published' });
    assert.equal((await job(fresh._id)).status, 'submitted');

    // 2. Editing or republishing it never posts again.
    await cms.updateEvent(String(fresh._id), { title: 'Edited title', status: 'published' });
    assert.equal((await Event.findById(fresh._id).lean()).title, 'Edited title');
    await events.setStatus(String(fresh._id), 'draft', admin);
    await events.setStatus(String(fresh._id), 'published', admin);
    await reconcile(); await work(3);
    assert.equal(calls.length, 1, 'no repost');

    // 3. Draft to published posts, from both admin screens.
    const cmsDraft = await create({ status: 'draft' });
    const adminDraft = await create({ status: 'draft' });
    await reconcile(); await work(2);
    assert.equal(calls.length, 1, 'drafts are not posted');
    await cms.updateEvent(String(cmsDraft._id), { status: 'published' });
    await events.setStatus(String(adminDraft._id), 'published', admin);
    await work(3);
    assert.deepEqual(calls.slice(1).map(c => c.body.eventId).sort(), [cmsDraft._id, adminDraft._id].map(String).sort());

    // 4. A draft older than update timestamps can still be published.
    await Event.collection.updateOne({ _id: oldDraft._id }, { $unset: { updatedAt: 1 } });
    await events.setStatus(String(oldDraft._id), 'published', admin);
    await work(2);
    assert.equal(calls.length, 4);

    // 5. Past, members-only, paid, undated and archived events are not posted; old live events stay unposted when edited.
    const past = new Date(Date.now() - 72 * HOUR).toISOString();
    await create({ startAt: past, endAt: past });
    await create({ channel: 'members' });
    await create({ audience: 'paid' });
    await create({ startAt: '' });
    const archived = await create({ status: 'draft' });
    await cms.deleteEvent(String(archived._id), admin);
    await cms.updateEvent(String(old._id), { title: 'Old again', status: 'published' });
    await reconcile(); await work(5);
    assert.equal(calls.length, 4, 'ineligible events are never sent');

    // 6. Several saves at once still queue one post, and a lost queue entry is recovered.
    const raced = await create({ status: 'draft' });
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => events.setStatus(String(raced._id), 'published', admin)));
    assert.ok(results.some(r => r.status === 'fulfilled'));
    assert.equal((await Event.findById(raced._id).lean()).status, 'published');
    await Delivery.deleteOne({ eventId: raced._id });
    await reconcile(); await reconcile();
    assert.equal(await Delivery.countDocuments({ eventId: raced._id }), 1);
    await Promise.all([processBatch(), processBatch(), processBatch()]);
    assert.equal(calls.filter(c => c.body.eventId === String(raced._id)).length, 1);

    // 7. If n8n fails, the event is still published and is held for a person: it may have posted.
    reply = () => ({ ok: false, status: 503 });
    const refused = await create();
    await work(3);
    reply = () => { throw new Error('timeout'); };
    const timedOut = await create();
    await work(3);
    for (const event of [refused, timedOut]) {
        assert.equal((await job(event._id)).status, 'needs_review');
        assert.equal(calls.filter(c => c.body.eventId === String(event._id)).length, 1);
    }

    // 7b. A post that never reached n8n is retried later, then handed to a person after five attempts.
    const sent = event => calls.filter(c => c.body.eventId === String(event._id)).length;
    const due = event => Delivery.updateOne({ eventId: event._id }, { $set: { nextAttemptAt: new Date(0) } });
    reply = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
    const offline = await create();
    await work(3);
    assert.equal(sent(offline), 1, 'waits before trying again');
    assert.equal((await job(offline._id)).status, 'pending');
    assert.ok((await job(offline._id)).nextAttemptAt > new Date(Date.now() + 240000));
    reply = () => ({ ok: true, status: 200 });
    await due(offline); await work(3);
    assert.equal(sent(offline), 2);
    assert.equal((await job(offline._id)).status, 'submitted');
    reply = () => ({ ok: false, status: 404 });
    const missing = await create();
    for (let i = 0; i < 8; i++) { await due(missing); await work(); }
    assert.equal(sent(missing), 5);
    assert.equal((await job(missing._id)).status, 'needs_review');
    reply = () => ({ ok: true, status: 200 });

    // 7c. An event without a title is never posted.
    const untitled = await create({ title: '' });
    await reconcile(); await work(2);
    assert.equal(sent(untitled), 0);

    // 8. Clients cannot forge the internal marker.
    await assert.rejects(Event.findOneAndUpdate({ _id: old._id }, { $set: { socialPublicationAt: new Date() } }), /internally managed/);
    require('../src/config/dataLayout').assertAllModelsMapped();
    console.log('Facebook event post checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await mongoose.disconnect().catch(() => {});
    if (mongod) await mongod.stop();
    process.exit();
});
