const crypto = require('node:crypto');

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, credentials) {
  const candidate = crypto.scryptSync(password, credentials.salt, 64);
  const expected = Buffer.from(credentials.hash, 'hex');
  return expected.length === candidate.length && crypto.timingSafeEqual(candidate, expected);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function sameFingerprint(actual, expected) {
  return Boolean(actual && expected &&
    actual.replace(/:/g, '').toLowerCase() === expected.replace(/:/g, '').toLowerCase());
}

module.exports = { hashPassword, verifyPassword, sha256, sameFingerprint };
