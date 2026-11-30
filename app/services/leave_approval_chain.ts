import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { DateTime } from 'luxon'

/**
 * Leave approval tree: each staff member is placed under one approver, who approves or rejects their leave.
 * That approver's own leave goes to the person above them, and so on up the tree.
 *
 * A staff member without an approver (the top of a tree, or not placed yet) keeps the role based approval.
 * Applications record their approvals as ordered steps, so one that already has several steps still works.
 */

/** Roles that may decide a step in the assigned approver's place: ADMIN, ORG_ADMIN, SUPER_ADMIN, DEVELOPER */
export const APPROVAL_ADMIN_ROLES = [1, 7, 8, 11]

export interface ApprovalStep {
  step_order: number
  approver_staff_id: number
  approver_name: string
  approver_designation: string
  status: 'pending' | 'approved' | 'rejected'
  remarks: string | null
  actioned_at: string | null
  /** name of the admin who decided in the approver's place */
  actioned_by_name: string | null
}

const fullName = (row: any) =>
  [row.first_name, row.middle_name, row.last_name].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()

const client = (trx?: TransactionClientContract) => trx ?? db

/** The approvers of each staff member, in order. */
export async function chainsForStaff(staffIds: number[]) {
  const chains = new Map<number, Array<{ step_order: number; approver_staff_id: number; approver_name: string; approver_designation: string; has_login: boolean }>>()
  if (staffIds.length === 0) return chains
  const rows = await db
    .from('staff_leave_approvers as a')
    .join('staff as s', 's.id', 'a.approver_staff_id')
    .leftJoin('staff_role_master as r', 'r.id', 's.staff_role_id')
    .whereIn('a.staff_id', staffIds)
    .orderBy('a.step_order', 'asc')
    .select(
      'a.staff_id',
      'a.step_order',
      'a.approver_staff_id',
      's.first_name',
      's.middle_name',
      's.last_name',
      's.designation',
      'r.role',
      db.raw('exists (select 1 from users u where u.staff_id = a.approver_staff_id and u.is_active = 1) as has_login')
    )
  for (const row of rows) {
    const list = chains.get(Number(row.staff_id)) ?? []
    list.push({
      step_order: Number(row.step_order),
      approver_staff_id: Number(row.approver_staff_id),
      approver_name: fullName(row),
      approver_designation: row.designation || row.role || '',
      has_login: Boolean(Number(row.has_login)),
    })
    chains.set(Number(row.staff_id), list)
  }
  return chains
}

/** The recorded steps of each application, in order. */
export async function approvalsForApplications(applicationIds: number[]) {
  const approvals = new Map<number, ApprovalStep[]>()
  if (applicationIds.length === 0) return approvals
  const rows = await db
    .from('leave_application_approvals as a')
    .join('staff as s', 's.id', 'a.approver_staff_id')
    .leftJoin('staff_role_master as r', 'r.id', 's.staff_role_id')
    .leftJoin('users as u', 'u.id', 'a.actioned_by')
    .whereIn('a.leave_application_id', applicationIds)
    .orderBy('a.step_order', 'asc')
    .select(
      'a.leave_application_id',
      'a.step_order',
      'a.approver_staff_id',
      'a.status',
      'a.remarks',
      'a.actioned_at',
      's.first_name',
      's.middle_name',
      's.last_name',
      's.designation',
      'r.role',
      'u.name as actor_name',
      'u.staff_id as actor_staff_id'
    )
  for (const row of rows) {
    const list = approvals.get(Number(row.leave_application_id)) ?? []
    list.push({
      step_order: Number(row.step_order),
      approver_staff_id: Number(row.approver_staff_id),
      approver_name: fullName(row),
      approver_designation: row.designation || row.role || '',
      status: row.status,
      remarks: row.remarks,
      actioned_at: row.actioned_at ? new Date(row.actioned_at).toISOString() : null,
      actioned_by_name:
        row.status !== 'pending' && Number(row.actor_staff_id) !== Number(row.approver_staff_id) ? row.actor_name : null,
    })
    approvals.set(Number(row.leave_application_id), list)
  }
  return approvals
}

/** The step waiting for a decision: the first one that is not approved, if it is still pending. */
export function currentStep(steps: ApprovalStep[]) {
  const next = steps.find((s) => s.status !== 'approved')
  return next && next.status === 'pending' ? next : null
}

