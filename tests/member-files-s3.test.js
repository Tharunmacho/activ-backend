// Member file removal against a stubbed S3 client. No network, no database.
const assert = require('node:assert/strict');
Object.assign(process.env, { NODE_ENV: 'test', AWS_BUCKET_NAME: 'fixture', AWS_ACCESS_KEY_ID: 'fixture', AWS_SECRET_ACCESS_KEY: 'fixture', AWS_ENDPOINT_URL: 'http://127.0.0.1:9', AWS_UPLOAD_PREFIX: 'uploads' });
const sdk = require('@aws-sdk/client-s3');
const id = 'a'.repeat(24), other = 'b'.repeat(24);
let objects, refuse = false;
sdk.S3Client.prototype.send = async command => {
    if (refuse) throw Object.assign(new Error('AccessDenied'), { $metadata: { httpStatusCode: 403 } });
    const { Prefix, Delimiter, Key, ContinuationToken } = command.input;
    if (command instanceof sdk.DeleteObjectCommand) { objects.delete(Key); return {}; }
    assert(command instanceof sdk.ListObjectsV2Command);
    const keys = [...objects].filter(key => key.startsWith(Prefix));
    if (!Delimiter) return { Contents: keys.map(Key => ({ Key })) };
    const folders = [...new Set(keys.map(key => Prefix + key.slice(Prefix.length).split('/')[0] + '/'))];
    // One folder per page, so pagination is exercised.
    const at = Number(ContinuationToken || 0);
    return { CommonPrefixes: folders.slice(at, at + 1).map(Prefix => ({ Prefix })), IsTruncated: at + 1 < folders.length, NextContinuationToken: String(at + 1) };
};
(async () => {
    const store = require('../src/core/storage/uploadStore');
    const mine = [`members/anna-${id}/v1/profile.jpg`, `members/old-name-${id}/v2/profile.png`];
    const theirs = [`members/bala-${other}/v1/profile.jpg`, `members/x-${id}0/v1/profile.jpg`];
    objects = new Set([...mine, ...theirs].map(name => `uploads/${name}`));
    assert.deepEqual((await store.listMemberFiles(id)).sort(), mine);
    assert.deepEqual(await store.listMemberFiles('.*'), [], 'only a real id is accepted');
    for (const name of mine) assert.equal(await store.objectStore.removeObject(name), true);
    assert.deepEqual([...objects].sort(), theirs.map(name => `uploads/${name}`).sort());
    refuse = true;
    assert.equal(await store.objectStore.removeObject(theirs[0]), false, 'a refusal is not reported as removed');
    assert.deepEqual(await store.listMemberFiles(id), [], 'an unlistable bucket does not throw');
    for (const bad of ['../x.txt', 'members/../../x.txt', '/etc/passwd', '.env', '']) {
        // Dot-names are legal to the store itself; the member rules refuse them first.
        if (bad !== '.env') assert.equal(await store.removeEverywhere(bad), false);
        assert.equal(require('../src/modules/members/memberFiles').ownName(`/uploads/${bad}`, id), '');
    }
    console.log('PASS exact member folders in S3, pagination, refusals and unsafe paths');
})().catch(error => { console.error(error); process.exitCode = 1; });
