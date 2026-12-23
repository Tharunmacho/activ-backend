const crypto = require('node:crypto');
const mongoose = require('mongoose');
const Joi = require('joi');
const axios = require('axios');
const config = require('../../config');
const ApiError = require('../../core/utils/ApiError');
const mailer = require('../../core/utils/mailer');
const meta = require('../notifications/metaCloud.service');
const { validateMobile } = require('../common/phoneNumber');
const { registrationContactAvailability } = require('./registrationContacts');

const challengeSchema = new mongoose.Schema({
    _id: String, email: String, phone: String, emailDigest: String, phoneDigest: String,
    attempts: Number, state: String, proofDigest: String, expires: { type: Date, expires: 0 }
});
const quotaSchema = new mongoose.Schema({
    _id: String, count: Number, reservation: String, nextSend: Date, expires: { type: Date, expires: 0 }
});
const layout = require('../../config/dataLayout');
const Challenge = layout.model('RegistrationChallenge', challengeSchema);
const Quota = layout.model('RegistrationDeliveryQuota', quotaSchema);
const tenMinutes = 600000;
const emailRule = Joi.string().email({ tlds: { allow: false } }).max(254);
const digest = (...parts) => crypto.createHmac('sha256', config.jwt.secret).update(parts.join('\n')).digest('hex');
const invalid = () => ApiError.badRequest('Verification codes are invalid or expired. Request new codes if necessary.');
const unavailable = () => new ApiError(503, 'Signup verification is currently unavailable.');
const throttled = () => new ApiError(429, 'Please wait before requesting more verification codes.');

function contacts(email, phone) {
    const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const mobile = validateMobile(typeof phone === 'string' ? phone : '');
    if (emailRule.validate(normalized).error || !mobile.ok) throw ApiError.badRequest('Enter a valid email and mobile number.');
    return { email: normalized, phone: mobile.e164 };
}

const templateName = () => process.env.ACTIV_REGISTRATION_OTP_TEMPLATE || 'activ_registration_verification';
const templateLanguage = () => process.env.ACTIV_REGISTRATION_OTP_LANGUAGE || 'en_US';
let approvalCheck;
let nextCheck = 0;

async function available() {
    const waba = process.env.META_WABA_ID;
    if (!mailer.isConfigured() || !meta.isConfigured() || !/^\d+$/.test(waba || '') ||
        !/^[a-z0-9_]{1,128}$/.test(templateName())) return false;
    if (!approvalCheck || Date.now() >= nextCheck) {
        nextCheck = Date.now() + 60000;
        const { baseUrl, apiVersion, accessToken } = config.metaCloud;
        approvalCheck = axios.get(baseUrl + '/' + apiVersion + '/' + waba + '/message_templates', {
            headers: { Authorization: 'Bearer ' + accessToken },
            params: { name: templateName(), fields: 'name,status,category,language' }, timeout: 5000
        }).then(({ data }) => Array.isArray(data?.data) && data.data.some(template =>
            template.name === templateName() && template.language === templateLanguage() &&
            template.category === 'AUTHENTICATION' && template.status === 'APPROVED'
        )).catch(() => false);
    }
    return approvalCheck;
}

async function reserve(recipient) {
    const now = new Date();
    const key = digest('signup-quota', recipient);
    // Atomic cooldown and hourly cap per destination, including simultaneous requests.
    const reservation = crypto.randomUUID();
    const expired = { $lte: ['$expires', now] };
    try {
        await Quota.findOneAndUpdate({ _id: key, $or: [
            { expires: { $lte: now } }, { count: { $lt: 5 }, nextSend: { $lte: now } }
        ] }, [{ $set: {
            count: { $cond: [{ $or: [expired, { $eq: [{ $type: '$count' }, 'missing'] }] }, 1, { $add: ['$count', 1] }] },
            reservation, nextSend: new Date(+now + 60000),
            expires: { $cond: [{ $or: [expired, { $eq: [{ $type: '$expires' }, 'missing'] }] }, new Date(+now + 3600000), '$expires'] }
        } }], { upsert: true, updatePipeline: true });
        return { _id: key, reservation };
    } catch (e) {
        if (e.code === 11000) throw throttled();
        throw e;
    }
}

