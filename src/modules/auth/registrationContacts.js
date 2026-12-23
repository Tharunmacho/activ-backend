const MemberDetails = require('../members/memberdetails.model');
const MemberAuth = require('./auth.model');
const { validateMobile } = require('../common/phoneNumber');

async function findAccountByPhone(value) {
    const phone = validateMobile(value);
    if (!phone.ok) return false;

    // Use only the normalized digits in the query. Older imports may include
    // punctuation or a country prefix, so confirm the actual E.164 number
    // before treating a candidate as a duplicate.
    const pattern = new RegExp(`${phone.national.split('').join('\\D*')}\\D*$`);
    const candidates = await MemberDetails.find({ phoneNumber: pattern }).select('phoneNumber').lean();
    return candidates.some(member => validateMobile(member.phoneNumber).e164 === phone.e164);
}

async function registrationContactAvailability(email, phone) {
    const [profile, credentials, phoneTaken] = await Promise.all([
        email ? MemberDetails.exists({ email }) : null,
        email ? MemberAuth.exists({ email }) : null,
        findAccountByPhone(phone),
    ]);
    return { email: Boolean(profile || credentials), phoneNumber: phoneTaken };
}

module.exports = { findAccountByPhone, registrationContactAvailability };
