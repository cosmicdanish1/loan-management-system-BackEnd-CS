#!/usr/bin/env node
/**
 * PWT License Key Generator
 * Run: node generate-license.js
 *
 * Prompts for: generator name, private-key passphrase (only if the key file is encrypted), duration (months), company name.
 * Signs the key with the PRIVATE key (default ~/.pwt-license/license-private.pem, or LICENSE_PRIVATE_KEY_FILE).
 * The private key must stay on the issuer's PC; customers' backends only hold the public key (ES-393).
 * Saves the generated key to the database.
 */

const crypto = require('crypto');
const path   = require('path');
const fs     = require('fs');

// ── Load .env ─────────────────────────────────────────────────────────────────
(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim();
    if (!process.env[k]) process.env[k] = v;
  }
})();

const keyLib = require('./license-key-lib');
const DEFAULT_GRACE_DAYS = 30;

// ── Stdin line queue ──────────────────────────────────────────────────────────
// Buffers incoming lines so sequential prompt() calls never miss a line,
// even when stdin is piped and data arrives all at once.

const lineQueue   = [];
const lineWaiters = [];

process.stdin.setEncoding('utf8');
let stdinBuffer = '';

function stdinDataHandler(chunk) {
  stdinBuffer += chunk;
  let idx;
  while ((idx = stdinBuffer.indexOf('\n')) !== -1) {
    const line = stdinBuffer.slice(0, idx).replace(/\r$/, '').trim();
    stdinBuffer = stdinBuffer.slice(idx + 1);
    if (lineWaiters.length > 0) {
      lineWaiters.shift()(line);
    } else {
      lineQueue.push(line);
    }
  }
}

process.stdin.on('data', stdinDataHandler);

function readLine(label) {
  process.stdout.write(label);
  return new Promise(resolve => {
    if (lineQueue.length > 0) {
      process.nextTick(() => resolve(lineQueue.shift()));
    } else {
      lineWaiters.push(resolve);
    }
  });
}

// ── Password prompt (TTY only: masks with *) ──────────────────────────────────
function readPassword(label) {
  if (!process.stdin.isTTY) {
    return readLine(label);
  }

  return new Promise(resolve => {
    process.stdout.write(label);

    // Detach line-queue listener so raw keystrokes don't pollute the queue
    process.stdin.removeListener('data', stdinDataHandler);
    stdinBuffer = '';

    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.resume();

    let pwd = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n') {
        process.stdin.setRawMode(false);
        process.stdin.removeListener('data', onData);
        process.stdout.write('\n');
        // Re-attach line-queue listener for remaining prompts
        process.stdin.on('data', stdinDataHandler);
        resolve(pwd);
      } else if (ch === '') {    // Ctrl-C
        process.stdout.write('\n');
        process.exit(0);
      } else if (ch === '' || ch === '\b') {
        if (pwd.length > 0) {
          pwd = pwd.slice(0, -1);
          process.stdout.write('\b \b');
        }
      } else {
        pwd += ch;
        process.stdout.write('*');
      }
    };
    process.stdin.on('data', onData);
  });
}

// ── Key generation ────────────────────────────────────────────────────────────

/** Adds a duration in days / weeks / months / years (calendar-aware for months and years). */
function addDuration(date, amount, unit) {
  const d = new Date(date);
  if (unit === 'd') d.setDate(d.getDate() + amount);
  else if (unit === 'w') d.setDate(d.getDate() + amount * 7);
  else if (unit === 'm') d.setMonth(d.getMonth() + amount);
  else if (unit === 'y') d.setFullYear(d.getFullYear() + amount);
  return d;
}
const UNIT_NAMES = { d: 'day', w: 'week', m: 'month', y: 'year' };

