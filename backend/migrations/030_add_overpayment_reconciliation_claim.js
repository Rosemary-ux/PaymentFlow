'use strict';

/**
 * Migration 030 — Add overpaymentReconciliationClaim field to students (Issue #889).
 *
 * Before this migration the overpayment reconciliation job in
 * feeAdjustmentController.applyRule had no per-student claim marker.
 * A job crash between detection and credit write would re-apply the credit on
 * restart, double-crediting overpayment resolutions.
 *
 * This migration backfills the sub-document on existing student records so
 * the application-level atomic claim write (findOneAndUpdate with $exists
 * condition) always finds the field, regardless of when the document was
 * created.  New students pick up the default from the Mongoose schema.
 *
 * The backfilled value { jobId: null, claimedAt: null, resolvedAt: null,
 * status: null } is semantically "unclaimed", so no existing overpayment
 * resolution is treated as already-claimed after the migration.
 *
 * This migration is idempotent: documents that already have the field are
 * skipped.
 */

const VERSION = '030_add_overpayment_reconciliation_claim';

async function up() {
  const mongoose = require('mongoose');
  const db = mongoose.connection.db;

  const result = await db.collection('students').updateMany(
    { overpaymentReconciliationClaim: { $exists: false } },
    {
      $set: {
        overpaymentReconciliationClaim: {
          jobId: null,
          claimedAt: null,
          resolvedAt: null,
          status: null,
        },
      },
    },
  );

  console.log(
    `[Migration 030] Backfilled overpaymentReconciliationClaim on ${result.modifiedCount} student(s).`,
  );
}

async function down() {
  const mongoose = require('mongoose');
  const db = mongoose.connection.db;

  const result = await db.collection('students').updateMany(
    { overpaymentReconciliationClaim: { $exists: true } },
    { $unset: { overpaymentReconciliationClaim: '' } },
  );

  console.log(
    `[Migration 030] Removed overpaymentReconciliationClaim from ${result.modifiedCount} student(s).`,
  );
}

module.exports = { version: VERSION, up, down };
