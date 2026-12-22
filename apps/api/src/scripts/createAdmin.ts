import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import { loadConfig } from '../config.js';
import { createPool } from '../db/pool.js';
import { audit } from '../modules/audit/audit.js';
import { checkPasswordPolicy, hashPassword } from '../modules/auth/password.js';
import { createPgStores } from '../modules/auth/pgStores.js';
import { EmailTakenError } from '../modules/auth/store.js';

async function main() {
  const config = loadConfig();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const email = (await rl.question('Admin email: ')).trim().toLowerCase();
  const name = (await rl.question('Admin name: ')).trim();
  const password = await rl.question('Password (at least 10 characters): ');
  rl.close();

  if (!z.string().email().safeParse(email).success) throw new Error('That is not a valid email address');
  if (!name) throw new Error('Name cannot be empty');
  const policyError = checkPasswordPolicy(password);
  if (policyError) throw new Error(policyError);

  const pool = createPool(config);
  const stores = createPgStores(pool);
  try {
    const user = await stores.users.create({
      email,
      name,
      role: 'admin',
      passwordHash: await hashPassword(password),
    });
    await audit(stores, {
      actorUserId: null,
      action: 'user_created',
      entityType: 'user',
      entityId: user.id,
      details: { email, role: 'admin', via: 'create-admin script' },
    });
    console.log(`\nAdmin created: ${user.email}`);
  } catch (err) {
    if (err instanceof EmailTakenError) throw new Error('A user with that email already exists');
    throw err;
  } finally {
    await pool.end();
  }
}

main().catch((err: Error) => {
  console.error(`\nFailed: ${err.message}`);
  process.exit(1);
});