/** Copies the staff member's approvers onto a new (or edited) application. */
export async function startApprovals(applicationId: number, staffId: number, trx: TransactionClientContract) {
  await trx.from('leave_application_approvals').where('leave_application_id', applicationId).delete()
  const chain = await trx.from('staff_leave_approvers').where('staff_id', staffId).orderBy('step_order', 'asc')
  if (chain.length === 0) return 0
  await trx.table('leave_application_approvals').multiInsert(
    // levels may have gaps (level 2 assigned before level 1); the application counts its steps 1, 2, 3
    chain.map((c, index) => ({
      leave_application_id: applicationId,
      approver_staff_id: c.approver_staff_id,
      step_order: index + 1,
      status: 'pending',
    }))
  )
  return chain.length
}

/**
 * Applications still pending follow the new approvers. An approval already given by someone who stays at the
 * same step is kept.
 */
async function resyncPendingApplications(staffId: number, trx: TransactionClientContract) {
  const pending = await trx.from('staff_leave_applications').where('staff_id', staffId).where('status', 'pending').select('id')
  for (const application of pending) {
    const before = await trx.from('leave_application_approvals').where('leave_application_id', application.id)
    await startApprovals(application.id, staffId, trx)
    for (const old of before.filter((b) => b.status === 'approved')) {
      await trx
        .from('leave_application_approvals')
        .where('leave_application_id', application.id)
        .where('step_order', old.step_order)
        .where('approver_staff_id', old.approver_staff_id)
        .update({ status: old.status, remarks: old.remarks, actioned_by: old.actioned_by, actioned_at: old.actioned_at })
    }
  }
}

/** Each staff member's approver, for the whole school. */
export async function approverByStaff(schoolId: number, trx?: TransactionClientContract) {
  const rows = await client(trx)
    .from('staff_leave_approvers')
    .where('school_id', schoolId)
    .orderBy('step_order', 'desc')
  // the first step wins
  return new Map<number, number>(rows.map((r) => [Number(r.staff_id), Number(r.approver_staff_id)]))
}

/**
 * Places staff members under an approver, or takes them from under theirs (`approverId` null). Their own
 * teams stay with them. Returns null, changing nothing, when it would make someone approve their own approver.
 */
export async function setApprover(schoolId: number, staffIds: number[], approverId: number | null) {
  const trx = await db.transaction()
  try {
    if (approverId !== null) {
      const above = await approverByStaff(schoolId, trx)
      const moving = new Set(staffIds)
      const seen = new Set<number>()
      for (let id: number | undefined = approverId; id !== undefined && !seen.has(id); id = above.get(id)) {
        if (moving.has(id)) {
          await trx.rollback()
          return null
        }
        seen.add(id)
      }
    }
    for (const staffId of staffIds) {
      await trx.from('staff_leave_approvers').where('staff_id', staffId).delete()
      if (approverId !== null) {
        await trx.table('staff_leave_approvers').insert({
          school_id: schoolId,
          staff_id: staffId,
          approver_staff_id: approverId,
          step_order: 1,
          created_at: DateTime.utc().toSQL({ includeOffset: false }),
        })
      }
      await resyncPendingApplications(staffId, trx)
    }
    await trx.commit()
    return staffIds.length
  } catch (error) {
    await trx.rollback()
    throw error
  }
}

/** Is this staff member the one whose decision the application is waiting for? */
export async function isCurrentApprover(staffId: number | null | undefined, applicationUuid: string) {
  if (!staffId) return false
  const application = await db.from('staff_leave_applications').where('uuid', applicationUuid).select('id', 'status').first()
  if (!application || application.status !== 'pending') return false
  const steps = (await approvalsForApplications([application.id])).get(Number(application.id)) ?? []
  return currentStep(steps)?.approver_staff_id === Number(staffId)
}

export async function markStep(
  applicationId: number,
  stepOrder: number,
  decision: 'approved' | 'rejected',
  userId: number,
  remarks: string | null,
  trx?: TransactionClientContract
) {
  // only a step that is still pending changes, so two people deciding at once cannot both count
  const result: any = await client(trx)
    .from('leave_application_approvals')
    .where('leave_application_id', applicationId)
    .where('step_order', stepOrder)
    .where('status', 'pending')
    .update({ status: decision, remarks, actioned_by: userId, actioned_at: DateTime.utc().toSQL({ includeOffset: false }) })
  const affected = Array.isArray(result) ? Number(result[0]) : Number(result)
  return affected > 0
}
