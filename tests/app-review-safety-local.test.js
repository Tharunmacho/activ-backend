// Account self-deletion, blocking and reporting over real HTTP, against a disposable loopback MongoDB only.
const assert = require('node:assert/strict');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server-core');
const express = require('express');
const request = require('supertest');
Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'review-safety', JWT_REFRESH_SECRET: 'review-safety-refresh', PUSH_ENABLED: 'false', NOTIFICATION_WORKER_ENABLED: 'false' });
let mongo;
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
  app.use(require('../src/core/middleware/errorHandler').errorHandler);
  const people = {};
  for (const name of ['anna', 'bala', 'outsider', 'social']) {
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

  const erase = (who, body) => call(who, 'delete', '/auth/account', body);
  assert.equal((await erase(null, { confirmation: 'DELETE' })).status, 401);
  assert.equal((await erase('anna', { password: 'Right-password-1!' })).status, 400);
  assert.equal((await erase('anna', { confirmation: 'DELETE' })).status, 400);
  assert.equal((await erase('anna', { confirmation: 'DELETE', password: 'wrong' })).status, 400);
  assert.equal((await erase('anna', { confirmation: 'DELETE', password: { $ne: '' } })).status, 400);
  assert(await Member.findById(anna.id), 'refused attempts change nothing');
  assert.equal((await erase('anna', { confirmation: 'DELETE', password: 'Right-password-1!', userId: bala.id })).status, 200);
  assert.equal(await Member.collection.findOne({ _id: new mongoose.Types.ObjectId(anna.id) }), null);
  assert.equal(await Auth.findOne({ email: anna.email }), null);
  assert(await Member.findById(bala.id), 'an id in the body is ignored');
  assert.equal((await call('anna', 'get', '/messages')).status, 401, 'the old session is dead');
  assert.equal((await erase('social', { confirmation: 'delete' })).status, 200, 'social-only needs no password');
  assert(await Member.findById(outsider.id));
  const adminToken = require('jsonwebtoken').sign({ userId: String(new mongoose.Types.ObjectId()), role: 'super_admin' }, process.env.JWT_SECRET);
  const admin = await request(app).delete('/auth/account').set('Authorization', `Bearer ${adminToken}`).send({ confirmation: 'DELETE' });
  assert([401, 403].includes(admin.status), 'administrators cannot use it');
  console.log('PASS account self-deletion');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); process.exit(process.exitCode || 0); });
