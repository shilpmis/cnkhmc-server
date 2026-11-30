import Access from '#services/access_control'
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
