'use strict';

/**
 * Issue #889 — Overpayment reconciliation restarts must be idempotent.
 *
 * The reconciliation job (feeAdjustmentController.applyRule) writes a claim
 * marker on each overpayment unit before applying the credit mutation.  On
 * restart with the same jobId the job skips any student already claimed or
 * resolved, so a crash between claim-write and credit-write never
 * double-credits the student.
 *
 * Tests:
 *   1. First run: claims and resolves each overpayment exactly once.
 *   2. Mid-run crash simulation: second run with same jobId skips the student
 *      that was claimed-but-not-resolved, and also skips already-resolved ones.
 *   3. A different jobId cannot claim a student already claimed by another job.
 *   4. Claim state is surfaced in the response (studentsAlreadyClaimed counter).
 *   5. Non-overpayment students are updated without touching the claim field.
 */

// ── Minimal env ───────────────────────────────────────────────────────────────
process.env.MONGO_URI = 'mongodb://localhost:27017/test';
process.env.JWT_SECRET = 'test-jwt-secret-1234567890abcdef';

// ── Mocks ─────────────────────────────────────────────────────────────────────

jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  const mockSession = {
    withTransaction: jest.fn(async (fn) => fn()),
    endSession: jest.fn(),
  };
  return {
    ...actual,
    startSession: jest.fn().mockResolvedValue(mockSession),
    Types: actual.Types,
  };
});

const mockRuleFindOne = jest.fn();
jest.mock('../backend/src/models/feeAdjustmentRuleModel', () => ({
  find: jest.fn(),
  findOne: (...args) => mockRuleFindOne(...args),
}));

// In-memory student store — keyed by _id string
let studentStore = {};

const mockStudentFind = jest.fn();
const mockStudentFindOneAndUpdate = jest.fn();
const mockStudentBulkWrite = jest.fn();

jest.mock('../backend/src/models/studentModel', () => ({
  find: (...args) => mockStudentFind(...args),
  findOneAndUpdate: (...args) => mockStudentFindOneAndUpdate(...args),
  bulkWrite: (...args) => mockStudentBulkWrite(...args),
  countDocuments: jest.fn().mockResolvedValue(0),
}));

jest.mock('../backend/src/services/feeAdjustmentService', () => ({
  fetchSortedRules: jest.fn().mockResolvedValue([]),
  calculateAdjustedFeeWithRules: jest.fn(),
}));

jest.mock('../backend/src/utils/logger', () => {
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  log.child = () => log;
  return log;
});

jest.mock('../backend/src/services/auditService', () => ({ logAudit: jest.fn() }));

// Silence metrics — counter may not exist in test env
jest.mock('../backend/src/metrics', () => ({
  overpaymentReconciliationClaimsTotal: { inc: jest.fn() },
}), { virtual: true });

const feeAdjustmentService = require('../backend/src/services/feeAdjustmentService');
const { applyRule } = require('../backend/src/controllers/feeAdjustmentController');

// ── Fixtures ──────────────────────────────────────────────────────────────────

const SCHOOL_ID = 'SCH-889';
const RULE_ID = 'rule-001';
const JOB_ID = 'job-idempotent-889';

function makeRule(overrides = {}) {
  return {
    _id: RULE_ID,
    schoolId: SCHOOL_ID,
    name: '20% Discount',
    type: 'discount_percentage',
    value: 20,
    isActive: true,
    ...overrides,
  };
}

function makeStudent(id, overrides = {}) {
  return {
    _id: id,
    studentId: `STU-${id}`,
    schoolId: SCHOOL_ID,
    name: `Student ${id}`,
    class: 'JSS1',
    feeAmount: 1000,
    totalPaid: 900,       // paid 900, new fee after 20% discount = 800 → overpayment of 100
    feePaid: false,
    remainingBalance: 100,
    overpaymentReconciliationClaim: { jobId: null, claimedAt: null, resolvedAt: null, status: null },
    ...overrides,
  };
}

function mockReq(body = {}) {
  return {
    schoolId: SCHOOL_ID,
    params: { id: RULE_ID },
    body: { jobId: JOB_ID, ...body },
  };
}

