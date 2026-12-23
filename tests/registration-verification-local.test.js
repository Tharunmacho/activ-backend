const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server-core');
const express = require('express');
const request = require('supertest');
const path = require('node:path');

Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'signup-fixture-not-for-production',
    JWT_REFRESH_SECRET: 'signup-refresh-fixture-not-for-production', META_WABA_ID: '12345' });

let mongo;
async function main() {
    mongo = await MongoMemoryServer.create({ binary: {
        downloadDir: path.join(require.resolve('mongodb-memory-server-core'), '../../../.cache/mongodb-memory-server'),
    }, instance: { ip: '127.0.0.1' } });
    const uri = mongo.getUri();
    assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
    process.env.MONGODB_URI = uri;
    await mongoose.connect(uri);

    const mailer = require('../src/core/utils/mailer');
    const meta = require('../src/modules/notifications/metaCloud.service');
    const axios = require('axios');
    let deliveries = 0;
    const mail = new Map();
    const whatsApp = new Map();
    mailer.isConfigured = meta.isConfigured = () => true;
    mailer.send = async ({ to, text, privateRecipientOnly }) => {
        assert.equal(privateRecipientOnly, true);
        deliveries++;
        mail.set(to, text.match(/\b\d{6}\b/)[0]);
        return { sent: true };
    };
    axios.get = async () => ({ data: { data: [{
        name: 'activ_registration_verification', language: 'en_US', category: 'AUTHENTICATION', status: 'APPROVED',
    }] } });
    axios.post = async (_url, data) => {
        deliveries++;
        whatsApp.set(data.to, data.template.components[0].parameters[0].text);
        return { status: 200, data: { messages: [{ id: 'fixture-message' }] } };
    };
    require('../src/modules/notifications/notification.service').dispatchInBackground = async () => {};
    require('../src/modules/regions/region.service').validateRegion = async () => ({ ok: true });
    const Member = require('../src/modules/members/memberdetails.model');
    const Auth = require('../src/modules/auth/auth.model');
    const dataLayout = require('../src/config/dataLayout');
    const app = express();
    app.use(express.json());
    app.use('/auth', require('../src/modules/auth/auth.routes'));
    app.use(require('../src/core/middleware/errorHandler').errorHandler);
    const client = request(app);
    const payload = (email, phoneNumber) => ({
        email, phoneNumber, whatsappNumber: phoneNumber, fullName: 'Registration Fixture',
        password: 'fixture-password-123', state: 'Tamil Nadu', district: 'Chennai',
    });
    const challenge = async (email, phone) => {
        const res = await client.post('/auth/registration/challenges').send({ email, phone }).expect(201);
        return '/auth/registration/challenges/' + res.body.data.challengeId + '/verify';
    };
    const proof = async (url, email, phone) => {
        const res = await client.post(url).send({ emailCode: mail.get(email), phoneCode: whatsApp.get(phone) }).expect(200);
        return res.body.data.registrationProof;
    };
    const first = payload('first@example.test', '9876432015');
    for (const route of ['/auth/register', '/auth/register/verified']) {
        await client.post(route).send(first).expect(401);
    }
    assert.equal(await Auth.countDocuments(), 0);
    const firstUrl = await challenge(first.email, '+919876432015');
    await client.post(firstUrl).send({ emailCode: mail.get(first.email), phoneCode: '000000' }).expect(400);
    await client.post(firstUrl).send({ emailCode: '000000', phoneCode: whatsApp.get('919876432015') }).expect(400);
    const firstProof = await proof(firstUrl, first.email, '919876432015');
    const quota = dataLayout.nativeDb('members').collection(dataLayout.MODELS.RegistrationDeliveryQuota[1]);
    await quota.updateMany({}, { $set: { nextSend: new Date(0) } });
    const duplicatePhone = payload('other@example.test', '+91 98764 32015');
    const secondUrl = await challenge(duplicatePhone.email, duplicatePhone.phoneNumber);
    const otherProof = await proof(secondUrl, duplicatePhone.email, '919876432015');

    const sameEmail = payload(first.email, '9876432016');
    const thirdUrl = await challenge(sameEmail.email, sameEmail.phoneNumber);
    const duplicateEmailProof = await proof(thirdUrl, sameEmail.email, '919876432016');

    await client.post('/auth/register/verified').send({ ...first, email: 'changed@example.test', registrationProof: firstProof }).expect(401);
    await client.post('/auth/register/verified').send({ ...first, phoneNumber: '9876432016', registrationProof: firstProof }).expect(401);
    await client.post('/auth/register/verified').send({ ...first, registrationProof: firstProof }).expect(201);
    await client.post('/auth/register').send({ ...first, registrationProof: firstProof }).expect(401);

    const sent = deliveries;
    await client.post('/auth/registration/challenges').send({ email: duplicatePhone.email, phone: duplicatePhone.phoneNumber })
        .expect(409).expect(res => assert.match(res.body.message, /mobile number already registered/i));
    await client.post('/auth/registration/challenges').send({ email: sameEmail.email.toUpperCase(), phone: sameEmail.phoneNumber })
        .expect(409).expect(res => assert.match(res.body.message, /email already registered/i));
    assert.equal(deliveries, sent);
    await client.post('/auth/register').send({ ...duplicatePhone, registrationProof: otherProof })
        .expect(409).expect(res => assert.match(res.body.message, /mobile number already registered/i));
    await client.post('/auth/register/verified').send({ ...sameEmail, email: first.email.toUpperCase(), registrationProof: duplicateEmailProof })
        .expect(409).expect(res => assert.match(res.body.message, /email already registered/i));
    await client.post('/auth/check-availability').send({ email: first.email.toUpperCase(), phoneNumber: duplicatePhone.phoneNumber })
        .expect(200).expect(res => assert.deepEqual(res.body.data, { email: true, phoneNumber: true }));

    const contender = payload('race-a@example.test', '9876432017');
    const raceA = await challenge(contender.email, contender.phoneNumber);
    const raceAProof = await proof(raceA, contender.email, '919876432017');
    await quota.updateMany({}, { $set: { nextSend: new Date(0) } });
    const raceB = await challenge('race-b@example.test', '+919876432017');
    const raceBProof = await proof(raceB, 'race-b@example.test', '919876432017');
    const responses = await Promise.all([
        client.post('/auth/register/verified').send({ ...contender, registrationProof: raceAProof }),
        client.post('/auth/register/verified').send({ ...contender, email: 'race-b@example.test', phoneNumber: '+919876432017', registrationProof: raceBProof }),
    ]);
    assert.deepEqual(responses.map(r => r.status).sort(), [201, 409]);
    assert.equal(await Member.countDocuments({ phoneNumber: contender.phoneNumber }), 1);
    assert.equal(await Auth.countDocuments(), 2);
    console.log('PASS: required OTPs on both routes, contact binding, single-use proof, email and normalized mobile conflicts, concurrent duplicate prevention.');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    await mongoose.disconnect(); if (mongo) await mongo.stop();
    process.exit(process.exitCode || 0);
});