// ── Display ───────────────────────────────────────────────────────────────────
function printBox(lines) {
  const width = Math.max(...lines.map(l => l.length)) + 4;
  const bar   = '═'.repeat(width - 2);
  console.log(`\n╔${bar}╗`);
  for (const l of lines) {
    console.log(`║  ${l.padEnd(width - 4)}  ║`);
  }
  console.log(`╚${bar}╝\n`);
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log('\n┌──────────────────────────────────────┐');
  console.log('│   PWT Software License Key Generator │');
  console.log('└──────────────────────────────────────┘\n');

  // 1. Who is generating
  const generatedBy = await readLine('1. Your name (who is generating): ');
  if (!generatedBy) { console.error('Name is required.'); process.exit(1); }

  // 2. Private signing key (the only secret; it never leaves this PC). There is no fixed password in the source any more.
  let privateKey;
  try {
    const fs = require('fs');
    const pem = fs.existsSync(keyLib.privateKeyPath()) ? fs.readFileSync(keyLib.privateKeyPath(), 'utf8') : '';
    const passphrase = keyLib.isEncryptedPem(pem) ? await readPassword('2. Private key passphrase: ') : undefined;
    privateKey = keyLib.loadPrivateKey(passphrase);
  } catch (err) {
    console.error('\n✗ Cannot use the private signing key: ' + err.message);
    process.exit(1);
  }
  console.log('   ✓ Private key loaded.\n');

  // 3. Duration: a number and a unit (7 d, 2 w, 10 m, 5 y)
  const durRaw = await readLine('3. License duration (number + d/w/m/y, e.g. 7d / 2w / 10m / 1y / 5y): ');
  const dm = durRaw.trim().toLowerCase().match(/^(\d+)\s*([dwmy])$/);
  if (!dm || parseInt(dm[1], 10) <= 0) {
    console.error('Duration must be a positive whole number followed by d, w, m or y, for example 10m.');
    process.exit(1);
  }
  const amount = parseInt(dm[1], 10);
  const unit   = dm[2];

  // 4. Company name
  const companyName = await readLine('4. Company name: ');
  if (!companyName) { console.error('Company name is required.'); process.exit(1); }

  // 5. License type
  const typeRaw  = (await readLine('5. License type (T=Trial, S=Standard, A=Annual, M=Multi-year, C=Custom) [S]: ')).toUpperCase() || 'S';
  const typeCode = typeRaw.charAt(0);
  if (!keyLib.LICENSE_TYPES[typeCode]) { console.error('Unknown license type.'); process.exit(1); }

  // 6. Grace days after expiry
  const graceRaw  = await readLine(`6. Grace days after expiry [${DEFAULT_GRACE_DAYS}]: `);
  const graceDays = graceRaw === '' ? DEFAULT_GRACE_DAYS : parseInt(graceRaw, 10);
  if (isNaN(graceDays) || graceDays < 0 || graceDays > 1295) { console.error('Grace days must be 0 to 1295.'); process.exit(1); }

  // 7. Server ID shown on the customer's activation screen (blank = key works on any server)
  const serverRaw = await readLine('7. Server ID from the activation screen (XXXXX-XXXXX, blank = not bound to a server): ');
  let serverId = null;
  if (serverRaw) {
    serverId = keyLib.normalizeServerId(serverRaw);
    if (!serverId) { console.error('Server ID must be 10 letters/digits like ABCDE-FGHIJ.'); process.exit(1); }
  }

  process.stdin.destroy();

  // ── Compute key ──────────────────────────────────────────────────────────
  const customerCode = companyName.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4).padEnd(4, '0');
  const now          = new Date();
  const expiryDate   = addDuration(now, amount, unit);
  const graceEnds    = new Date(expiryDate.getTime() + graceDays * 24 * 60 * 60 * 1000);
  const durationText = `${amount} ${UNIT_NAMES[unit]}${amount === 1 ? '' : 's'}`;
  // duration_months is informational (whole months, rounded); the key itself holds the exact expiry date
  const months = Math.max(0, Math.round((expiryDate.getTime() - now.getTime()) / (30.44 * 86400000)));
  const licenseKey   = keyLib.signKeyV3(privateKey, { customerCode, expiryDate, issuedDate: now, graceDays, typeCode, serverId });

  // ── Save to DB ───────────────────────────────────────────────────────────
  process.stdout.write('Saving to database... ');

  const { Client } = require('pg');
  const client = new Client({
    host:     process.env.DB_HOST     || 'localhost',
    port:     parseInt(process.env.DB_PORT || '5432', 10),
    user:     process.env.DB_USERNAME || 'postgres',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_DATABASE,
  });

  try {
    await client.connect();
    // signed keys are about 120-150 characters; the column used to hold 50
    await client.query('ALTER TABLE license_keys ALTER COLUMN "key" TYPE VARCHAR(200)');
    await client.query(`ALTER TABLE license_keys
      ADD COLUMN IF NOT EXISTS license_type VARCHAR(1), ADD COLUMN IF NOT EXISTS grace_days INTEGER,
      ADD COLUMN IF NOT EXISTS server_id VARCHAR(10), ADD COLUMN IF NOT EXISTS issued_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMP`);
    await client.query(
      `INSERT INTO license_keys
         (key, customer_name, company_name, generated_by, duration_months,
          status, expires_at, grace_ends_at, notes, license_type, grace_days, server_id, issued_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'generated',$6,$7,$8,$9,$10,$11,$12,NOW(),NOW())
       ON CONFLICT (key) DO UPDATE SET
         company_name    = EXCLUDED.company_name,
         generated_by    = EXCLUDED.generated_by,
         duration_months = EXCLUDED.duration_months,
         notes           = EXCLUDED.notes,
         updated_at      = NOW()`,
      [
        licenseKey,
        customerCode,
        companyName,
        generatedBy,
        months,
        expiryDate,
        graceEnds,
        `Generated by ${generatedBy} for ${companyName} | ${durationText} | ${keyLib.LICENSE_TYPES[typeCode]}`,
        typeCode,
        graceDays,
        serverId,
        now,
      ]
    );
    console.log('✓ Saved.\n');
  } catch (err) {
    console.log('✗ Failed.');
    console.error('Database error:', err.message);
    process.exit(1);
  } finally {
    await client.end();
  }

  // ── Show result ──────────────────────────────────────────────────────────
  printBox([
    'LICENSE KEY GENERATED SUCCESSFULLY',
    '',
    `Key:      ${licenseKey}`,
    `Company:  ${companyName}`,
    `Type:     ${keyLib.LICENSE_TYPES[typeCode]}`,
    `Duration: ${durationText}`,
    `Server:   ${serverId ? serverId.slice(0,5)+'-'+serverId.slice(5) : 'not bound (works on any server)'}`,
    `Expires:  ${expiryDate.toISOString().slice(0, 10)}`,
    `Grace:    ${graceEnds.toISOString().slice(0, 10)}  (+${graceDays} days)`,
    `By:       ${generatedBy}`,
  ]);
}

main().catch(err => { console.error('\nError:', err.message); process.exit(1); });
