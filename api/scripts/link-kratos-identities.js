#!/usr/bin/env node
'use strict';
// Link FDS accounts that are not yet tied to a Kratos identity (e.g. created under the old Keycloak
// sign-in) to the Kratos identity with the same email.
//
//   node scripts/link-kratos-identities.js           dry run: lists what would be linked, changes nothing
//   node scripts/link-kratos-identities.js --apply   links the matched accounts
//
// Reads Kratos only (identities are created by Kratos). Writes only users.auth_provider and
// users.auth_provider_id in the FDS database, and records each link in the audit trail.
// Uses the same .env as the API (DB_* and KRATOS_ADMIN_URL).

require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env'), quiet: true });
const db = require('../src/db/queries');
const { findIdentityByEmail } = require('../src/services/kratosIdentities');

const apply = process.argv.includes('--apply');

(async () => {
  const users = await db.getUnlinkedUsers();
  console.log(`${users.length} account(s) not linked to a sign-in identity${apply ? '' : ' (dry run: nothing will change)'}\n`);

  const tally = { linked: 0, would_link: 0, no_identity: 0, failed: 0 };
  for (const u of users) {
    const who = `${u.full_name} <${u.email}>${u.active ? '' : ' (inactive)'}`;
    let identity;
    try {
      identity = await findIdentityByEmail(u.email);
    } catch (err) {
      console.log(`  FAILED      ${who}: ${err.message}`);
      tally.failed++; continue;
    }
    if (!identity) {
      console.log(`  NO IDENTITY ${who}: create their sign-in account in Kratos first`);
      tally.no_identity++; continue;
    }
    if (!apply) {
      console.log(`  WOULD LINK  ${who} -> ${identity.id}`);
      tally.would_link++; continue;
    }
    try {
      const row = await db.linkUserToKratos(u.id, identity.id);
      if (!row) { console.log(`  SKIPPED     ${who}: already linked meanwhile`); continue; }
      await db.recordAudit({ action: 'user.link_identity', targetType: 'user', targetId: u.id,
        detail: { from: u.auth_provider, via: 'link-kratos-identities script' } });
      console.log(`  LINKED      ${who} -> ${identity.id}`);
      tally.linked++;
    } catch (err) {
      const why = err.code === '23505' ? 'that identity already belongs to another FDS user' : err.message;
      console.log(`  FAILED      ${who}: ${why}`);
      tally.failed++;
    }
  }

  console.log(`\n${Object.entries(tally).filter(([, n]) => n).map(([k, n]) => `${k.replace('_', ' ')}: ${n}`).join(' · ') || 'nothing to do'}`);
  if (!apply && tally.would_link) console.log('Run again with --apply to link them.');
  process.exit(tally.failed ? 1 : 0);
})().catch(err => { console.error(err.message); process.exit(1); });
