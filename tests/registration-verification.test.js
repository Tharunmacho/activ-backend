const assert = require('node:assert/strict');
const verification = require('../src/modules/auth/registrationVerification');
const layout = require('../src/config/dataLayout');
layout.assertAllModelsMapped();
const connection = layout.connectionFor('members');
const mailer = require('../src/core/utils/mailer');
const meta = require('../src/modules/notifications/metaCloud.service');
const axios = require('axios');
const Challenge = connection.model('RegistrationChallenge');
const Quota = connection.model('RegistrationDeliveryQuota');
let row, codes, blocked = false, failDelivery = false;

function matches(filter) {
    return row && Object.entries(filter).every(([key, value]) => {
        if (value?.$gt) return row[key] > value.$gt;
        if (value?.$lt) return row[key] < value.$lt;
        return row[key] === value;
    });
}

async function main() {
    process.env.ACTIV_REGISTRATION_OTP_TEMPLATE = 'fixture_auth';
    process.env.META_WABA_ID = '123';
    axios.get = async () => ({ data: { data: [{ name: 'fixture_auth', category: 'AUTHENTICATION', language: 'en_US', status: 'APPROVED' }] } });
    mailer.isConfigured = meta.isConfigured = () => true;
    mailer.send = async message => {
        assert.equal(message.privateRecipientOnly, true);
        codes.emailCode = message.text.match(/\d{6}/)[0]; return { sent: true };
    };
    axios.post = async (_url, message) => {
        const [body, button] = message.template.components;
        codes.phoneCode = body.parameters[0].text;
        assert.equal(codes.phoneCode, button.parameters[0].text);
        return { status: failDelivery ? 400 : 200, data: { messages: [{ id: 'fixture' }] } };
    };
    Quota.findOneAndUpdate = async () => { if (blocked) throw Object.assign(new Error(), { code: 11000 }); };
    Challenge.create = async value => { row = value; };
    Challenge.updateOne = async (filter, update) => {
        if (!matches(filter)) return { modifiedCount: 0 };
        Object.assign(row, update.$set);
        for (const key of Object.keys(update.$unset || {})) delete row[key];
        return { modifiedCount: 1 };
    };
    Challenge.findOneAndUpdate = filter => ({ lean: async () => {
        if (!matches(filter)) return null;
        row.attempts++; return { ...row };
    } });
    Challenge.deleteOne = async () => { row = null; };
    Challenge.findOneAndDelete = async filter => {
        if (!matches(filter)) return null;
        const previous = row; row = null; return previous;
    };
    const email = 'fixture@example.org', phone = '+919432786504';
    const start = async () => { codes = {}; return (await verification.start({ email, phone })).challengeId; };
    const id = await start();
    const { registrationProof } = await verification.verify(id, codes);
    await assert.rejects(verification.verify(id, codes), { statusCode: 400 });
    await assert.rejects(verification.consume({ registrationProof, email:'other@example.org', phoneNumber: phone }), { statusCode: 401 });
    await assert.rejects(verification.consume({ registrationProof, email, phoneNumber: '+919432786505' }), { statusCode: 401 });
    await verification.consume({ registrationProof, email, phoneNumber: phone });
    await assert.rejects(verification.consume({ registrationProof, email, phoneNumber: phone }), { statusCode: 401 });
    const invalid = await start();
    for (let i = 0; i < 5; i++) await assert.rejects(verification.verify(invalid, { ...codes, phoneCode: '000000' }), { statusCode: 400 });
    await assert.rejects(verification.verify(invalid, codes), { statusCode: 400 });
    const expired = await start(); row.expires = new Date(0);
    await assert.rejects(verification.verify(expired, codes), { statusCode: 400 });
    blocked = true; await assert.rejects(start(), { statusCode: 429 }); blocked = false;
    failDelivery = true; await assert.rejects(start(), { statusCode: 503 }); assert.equal(row, null);
    delete process.env.META_WABA_ID;
    await assert.rejects(start(), { statusCode: 503 });
    console.log('Verified signup mock checks passed.');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
