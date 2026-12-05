import Access from '#services/access_control'
import db from '@adonisjs/lucid/services/db'
import type User from '#models/User'

/** Roles that build non-lecture templates: Admin, Principal, IT Admin, Super Admin, HOD, Developer. */
export const NON_LECTURE_MANAGER_ROLE_IDS = [1, 2, 5, 8, 9, 11]

/**
 * May this user change non-lecture templates and their lesson plans? By role, or because a permission
 * template allows the action on Non-Lecture Templates or System Settings. The client applies the same rule
 * (components/NonLecture/useNonLecturePermissions.ts) to decide which buttons to show.
 */
export async function mayManageNonLecture(user: User, action: 'create' | 'update' | 'delete'): Promise<boolean> {
  if (await Access.allows(user, action, 'NonLecture', NON_LECTURE_MANAGER_ROLE_IDS)) return true
  return Access.templateAllows(user, action, 'SystemSettings')
}

/** Teacher accounts (School Teacher and Teacher roles): they only see the non-lecture templates assigned to them. */
export const NON_LECTURE_TEACHER_ROLE_IDS = [6, 10]

/** The staff record behind a user: their staff_id, else the staff member of their school with their email. */
export async function staffIdOf(user: User): Promise<number | null> {
  if (user.staff_id) return Number(user.staff_id)
  if (!user.email) return null
  const staff = await db
    .from('staff')
    .if(user.school_id, (q) => q.where('school_id', Number(user.school_id)))
    .where('email', user.email)
    .select('id')
    .first()
  return staff ? Number(staff.id) : null
}

/**
 * Which non-lecture templates may this user see? null means all of them. A teacher sees only the templates
 * they are assigned to: by "Assign Faculty" (an active row in non_lecture_teacher_assignments), or by being
 * named on one of the template's topics (assigned_staff_ids). The Teacher Dashboard lists the same templates.
 * A teacher whose permission template may delete non-lecture templates (e.g. Super Admin) administers them
 * and sees all; read/update rights (the "Professor" template) only apply to the teacher's own templates.
 */
export async function visibleNonLectureTemplateIds(user: User): Promise<number[] | null> {
  if (!NON_LECTURE_TEACHER_ROLE_IDS.includes(Number(user.role_id))) return null
  if (await mayManageNonLecture(user, 'delete')) return null
  const staffId = await staffIdOf(user)
  if (!staffId) return []
  const assigned = await db
    .from('non_lecture_teacher_assignments')
    .where('staff_id', staffId)
    .where('status', 'Active')
    .select('template_id')
  const named = await db
    .from('non_lecture_template_topics')
    .whereRaw('JSON_VALID(assigned_staff_ids) AND JSON_CONTAINS(assigned_staff_ids, ?)', [JSON.stringify(staffId)])
    .select('template_id')
  return [...new Set([...assigned, ...named].map((r) => Number(r.template_id)))]
}

/** May this user see this one template? */
export async function maySeeNonLectureTemplate(user: User, templateId: number): Promise<boolean> {
  const ids = await visibleNonLectureTemplateIds(user)
  return ids === null || ids.includes(Number(templateId))
}