async function sendWhatsApp(phone, code) {
    const { baseUrl, apiVersion, phoneNumberId, accessToken, timeoutMs } = config.metaCloud;
    const param = { type: 'text', text: code };
    const response = await axios.post(baseUrl + '/' + apiVersion + '/' + phoneNumberId + '/messages', {
        messaging_product: 'whatsapp', to: phone, type: 'template',
        template: { name: templateName(),
            language: { code: templateLanguage() },
            components: [{ type: 'body', parameters: [param] },
                { type: 'button', sub_type: 'url', index: '0', parameters: [param] }] }
    }, { headers: { Authorization: 'Bearer ' + accessToken }, timeout: timeoutMs, validateStatus: () => true });
    return response.status >= 200 && response.status < 300 && Boolean(response.data?.messages?.[0]?.id);
}

async function start(body) {
    if (!await available()) throw unavailable();
    const target = contacts(body.email, body.phone);
    const taken = await registrationContactAvailability(target.email, body.phone);
    if (taken.email) throw ApiError.conflict('Email already registered. Please sign in instead.');
    if (taken.phoneNumber) throw ApiError.conflict('Mobile number already registered. Please sign in instead.');
    const emailReservation = await reserve(target.email);
    try {
        await reserve(target.phone);
    } catch (error) {
        await Quota.updateOne(emailReservation, { $inc: { count: -1 }, $set: { nextSend: new Date(0) } });
        throw error;
    }
    const id = crypto.randomUUID();
    const code = () => String(crypto.randomInt(100000, 1000000));
    const emailCode = code(), phoneCode = code();
    const expires = new Date(Date.now() + tenMinutes);
    await Challenge.create({ _id: id, ...target, expires, state: 'sending', attempts: 0,
        emailDigest: digest('email', id, emailCode), phoneDigest: digest('phone', id, phoneCode) });
    const results = await Promise.allSettled([
        mailer.send({ to: target.email, privateRecipientOnly: true, subject: 'Verify your ACTIV registration',
            text: 'Your ACTIV registration verification code is ' + emailCode + '. It expires in 10 minutes.' }),
        sendWhatsApp(target.phone, phoneCode)
    ]);
    if (!results[0].value?.sent || results[1].value !== true) {
        await Challenge.deleteOne({ _id: id });
        throw unavailable();
    }
    await Challenge.updateOne({ _id: id }, { $set: { state: 'sent' } });
    return { challengeId: id, expiresInSeconds: 600 };
}

async function verify(id, body) {
    if (!/^[a-f0-9-]{36}$/.test(id) || ![body.emailCode, body.phoneCode].every(v => typeof v === 'string' && /^\d{6}$/.test(v))) throw invalid();
    const active = { _id: id, state: 'sent', expires: { $gt: new Date() } };
    const row = await Challenge.findOneAndUpdate({ ...active, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } }, { new: true }).lean();
    if (!row) throw invalid();
    const match = (expected, calculated) => crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(calculated, 'hex'));
    const emailOK = match(row.emailDigest, digest('email', id, body.emailCode));
    const phoneOK = match(row.phoneDigest, digest('phone', id, body.phoneCode));
    if (!emailOK || !phoneOK) throw invalid();
    const registrationProof = crypto.randomBytes(32).toString('hex');
    const stored = await Challenge.updateOne(active, { $set: { state: 'verified', proofDigest: digest('proof', registrationProof),
        expires: new Date(Date.now() + tenMinutes) }, $unset: { emailDigest: '', phoneDigest: '' } });
    if (!stored.modifiedCount) throw invalid();
    return { registrationProof, expiresInSeconds: 600 };
}

function proofQuery(body) {
    const proof = body.registrationProof;
    if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) {
        throw ApiError.unauthorized('Verify your mobile number via WhatsApp and your email before registering. Use the ACTIV website or update the app.');
    }
    return { ...contacts(body.email, body.phoneNumber), state: 'verified',
        expires: { $gt: new Date() }, proofDigest: digest('proof', proof) };
}

const proofExpired = () => ApiError.unauthorized('Registration verification has expired. Please verify again.');

async function checkProof(body) {
    if (!await Challenge.exists(proofQuery(body))) throw proofExpired();
}

async function consume(body) {
    if (!await Challenge.findOneAndDelete(proofQuery(body))) throw proofExpired();
}

module.exports = { available, start, verify, checkProof, consume };
