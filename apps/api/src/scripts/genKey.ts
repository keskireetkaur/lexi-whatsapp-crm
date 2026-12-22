import { randomBytes } from 'node:crypto';

console.log('Add this line to apps/api/.env (keep it secret, and keep a backup somewhere safe):\n');
console.log(`SESSION_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`);
console.log('\nIf this key is lost, every number must be linked again with a new QR scan.');
