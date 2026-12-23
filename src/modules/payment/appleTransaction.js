const crypto = require('crypto');
const ApiError = require('../../core/utils/ApiError');

/**
 * Check a StoreKit 2 signed transaction (JWS) without calling Apple.
 *
 * The transaction carries its certificate chain. It is genuine only when that
 * chain ends in Apple Root CA - G3 (pinned by fingerprint, published at
 * apple.com/certificateauthority), both Apple marker extensions are present,
 * and the leaf key signed these exact bytes.
 */
const BUNDLE_ID = 'in.activ.membership';
const APPLE_ROOT_G3 = '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179';
// DER of 1.2.840.113635.100.6.11.1 (App Store signing leaf) and .6.2.1 (WWDR intermediate).
const LEAF_OID = Buffer.from('060a2a864886f76364060b01', 'hex');
const INTERMEDIATE_OID = Buffer.from('060a2a864886f76364060201', 'hex');

const refuse = () => ApiError.badRequest('This App Store payment could not be verified.');
const json = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

function verifyTransaction(jws, { rootFingerprint = APPLE_ROOT_G3 } = {}) {
    let payload;
    try {
        const parts = String(jws || '').split('.');
        if (parts.length !== 3 || jws.length > 20000) throw new Error('shape');
        const header = json(parts[0]);
        if (header.alg !== 'ES256' || !Array.isArray(header.x5c) || header.x5c.length !== 3) throw new Error('header');
        const [leaf, intermediate, root] = header.x5c.map(der => new crypto.X509Certificate(Buffer.from(der, 'base64')));
        if (crypto.createHash('sha256').update(root.raw).digest('hex') !== rootFingerprint) throw new Error('root');
        if (!intermediate.ca || !intermediate.checkIssued(root) || !intermediate.verify(root.publicKey)) throw new Error('intermediate');
        if (!leaf.checkIssued(intermediate) || !leaf.verify(intermediate.publicKey)) throw new Error('leaf');
        if (!leaf.raw.includes(LEAF_OID) || !intermediate.raw.includes(INTERMEDIATE_OID)) throw new Error('purpose');
        if (!crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url'))) throw new Error('signature');
        payload = json(parts[1]);
        const signedAt = Number(payload.signedDate);
        for (const cert of [leaf, intermediate, root]) {
            if (!(signedAt >= Date.parse(cert.validFrom) && signedAt <= Date.parse(cert.validTo))) throw new Error('dates');
        }
    } catch { throw refuse(); }
    if (payload.bundleId !== BUNDLE_ID || !payload.transactionId || !payload.appAccountToken) throw refuse();
    if (payload.revocationDate) throw Object.assign(ApiError.badRequest('This App Store payment was refunded.'), { reason: 'refunded' });
    return payload;
}

/** ord_<32 hex> <-> the UUID StoreKit carries, so a payment names its own order. */
const tokenFor = orderId => String(orderId).replace(/^ord_/, '').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const orderIdFor = token => `ord_${String(token || '').replace(/-/g, '').toLowerCase()}`;

/** The rupee price is in the id: after a price change the old product no longer
 * matches, so Apple can never charge a price the plan does not have. */
const productIdFor = order =>
    `activ.${order.orderType === 'company_listing' ? 'company' : 'membership'}.${String(order.planId).toLowerCase().replace(/[^a-z0-9]+/g, '_')}.${Number(order.amount)}`;

/**
 * TestFlight and App Review pay with Apple's sandbox, where no money moves. It
 * is honoured only for the accounts named in APPLE_SANDBOX_MEMBERS, otherwise
 * anyone with a sandbox account could activate a real membership for nothing.
 */
const sandboxAllowed = email => String(process.env.APPLE_SANDBOX_MEMBERS || '').toLowerCase().split(',')
    .map(value => value.trim()).filter(Boolean).includes(String(email || '').toLowerCase());

module.exports = { verifyTransaction, tokenFor, orderIdFor, productIdFor, sandboxAllowed };
