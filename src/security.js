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

function verifySha256(value, expectedHash) {
  if (typeof value !== 'string') return false;
  if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedHash)) return false;
  const candidate = Buffer.from(sha256(value), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return crypto.timingSafeEqual(candidate, expected);
}

function sameFingerprint(actual, expected) {
  function normalizeFingerprint(value) {
    if (typeof value !== 'string') return null;
    const withoutLabel = value.trim().replace(/^sha-?256(?:\s+fingerprint)?\s*[:=]\s*/i, '');
    const normalized = withoutLabel.replace(/[\s:]/g, '').toLowerCase();
    return /^[a-f0-9]{64}$/.test(normalized) ? normalized : null;
  }

  const actualFingerprint = normalizeFingerprint(actual);
  const expectedFingerprint = normalizeFingerprint(expected);
  return Boolean(actualFingerprint && expectedFingerprint && actualFingerprint === expectedFingerprint);
}

module.exports = { hashPassword, verifyPassword, sha256, verifySha256, sameFingerprint };
