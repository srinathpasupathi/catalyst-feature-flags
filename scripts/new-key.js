'use strict';
// Prints a random key and the SHA-256 hash of it. The hash goes into
// catalyst-config.json, the key goes to whoever calls the API.
const crypto = require('node:crypto');

const key = crypto.randomBytes(32).toString('hex');
console.log(`key:  ${key}`);
console.log(`hash: ${crypto.createHash('sha256').update(key).digest('hex')}`);
