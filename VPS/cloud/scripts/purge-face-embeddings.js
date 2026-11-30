#!/usr/bin/env node
'use strict';
/**
 * Removes every face template (192-number embedding) still held on the server, in all companies
 * (APK/KIOSK_FACE_XLSX_PLAN.md D1). The "enrolled" markers stay, so the HR re-capture rule keeps working.
 *
 *   node scripts/purge-face-embeddings.js            # shows how many would be removed
 *   node scripts/purge-face-embeddings.js --yes      # removes them
 *
 * Run it 14 days after app 1.0.46 is live: until then, phones on 1.0.45 still read their template
 * from the server, and 1.0.46 moves it to the phone on the next attendance scan.
 */
const path = require('path');
const mongoose = require('mongoose');
const { loadDotEnv } = require('../src/lib/dotenv');
const { FaceProfile } = require('../src/models');

(async () => {
  loadDotEnv(path.join(__dirname, '..', '.env'));
  await mongoose.connect(process.env.MONGO_URL, { maxPoolSize: 2, serverSelectionTimeoutMS: 10000 });
  try {
    const filter = { embedding: { $exists: true } };
    const count = await FaceProfile.countDocuments(filter);
    if (!process.argv.includes('--yes')) {
      console.log(`${count} face template(s) still on the server. Run again with --yes to remove them.`);
      return;
    }
    const r = await FaceProfile.updateMany(filter, { $unset: { embedding: 1 } });
    console.log(`Removed ${r.modifiedCount} face template(s). Enrolled markers kept.`);
  } finally {
    await mongoose.disconnect();
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
