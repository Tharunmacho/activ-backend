// App Store payments: the signature check, and completion over HTTP against a disposable loopback MongoDB only.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'apple-local', JWT_REFRESH_SECRET: 'apple-local-refresh', PUSH_ENABLED: 'false', NOTIFICATION_WORKER_ENABLED: 'false', APPLE_SANDBOX_MEMBERS: 'reviewer@example.test' });
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server-core');
const express = require('express'), request = require('supertest');
const apple = require('../src/modules/payment/appleTransaction');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apple-pay-'));
const ssl = args => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
function chain(name, { leafOid = '1.2.840.113635.100.6.11.1' } = {}) {
  const make = (who, issuer, ext) => {
    fs.writeFileSync(path.join(dir, `${name}-${who}.ext`), ext);
    ssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}-${who}.key`]);
    ssl(['req', '-new', '-key', `${name}-${who}.key`, '-subj', `/CN=${name} ${who}`, '-out', `${name}-${who}.csr`]);
    ssl(['x509', '-req', '-in', `${name}-${who}.csr`, '-days', '30', '-extfile', `${name}-${who}.ext`, '-out', `${name}-${who}.pem`, '-set_serial', String(crypto.randomInt(1, 1e9)),
      ...(issuer ? ['-CA', `${name}-${issuer}.pem`, '-CAkey', `${name}-${issuer}.key`] : ['-signkey', `${name}-${who}.key`])]);
    return new crypto.X509Certificate(fs.readFileSync(path.join(dir, `${name}-${who}.pem`)));
  };
  const ca = 'basicConstraints=critical,CA:TRUE\n';
  const root = make('root', null, ca), mid = make('mid', 'root', `${ca}1.2.840.113635.100.6.2.1=DER:0500\n`), leaf = make('leaf', 'mid', `basicConstraints=CA:FALSE\n${leafOid}=DER:0500\n`);
  return { x5c: [leaf, mid, root].map(c => c.raw.toString('base64')), key: fs.readFileSync(path.join(dir, `${name}-leaf.key`)), fingerprint: crypto.createHash('sha256').update(root.raw).digest('hex') };
}
const jwsOf = (c, payload) => {
  const part = o => Buffer.from(JSON.stringify(o)).toString('base64url'), head = `${part({ alg: 'ES256', x5c: c.x5c })}.${part(payload)}`;
  return `${head}.${crypto.sign('sha256', Buffer.from(head), { key: c.key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
};
let mongo;
(async () => {
  const good = chain('good'), fake = chain('fake'), wrongUse = chain('wronguse', { leafOid: '1.2.3.4' });
  const base = { bundleId: 'in.activ.membership', transactionId: '1', appAccountToken: crypto.randomUUID(), signedDate: Date.now() + 5000, environment: 'Production', productId: 'x' };
  const check = (c, p, root = c) => apple.verifyTransaction(jwsOf(c, { ...base, ...p }), { rootFingerprint: root.fingerprint });
  assert.equal(check(good).transactionId, '1');
  assert.throws(() => apple.verifyTransaction(jwsOf(good, base)), /could not be verified/, 'only the real Apple root by default');
  assert.throws(() => check(fake, {}, good)); assert.throws(() => check(wrongUse));
  assert.throws(() => check(good, { bundleId: 'other.app' })); assert.throws(() => check(good, { revocationDate: 1 }), /refunded/);
  assert.throws(() => check(good, { signedDate: Date.now() + 90 * 864e5 }));
  const [h, , sig] = jwsOf(good, base).split('.');
  assert.throws(() => apple.verifyTransaction(`${h}.${Buffer.from(JSON.stringify({ ...base, transactionId: '2' })).toString('base64url')}.${sig}`, { rootFingerprint: good.fingerprint }));
  for (const junk of [null, '', 'a.b.c', 'x'.repeat(30000)]) assert.throws(() => apple.verifyTransaction(junk));
  console.log('PASS signature, chain, purpose, bundle, refund and tamper checks');

  mongo = await MongoMemoryServer.create({ binary: { downloadDir: process.env.MONGOMS_DIR || path.resolve(__dirname, '../node_modules/.cache/mongodb-memory-server') }, instance: { ip: '127.0.0.1' } });
  assert.match(mongo.getUri(), /^mongodb:\/\/127\.0\.0\.1:/);
  process.env.MONGODB_URI = mongo.getUri(); await mongoose.connect(mongo.getUri());
  const real = apple.verifyTransaction; apple.verifyTransaction = jws => real(jws, { rootFingerprint: good.fingerprint });
  const Member = require('../src/modules/members/memberdetails.model'), Order = require('../src/modules/payment/paymentorder.model');
  const notices = []; require('../src/modules/notifications/notification.service').dispatchInBackground = async event => { notices.push(event); };
  const auth = require('../src/modules/auth/auth.service');
  const app = express(); app.use(express.json()); app.use('/payment', require('../src/modules/payment/payment.routes'));
  app.use(require('../src/core/middleware/errorHandler').errorHandler);
  const who = {};
  for (const name of ['buyer', 'other', 'reviewer']) {
    const m = await Member.create({ fullName: name, email: `${name}@example.test`, phoneNumber: '9123456780', role: 'member', state: 'Tamil Nadu', district: 'Chennai', memberType: 'student', membershipStatus: 'approved', isActive: true });
    who[name] = { id: m._id, email: m.email, token: auth.generateTokens(m).accessToken };
  }
  const order = async (name, over = {}) => {
    const orderId = `ord_${crypto.randomBytes(16).toString('hex')}`;
    return Order.create({ orderId, orderType: 'membership', memberId: who[name].id, email: who[name].email, planId: 'student', planName: 'Student', planAudience: 'student', amount: 1000, membershipType: 'annual', provider: 'apple', expiresAt: new Date(Date.now() - 1000), ...over });
  };
  const pay = (name, o, over = {}) => request(app).post('/payment/apple/complete').set('Authorization', `Bearer ${who[name].token}`)
    .send({ transaction: jwsOf(good, { ...base, transactionId: crypto.randomUUID(), appAccountToken: apple.tokenFor(o.orderId), productId: apple.productIdFor(o), ...over }) });
  const status = async name => (await Member.findById(who[name].id).lean()).membershipStatus;

  const first = await order('buyer');
  assert.equal(apple.orderIdFor(apple.tokenFor(first.orderId)), first.orderId);
  assert.equal((await request(app).post('/payment/apple/complete').send({})).status, 401);
  const stolen = await pay('other', first); assert.equal(stolen.status, 403, 'another member cannot use it'); assert.equal(stolen.body.reason, 'other_member');
  assert.equal((await pay('buyer', first, { productId: 'activ.membership.student.1' })).status, 400, 'a cheaper product');
  assert.equal((await pay('buyer', first, { environment: 'Sandbox' })).status, 403, 'a free test payment');
  assert.equal((await pay('buyer', await order('buyer', { provider: 'gateway' }))).status, 400);
  assert.equal(await status('buyer'), 'approved');
  const done = await pay('buyer', first, { transactionId: 'tx-1' });
  assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(await status('buyer'), 'active');
  assert.equal((await pay('buyer', first, { transactionId: 'tx-1' })).status, 200, 'repeat is harmless');
  assert.equal((await pay('buyer', first, { transactionId: 'tx-2' })).status, 400);
  assert.deepEqual(notices, ['MEMBERSHIP_ACTIVATED']);
  const expiry = async name => new Date((await Member.findById(who[name].id).lean()).membershipExpiresAt).getTime();
  const firstTerm = await expiry('buyer');

  // The server fails after taking the claim: the order must stay unpaid and the same payment must work on retry.
  const upgrade = require('../src/modules/members/membershipUpgrade'), applyPaidProfile = upgrade.applyPaidProfile;
  const renewal = await order('buyer');
  upgrade.applyPaidProfile = async () => { throw new Error('database went away'); };
  assert.equal((await pay('buyer', renewal, { transactionId: 'tx-3' })).status, 500);
  assert.equal((await Order.findById(renewal._id).lean()).status, 'created', 'an interrupted payment is not marked paid');
  upgrade.applyPaidProfile = applyPaidProfile;
  assert.equal((await pay('buyer', renewal, { transactionId: 'tx-3' })).status, 200, 'the retry finishes it');
  const secondTerm = await expiry('buyer');
  assert.ok(Math.abs(secondTerm - firstTerm - 365 * 864e5) < 3 * 864e5, 'renewed by exactly one year');
  assert.equal((await pay('buyer', renewal, { transactionId: 'tx-3' })).status, 200);
  assert.equal(await expiry('buyer'), secondTerm, 'a repeat adds nothing');
  assert.equal((await Order.findById(renewal._id).lean()).paymentMethod, 'app_store');
  assert.equal((await pay('reviewer', await order('reviewer'), { environment: 'Sandbox' })).status, 200);
  assert.equal((await Order.findOne({ memberId: who.reviewer.id }).lean()).paymentMethod, 'app_store_test');
  console.log('PASS App Store completion: owner, product, price, sandbox, late, repeat and single notice');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { await mongoose.disconnect().catch(() => {}); await mongo?.stop(); fs.rmSync(dir, { recursive: true, force: true }); process.exit(); });