function mockRes() {
  const res = { json: jest.fn() };
  return res;
}

// Set up feeAdjustmentService.calculateAdjustedFeeWithRules to return
// a 20%-discounted fee (1000 → 800) for every student.
function setupFeeCalc() {
  feeAdjustmentService.calculateAdjustedFeeWithRules.mockImplementation(
    (feeStructure, _ctx, _rules) => ({
      finalFee: feeStructure.feeAmount * 0.8,  // 20% discount
      adjustmentsApplied: [{ ruleName: '20% Discount', type: 'discount_percentage', value: 20 }],
    }),
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Simulate a findOneAndUpdate that atomically writes the claim on the first
 * call and blocks a different job on subsequent calls.
 *
 * Returns `student` on success (claim granted), `null` when the atomic
 * condition fails (another job already holds the claim).
 */
function makeMockClaimer(students) {
  const store = {};
  for (const s of students) store[String(s._id)] = JSON.parse(JSON.stringify(s));

  return jest.fn((filter, update, _opts) => {
    // Identify the student from the filter
    const id = String(filter._id);
    const rec = store[id];
    if (!rec) return Promise.resolve(null);

    const claim = rec.overpaymentReconciliationClaim || { status: null, jobId: null };
    const incomingJobId = update.$set['overpaymentReconciliationClaim.jobId'];

    // The $or atomic condition: status is null/absent, OR the same jobId already claimed
    const statusIsNull = claim.status === null || claim.status == null;
    const sameJob = claim.jobId === incomingJobId;

    if (statusIsNull || sameJob) {
      // Grant the claim
      rec.overpaymentReconciliationClaim = {
        jobId: incomingJobId,
        claimedAt: new Date(),
        resolvedAt: null,
        status: 'claimed',
      };
      return Promise.resolve(rec); // truthy — claim succeeded
    }

    return Promise.resolve(null); // null — another job owns it
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRuleFindOne.mockResolvedValue(makeRule());
  mockStudentBulkWrite.mockResolvedValue({ ok: 1 });
  setupFeeCalc();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Issue #889 — overpayment reconciliation idempotency', () => {

  test('first run: claims each overpayment student and applies credit exactly once', async () => {
    const students = [makeStudent('A1'), makeStudent('A2')];
    mockStudentFind.mockResolvedValue(students);

    const claimer = makeMockClaimer(students);
    mockStudentFindOneAndUpdate.mockImplementation(claimer);

    const res = mockRes();
    await applyRule(mockReq(), res, jest.fn());

    const [body] = res.json.mock.calls[0];

    // Both students should be updated (credit applied)
    expect(body.studentsUpdated).toBe(2);
    expect(body.overpaymentCount).toBe(2);
    expect(body.studentsAlreadyClaimed).toBe(0);
    expect(body.jobId).toBe(JOB_ID);

    // Claim was written for each overpayment student
    expect(mockStudentFindOneAndUpdate).toHaveBeenCalledTimes(2);

    // BulkWrite was called with both updates, each including resolving the claim
    expect(mockStudentBulkWrite).toHaveBeenCalledTimes(1);
    const [bulkOps] = mockStudentBulkWrite.mock.calls[0];
    expect(bulkOps).toHaveLength(2);
    for (const op of bulkOps) {
      expect(op.updateOne.update.$set['overpaymentReconciliationClaim.status']).toBe('resolved');
    }
  });

  test('restart with same jobId: skips already-resolved students — zero double-credits', async () => {
    // Simulate: student A1 was fully resolved on the first run,
    // student A2 was claimed but NOT resolved (crash between claim and credit write).
    const resolvedStudent = makeStudent('B1', {
      overpaymentReconciliationClaim: {
        jobId: JOB_ID,
        claimedAt: new Date(),
        resolvedAt: new Date(),
        status: 'resolved',
      },
    });
    const crashedClaimedStudent = makeStudent('B2', {
      overpaymentReconciliationClaim: {
        jobId: JOB_ID,
        claimedAt: new Date(),
        resolvedAt: null,
        status: 'claimed',  // claimed but never resolved
      },
    });

    mockStudentFind.mockResolvedValue([resolvedStudent, crashedClaimedStudent]);
    const claimer = makeMockClaimer([resolvedStudent, crashedClaimedStudent]);
    mockStudentFindOneAndUpdate.mockImplementation(claimer);

    const res = mockRes();
    await applyRule(mockReq(), res, jest.fn());

    const [body] = res.json.mock.calls[0];

    // B1 is 'resolved' — skipped entirely (already credited on the first run)
    // B2 is 'claimed' by the same job — the job re-claims and re-applies credit
    // so we get exactly one update for B2 and zero for B1.
    expect(body.studentsUpdated).toBe(1);         // only B2 gets the credit write
    expect(body.studentsAlreadyClaimed).toBe(1);  // B1 counted as skipped
    expect(body.overpaymentCount).toBe(1);        // only B2 surfaces as an overpayment

    // No double-credit: bulkWrite contains only one operation (for B2)
    expect(mockStudentBulkWrite).toHaveBeenCalledTimes(1);
    const [bulkOps] = mockStudentBulkWrite.mock.calls[0];
    expect(bulkOps).toHaveLength(1);
    expect(String(bulkOps[0].updateOne.filter._id)).toBe('B2');
  });

  test('a different jobId cannot claim a student already claimed by another job', async () => {
    const foreignClaimedStudent = makeStudent('C1', {
      overpaymentReconciliationClaim: {
        jobId: 'foreign-job-999',
        claimedAt: new Date(),
        resolvedAt: null,
        status: 'claimed',
      },
    });

    mockStudentFind.mockResolvedValue([foreignClaimedStudent]);

    // The atomic findOneAndUpdate returns null — the condition did not match because
    // a different job holds the claim.
    mockStudentFindOneAndUpdate.mockResolvedValue(null);

    const res = mockRes();
    await applyRule(mockReq(), res, jest.fn());

    const [body] = res.json.mock.calls[0];

    expect(body.studentsUpdated).toBe(0);
    expect(body.studentsAlreadyClaimed).toBe(1);
    // No credit mutation issued
    expect(mockStudentBulkWrite).not.toHaveBeenCalled();
  });

  test('non-overpayment students are updated without writing a claim', async () => {
    // Student paid 700, new fee after 20% discount = 800 → no overpayment
    const normalStudent = makeStudent('D1', { totalPaid: 700, feeAmount: 1000 });
    mockStudentFind.mockResolvedValue([normalStudent]);

    const res = mockRes();
    await applyRule(mockReq(), res, jest.fn());

    const [body] = res.json.mock.calls[0];

    expect(body.studentsUpdated).toBe(1);
    expect(body.overpaymentCount).toBe(0);
    expect(body.studentsAlreadyClaimed).toBe(0);

    // No claim written (findOneAndUpdate not invoked for non-overpayment)
    expect(mockStudentFindOneAndUpdate).not.toHaveBeenCalled();

    // BulkWrite does NOT set claim fields for non-overpayment students
    const [bulkOps] = mockStudentBulkWrite.mock.calls[0];
    expect(bulkOps).toHaveLength(1);
    expect(bulkOps[0].updateOne.update.$set['overpaymentReconciliationClaim.status']).toBeUndefined();
  });

  test('response always includes jobId so caller can pass it to a restart', async () => {
    mockStudentFind.mockResolvedValue([]);
    const res = mockRes();
    await applyRule(mockReq({ jobId: 'explicit-job-id' }), res, jest.fn());

    const [body] = res.json.mock.calls[0];
    expect(body.jobId).toBe('explicit-job-id');
  });

  test('a generated jobId is returned when the caller does not supply one', async () => {
    mockStudentFind.mockResolvedValue([]);
    const res = mockRes();
    // No jobId in body
    await applyRule({ ...mockReq(), body: {} }, res, jest.fn());

    const [body] = res.json.mock.calls[0];
    // UUID format
    expect(body.jobId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });
});
