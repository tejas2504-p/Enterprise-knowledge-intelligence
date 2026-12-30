import dotenv from 'dotenv';
import mongoose from 'mongoose';
import connectDB from '../config/db.js';
import { runRbacCompatibilityMigration } from '../utils/rbacMigration.js';

dotenv.config();

const run = async () => {
  await connectDB();
  const defaultOrganization = process.argv[2] || null;
  const summary = await runRbacCompatibilityMigration({
    mapLegacyAdmin: true,
    defaultOrganization,
    includeOrganizationBackfill: true,
  });
  console.log('Organization & RBAC Backfill Migration Summary:');
  console.log(JSON.stringify(summary, null, 2));
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error('Migration failed:', err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
