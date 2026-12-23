// Account self-deletion, blocking and reporting over real HTTP, against a disposable loopback MongoDB only.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server-core');
const express = require('express');
const request = require('supertest');
Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'review-safety', JWT_REFRESH_SECRET: 'review-safety-refresh', PUSH_ENABLED: 'false', NOTIFICATION_WORKER_ENABLED: 'false' });
let mongo;
const cleanup = []; // every file this test writes is under the git-ignored uploads folder
(async () => {
  mongo = await MongoMemoryServer.create({ binary: { downloadDir: process.env.MONGOMS_DIR || path.resolve(__dirname, '../node_modules/.cache/mongodb-memory-server') }, instance: { ip: '127.0.0.1' } });
  assert.match(mongo.getUri(), /^mongodb:\/\/127\.0\.0\.1:/);
  process.env.MONGODB_URI = mongo.getUri();
  await mongoose.connect(mongo.getUri());
  const Member = require('../src/modules/members/memberdetails.model');
  const Auth = require('../src/modules/auth/auth.model');
  const Identity = require('../src/modules/auth/oauthIdentity.model');
  const Order = require('../src/modules/payment/paymentorder.model');
  const { ContactMessage } = require('../src/modules/cms/cms.models');
  const authService = require('../src/modules/auth/auth.service');
  const service = require('../src/modules/messages/message.service');
  require('../src/modules/notifications/notification.service').safeCreate = async () => {};
  const app = express(); app.use(express.json());
  app.use('/auth', require('../src/modules/auth/auth.routes'));
  app.use('/messages', require('../src/modules/messages/message.routes'));
  app.use('/cms', require('../src/modules/cms/cms.routes'));
  app.use(require('../src/core/middleware/errorHandler').errorHandler);
  const people = {};
  for (const name of ['anna', 'bala', 'outsider', 'social', 'retry']) {
    const email = `${name}@example.test`;
    const member = await Member.create({ fullName: name, email, phoneNumber: '9123456780', role: 'member', state: 'Tamil Nadu', district: 'Chennai',
      memberType: 'business', membershipStatus: 'active', membershipType: 'annual', membershipExpiresAt: new Date(Date.now() + 86400000), isActive: true });
    const auth = await Auth.create({ email, password: 'Right-password-1!', passwordLoginEnabled: true });
    // The shape a Google-only signup leaves: no password at all.
    if (name === 'social') await Auth.collection.updateOne({ _id: auth._id }, { $set: { passwordLoginEnabled: false }, $unset: { password: '' } });
    if (name === 'social') await Identity.create({ provider: 'google', subject: 'social-subject', authId: auth._id });
    await Order.collection.insertOne({ memberId: member._id, orderType: 'membership', status: 'paid', orderId: `review-${name}`, planAudience: 'business', paidAt: new Date() });
    people[name] = { id: String(member._id), email, token: authService.generateTokens(member).accessToken };
  }
  const call = (who, method, url, body) => { const r = request(app)[method](url); if (who) r.set('Authorization', `Bearer ${people[who].token}`); return r.send(body || {}); };
  const { anna, bala, outsider } = people;
  const thread = await service.openWith(anna.id, bala.id);
  const bad = await service.send(thread.id, bala.id, 'Reported words');

  assert.equal((await call(null, 'post', `/messages/${thread.id}/block`)).status, 401);
  assert.equal((await call('outsider', 'post', `/messages/${thread.id}/block`)).status, 404);
  for (let i = 0; i < 2; i++) assert.equal((await call('anna', 'post', `/messages/${thread.id}/block`)).body.data.blockedByMe, true);
  assert.equal((await call('bala', 'post', `/messages/${thread.id}`, { body: 'still here' })).status, 403);
  assert.equal((await call('anna', 'post', `/messages/${thread.id}`, { body: 'hello' })).status, 403);
  assert.equal((await call('anna', 'get', `/messages/${thread.id}`)).body.data.conversation.blockedByMe, true);
  assert.equal((await call('anna', 'get', '/messages')).body.data.conversations[0].blockedByMe, true);
  assert.equal((await call('bala', 'get', `/messages/${thread.id}`)).body.data.conversation.blockedByMe, false, 'the blocked member is not told');
  assert.equal((await call('bala', 'delete', `/messages/${thread.id}/block`)).status, 200);
  assert.equal((await call('bala', 'post', `/messages/${thread.id}`, { body: 'x' })).status, 403, 'cannot lift the other side\'s block');
  assert.equal((await call('anna', 'delete', `/messages/${thread.id}/block`)).body.data.blockedByMe, false);
  assert.equal((await call('bala', 'post', `/messages/${thread.id}`, { body: 'x' })).status, 201);
  console.log('PASS block and unblock');

  const report = (who, body) => call(who, 'post', '/messages/report', body);
  assert.equal((await report(null, { memberId: bala.id, reason: 'spam' })).status, 401);
  assert.equal((await report('anna', { memberId: bala.id, reason: 'constructor' })).status, 400);
  assert.equal((await report('anna', { memberId: anna.id, reason: 'spam' })).status, 400);
  assert.equal((await report('outsider', { conversationId: thread.id, messageId: bad.id, reason: 'spam' })).status, 404);
  assert.equal((await report('bala', { conversationId: thread.id, messageId: bad.id, reason: 'spam' })).status, 404, 'own message');
  assert.equal(await ContactMessage.countDocuments(), 0);
  assert.equal((await report('anna', { conversationId: thread.id, messageId: bad.id, reason: 'harassment', details: 'please check' })).status, 201);
  assert.equal((await report('anna', { memberId: bala.id, reason: 'spam' })).status, 201);
  const row = await ContactMessage.findOne({ subject: /Harassment/ }).lean();
  assert.match(row.message, /Reported words/); assert.match(row.message, /bala@example\.test/); assert.match(row.message, /please check/);
  assert.equal(row.memberId, anna.id); assert.equal(row.status, 'new');
  console.log('PASS reporting reaches the reviewed inbox');

  const jwt = require('jsonwebtoken');
  const store = require('../src/core/storage/uploadStore');
  assert.equal(store.objectStore.isEnabled(), false, 'no real bucket');
  const put = async name => {
    const file = path.join(store.UPLOADS_DIR, name);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `bytes of ${name}`); cleanup.push(file);
    assert.equal(await store.persistFile(file), true);
    return name;
  };
  const kept = async name => [fs.existsSync(path.join(store.UPLOADS_DIR, name)), !!(await store.bucket().find({ filename: name }).toArray()).length];
  const attach = async (who, kind, file, mimeType) => {
    const id = randomUUID(), storageName = await put(`${kind === 'image' ? 'chat-images' : 'chat-files'}/${id}/${file}`);
    const receipt = { id, url: kind === 'image' ? `/uploads/${storageName}` : `/api/v1/messages/attachments/${id}`, name: file, mimeType, size: 10, kind, storageName };
    return { storageName, token: jwt.sign(receipt, process.env.JWT_SECRET, { subject: people[who].id, audience: 'activ-chat-upload', expiresIn: '1h' }) };
  };
  const staff = role => jwt.sign({ userId: String(new mongoose.Types.ObjectId()), role }, process.env.JWT_SECRET);
  const evidence = await attach('bala', 'file', 'evidence.pdf', 'application/pdf');
  const longest = await service.send(thread.id, bala.id, 'w'.repeat(4000), '', { token: evidence.token });
  assert.equal((await report('anna', { conversationId: thread.id, messageId: longest.id, reason: 'offensive', details: 'd'.repeat(1000) })).status, 201);
  const full = await ContactMessage.findOne({ subject: /offensive/ }).lean();
  assert(full.message.includes('d'.repeat(1000)) && full.message.includes('w'.repeat(4000)), 'nothing is cut');
  assert(full.message.indexOf('Details:') < full.message.indexOf('Reported message'), 'details come before the quote');
  assert.match(full.message, /\[attachment: evidence\.pdf \(application\/pdf\)\]/);
  const attachmentUrl = `/cms/contact-messages/${full._id}/attachment`;
  const open = (url, bearer) => { const r = request(app).get(url); if (bearer) r.set('Authorization', `Bearer ${bearer}`); return r; };
  assert.equal((await open(attachmentUrl)).status, 401);
  assert.equal((await open(attachmentUrl, anna.token)).status, 403);
  assert.equal((await open(attachmentUrl, staff('events_admin'))).status, 403);
  const opened = await open(attachmentUrl, staff('cms_admin')).buffer(true).parse((res, done) => { const b = []; res.on('data', c => b.push(c)); res.on('end', () => done(null, Buffer.concat(b))); });
  assert.equal(opened.status, 200); assert.equal(opened.body.toString(), `bytes of ${evidence.storageName}`);
  assert.match(opened.headers['content-disposition'], /attachment.*evidence\.pdf/);
  assert.equal((await open(`/cms/contact-messages/${row._id}/attachment`, staff('cms_admin'))).status, 404, 'a report without a file');
  const inbox = await open('/cms/contact-messages', staff('cms_admin'));
  const listedReport = inbox.body.data.messages.find(m => m._id === String(full._id));
  assert.deepEqual([listedReport.kind, listedReport.reportedAttachment], ['report', { name: 'evidence.pdf', mimeType: 'application/pdf', size: 10 }]);
  assert(!JSON.stringify(inbox.body).includes(evidence.storageName), 'the storage path is not sent');
  const forged = await request(app).post('/cms/contact-messages').send({ name: 'x', email: 'x@example.test', message: 'x', kind: 'report', reportedAttachment: { name: 'a', storageName: evidence.storageName } });
  assert.equal(forged.status, 201);
  assert.deepEqual([(await ContactMessage.findById(forged.body.data.id).lean()).kind, await ContactMessage.countDocuments({ reportedAttachment: { $exists: true } })], ['message', 1], 'the public form cannot point at a file');
  const Company = require('../src/modules/members/company.model'), before = await ContactMessage.countDocuments();
  const shop = await Company.create({ userId: bala.id, businessName: 'Bala Traders', businessType: 'Trader', location: 'Chennai', mobileNumber: '9123456780' });
  assert.equal((await report('anna', { companyId: String(shop._id), reason: 'offensive' })).status, 201);
  assert.equal((await report('bala', { companyId: String(shop._id), reason: 'spam' })).status, 400, 'own company');
  assert.equal((await report('anna', { companyId: anna.id, reason: 'spam' })).status, 404);
  const companyReport = await ContactMessage.findOne({ message: /Bala Traders/ }).lean();
  assert.match(companyReport.message, /Reported member: .*Reason: Hateful.*Reported: company page "Bala Traders"/s);
  assert.equal(await ContactMessage.countDocuments(), before + 1);
  await Promise.all([ContactMessage.deleteOne({ _id: companyReport._id }), Company.deleteOne({ _id: shop._id })]);
  console.log('PASS report wording and staff-only attachment');

  // ---- files: Anna's own go, everybody else's stay, however the path got into her rows
  const layout = require('../src/config/dataLayout');
  const raw = name => mongoose.connection.getClient().db(layout.dbName(layout.MODELS[name][0])).collection(layout.MODELS[name][1]);
  const oid = id => new mongoose.Types.ObjectId(id);
  const mine = {
    photo: await put(`members/anna-${anna.id}/${randomUUID()}/profile.jpg`), older: await put(`members/old-name-${anna.id}/${randomUUID()}/profile.jpg`),
    logo: await put(`business/${randomUUID()}/logo.png`), product: await put(`products/${randomUUID()}/item.png`), flat: await put(`product-img-${Date.now()}-${anna.id}.jpg`),
  };
  const variant = path.join(store.UPLOADS_DIR, '.variants', `${mine.photo.split('/').join('__')}.320.webp`);
  fs.mkdirSync(path.dirname(variant), { recursive: true }); fs.writeFileSync(variant, 'v'); cleanup.push(variant);
  const theirs = {
    photo: await put(`members/bala-${bala.id}/${randomUUID()}/profile.jpg`), old: await put(`members/bala-${bala.id}/${randomUUID()}/profile.jpg`),
    lookalike: await put(`members/anna-${anna.id}0/${randomUUID()}/profile.jpg`), logo: await put(`business/${randomUUID()}/logo.png`),
    banner: await put(`media/${randomUUID()}/banner.png`), document: await put(`documents/${randomUUID()}/agenda.pdf`),
  };
  const outside = path.join(store.UPLOADS_DIR, '..', `outside-${anna.id}.txt`); fs.writeFileSync(outside, 'x'); cleanup.push(outside);
  await raw('MemberDetails').updateOne({ _id: oid(anna.id) }, { $set: { profilePhoto: `/uploads/${mine.photo}` } });
  await raw('MemberDetails').updateOne({ _id: oid(bala.id) }, { $set: { profilePhoto: `/uploads/${theirs.photo}` } });
  await raw('Company').insertMany([
    { userId: anna.id, logo: `/uploads/${mine.logo}`, banner: `/uploads/${theirs.logo}` }, { userId: anna.id, logo: `/uploads/${theirs.old}`, banner: `/uploads/${theirs.banner}` },
    { userId: anna.id, logo: `/uploads/../outside-${anna.id}.txt`, banner: `/uploads/${theirs.document}` }, { userId: bala.id, logo: `https://api.activ.org.in/uploads/${theirs.logo}?w=320` },
  ]);
  await raw('Product').insertMany([{ userId: anna.id, imageUrl: `/uploads/${mine.product}` }, { userId: anna.id, imageUrl: `/uploads/${mine.flat}` }]);
  await raw('CmsHome').insertOne({ html: `<img src="/uploads/${theirs.banner}">` });
  const picture = await attach('anna', 'image', 'picture.png', 'image/png');
  await service.send(thread.id, anna.id, '', '', { token: picture.token });
  await raw('NotificationLog').insertOne({ user: oid(anna.id), recipient: anna.email, event: 'CUSTOM', channel: 'email' });

  const erase = (who, body) => call(who, 'delete', '/auth/account', body);
  assert.equal((await erase(null, { confirmation: 'DELETE' })).status, 401);
  assert.equal((await erase('anna', { password: 'Right-password-1!' })).status, 400);
  assert.equal((await erase('anna', { confirmation: 'DELETE' })).status, 400);
  assert.equal((await erase('anna', { confirmation: 'DELETE', password: 'wrong' })).status, 400);
  assert.equal((await erase('anna', { confirmation: 'DELETE', password: { $ne: '' } })).status, 400);
  assert(await Member.findById(anna.id), 'refused attempts change nothing');
  // A failure part-way: reported honestly, and Anna can still sign in and finish.
  const proto = Object.getPrototypeOf(raw('Application')), realDelete = proto.deleteMany; let failed = 0;
  proto.deleteMany = function (...args) {
    if (this.collectionName === layout.MODELS.PlatinumRequest[1] && !failed++) return Promise.reject(new Error('Simulated outage'));
    return realDelete.apply(this, args);
  };
  try {
    const partial = await erase('anna', { confirmation: 'DELETE', password: 'Right-password-1!' });
    assert.equal(partial.status, 500); assert.equal(partial.body.success, false); assert.match(partial.body.message, /try again/);
  } finally { proto.deleteMany = realDelete; }
  assert.equal(await raw('Company').countDocuments({ userId: anna.id }), 0, 'the rows naming her files are already gone');
  people.anna.token = (await authService.login(anna.email, 'Right-password-1!', { portal: 'member' })).tokens?.accessToken || anna.token;
  assert.equal((await erase('anna', { confirmation: 'DELETE', password: 'wrong' })).status, 400, 'the retry still needs the password');
  // A file that cannot be removed is logged, and never blocks the deletion.
  const realUnlink = fs.promises.unlink;
  fs.promises.unlink = async target => { if (String(target).endsWith(path.basename(mine.flat))) throw Object.assign(new Error('locked'), { code: 'EPERM' }); return realUnlink(target); };
  let finished;
  try { finished = await erase('anna', { confirmation: 'DELETE', password: 'Right-password-1!', userId: bala.id }); } finally { fs.promises.unlink = realUnlink; }
  assert.equal(finished.status, 200);
  assert.deepEqual(finished.body.data, { deleted: true });
  assert.equal(await Member.collection.findOne({ _id: new mongoose.Types.ObjectId(anna.id) }), null);
  assert.equal(await Auth.findOne({ email: anna.email }), null);
  assert(await Member.findById(bala.id), 'an id in the body is ignored');
  assert.deepEqual(await kept(mine.flat), [true, false], 'the locked disk copy is the only thing left');
  for (const name of ['photo', 'older', 'logo', 'product']) assert.deepEqual(await kept(mine[name]), [false, false], `own ${name} removed`);
  assert.deepEqual(await kept(picture.storageName), [false, false], 'own chat picture removed');
  assert.equal(fs.existsSync(variant), false); assert.equal(fs.existsSync(path.join(store.UPLOADS_DIR, 'members', `anna-${anna.id}`)), false);
  for (const [name, file] of Object.entries(theirs)) assert.deepEqual(await kept(file), [true, true], `other ${name} kept`);
  assert(fs.existsSync(outside), 'nothing outside uploads is touched');
  assert.equal(await raw('NotificationLog').countDocuments({ user: oid(anna.id) }), 0);
  assert.equal(await ContactMessage.countDocuments({ kind: 'report', memberId: anna.id }), 3, 'her reports are kept');
  // Bala leaves as well: the reported file stays until staff delete the report.
  assert.equal((await erase('bala', { confirmation: 'DELETE', password: 'Right-password-1!' })).status, 200);
  assert.deepEqual(await kept(evidence.storageName), [true, true]);
  assert.equal((await open(attachmentUrl, staff('super_admin'))).status, 200, 'evidence outlives both accounts');
  assert.equal((await request(app).delete(`/cms/contact-messages/${full._id}`).set('Authorization', `Bearer ${staff('cms_admin')}`)).status, 200);
  assert.deepEqual(await kept(evidence.storageName), [false, false]);
  // When references cannot be checked, files are kept and the account still goes.
  const unsure = await put(`members/retry-${people.retry.id}/${randomUUID()}/profile.jpg`), realFind = proto.find;
  proto.find = function (...args) { if (this.collectionName === layout.MODELS.CmsHome[1]) throw new Error('Simulated read outage'); return realFind.apply(this, args); };
  try { assert.equal((await erase('retry', { confirmation: 'DELETE', password: 'Right-password-1!' })).status, 200); } finally { proto.find = realFind; }
  assert.deepEqual(await kept(unsure), [true, true]);
  console.log('PASS retry after failure, own files removed, other files kept');
  assert.equal((await call('anna', 'get', '/messages')).status, 401, 'the old session is dead');
  assert.equal((await erase('social', { confirmation: 'delete' })).status, 200, 'social-only needs no password');
  assert(await Member.findById(outsider.id));
  const adminToken = require('jsonwebtoken').sign({ userId: String(new mongoose.Types.ObjectId()), role: 'super_admin' }, process.env.JWT_SECRET);
  const admin = await request(app).delete('/auth/account').set('Authorization', `Bearer ${adminToken}`).send({ confirmation: 'DELETE' });
  assert([401, 403].includes(admin.status), 'administrators cannot use it');
  console.log('PASS account self-deletion');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { for (const file of cleanup) { fs.rmSync(file, { force: true }); for (let dir = path.dirname(file), n = 0; n < 2 && dir.includes(`uploads${path.sep}`); dir = path.dirname(dir), n++) try { fs.rmdirSync(dir); } catch { break; } } await mongoose.disconnect(); if (mongo) await mongo.stop(); process.exit(process.exitCode || 0); });
