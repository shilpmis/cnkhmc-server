import type { HttpContext } from '@adonisjs/core/http'
import {
  CreateValidatorForOnBoardTeacherAsUser,
  CreateValidatorForUsers,
  UpdateValidatorForOnBoardTeacherAsUser,
  UpdateValidatorForUsers,
} from '#validators/Users'
import Users from '#models/User'
import User from '#models/User'
import Schools from '#models/Schools'
import db from '@adonisjs/lucid/services/db'
import Staff from '#models/Staff'
import ClassTeacherMaster from '#models/Classteachermaster'
import Divisions from '#models/Divisions'

export default class UsersController {
  async indexSchoolUsers(ctx: HttpContext) {
    const page = ctx.request.input('page', 1)
    const type = ctx.request.input('type')
    // Search and status are applied in the database, so they cover every page
    const search = String(ctx.request.input('search', '') || '').trim()
    const like = '%' + search.replace(/[\\%_]/g, '\\$&') + '%'
    const status = String(ctx.request.input('status', '') || '')
    if (type === 'teachers' || type === 'staff') {
      const staffCategory = ctx.request.input('staff_category')
      const query = Users.query()
        .preload('staff', (query) => {
          query.preload('role_type')
          query.preload('assigend_classes', (query) => {
            query.preload('divisions')
            query.where('status', 'Active')
          })
        })
        .preload('policies')
        .where('school_id', ctx.auth.user!.school_id as number)
        .whereNotNull('staff_id')

      if (staffCategory === 'teaching') {
        query.whereHas('staff', (sq) => {
          sq.where((q) => {
            q.where('staff_type', 'Teaching')
              .orWhere('staff_type', 'Teaching Staff')
              .orWhere((inner) => {
                inner
                  .where((stq) => {
                    stq
                      .whereNull('staff_type')
                      .orWhere((notOther) => {
                        notOther
                          .whereNot('staff_type', 'Hospital Staff')
                          .whereNot('staff_type', 'Non-Teaching Staff')
                          .whereNot('staff_type', 'Non Teaching')
                          .whereNot('staff_type', 'Hostel Staff')
                          .whereNot('staff_type', 'Mess Staff')
                      })
                  })
                  .whereHas('role_type', (rq) => rq.where('is_teaching_role', 1))
              })
          })
        })
      } else if (staffCategory === 'hospital') {
        query.whereHas('staff', (sq) => {
          sq.where('staff_type', 'Hospital Staff')
        })
      } else if (staffCategory === 'non-teaching' || staffCategory === 'other') {
        query.whereHas('staff', (sq) => {
          sq.where((q) => {
            q.where('staff_type', 'Non-Teaching Staff')
              .orWhere('staff_type', 'Non Teaching')
              .orWhere('staff_type', 'Hostel Staff')
              .orWhere('staff_type', 'Mess Staff')
              .orWhere('staff_type', 'Other')
              .orWhere((inner) => {
                inner
                  .where((stq) => {
                    stq.whereNull('staff_type').orWhereNot('staff_type', 'Hospital Staff')
                  })
                  .whereHas('role_type', (rq) => rq.where('is_teaching_role', 0))
              })
          }).where((q) => {
            q.whereNull('staff_type').orWhereNot('staff_type', 'Hospital Staff')
          })
        })
      }

      if (status === 'active' || status === 'inactive') query.where('is_active', status === 'active')
      if (search) {
        query.where((q) => {
          q.where('name', 'like', like)
            .orWhere('username', 'like', like)
            .orWhere('email', 'like', like)
            .orWhereHas('staff', (sq) => {
              sq.where((w) => {
                w.whereRaw("CONCAT_WS(' ', first_name, middle_name, last_name) LIKE ?", [like])
                  .orWhereRaw("CONCAT_WS(' ', first_name, last_name) LIKE ?", [like])
                  .orWhere('mobile_number', 'like', like)
                  .orWhere('employee_code', 'like', like)
              })
            })
        })
      }

      const users = await query.paginate(page, 10)
      return ctx.response.json(users.serialize())
    }

    const managementQuery = Users.query()
      .preload('policies')
      .where('school_id', ctx.auth.user!.school_id as number)
      .whereNull('staff_id')
      .andWhereNot('role_id', 6)
    if (status === 'active' || status === 'inactive') managementQuery.where('is_active', status === 'active')
    if (search) {
      managementQuery.where((q) => {
        q.where('name', 'like', like).orWhere('username', 'like', like).orWhere('email', 'like', like)
      })
    }
    const users = await managementQuery.paginate(page, 10)
    return ctx.response.json(users.serialize())
  }

  async createUser(ctx: HttpContext) {
    try {
      let school_id = ctx.auth.user?.school_id

      const payload = await CreateValidatorForUsers.validate(ctx.request.all())
      const school = await Schools.findBy('id', school_id)

      if (
        payload.role_id !== 1 &&
        payload.role_id !== 2 &&
        payload.role_id !== 3 &&
        payload.role_id !== 4 &&
        payload.role_id !== 5
      ) {
        return ctx.response.status(404).json({
          message: 'Invalid role_id',
        })
      }

      let user_type =
        payload.role_id === 1
          ? 'admin'
          : payload.role_id === 2
            ? 'principal'
            : payload.role_id === 3
              ? 'head-teacher'
              : payload.role_id === 4
                ? 'clerk'
                : payload.role_id === 5
                  ? 'it-admin'
                  : 'default'

      if ([1, 2, 5, 8, 11].includes(Number(ctx.auth.user?.role_id))) {
        const { policy_ids, ...userPayload } = payload
        const user = await User.create({
          ...userPayload,
          school_id: school_id as number,
          is_active: true,
          email: `${user_type}@${school?.branch_code}.saral`,
        })

        if (Array.isArray(policy_ids) && policy_ids.length > 0) {
          await user.related('policies').attach(policy_ids)
        }

        await user.load('policies')
        return ctx.response.json(user.serialize())
      } else {
        return ctx.response
          .status(404)
          .json({ message: 'You are not authorized to perform this action' })
      }
    } catch (error: any) {
      return ctx.response.status(501).json({
        message: error.message || error,
      })
    }
  }

  async updateUser(ctx: HttpContext) {
    const userRoleId = Number(ctx.auth.user?.role_id)
    if (![1, 2, 5, 8, 11].includes(userRoleId)) {
      return ctx.response
        .status(404)
        .json({ message: 'You are not authorized to perform this action' })
    }

    const payload = await UpdateValidatorForUsers.validate(ctx.request.all())

    const user = await Users.findOrFail(ctx.params.user_id)

    if (user.school_id !== ctx.auth.user?.school_id) {
      return ctx.response
        .status(404)
        .json({ message: 'You are not authorized to perform this action' })
    }

    const { policy_ids, ...updatePayload } = payload
    user.merge(updatePayload)
    await user.save()

    if (Array.isArray(policy_ids)) {
      await user.related('policies').sync(policy_ids)
    }

    await user.load('policies')
    return ctx.response.json(user.serialize())
  }

  async onBoardStaffAsUser(ctx: HttpContext) {
    if (![1, 2, 8, 11].includes(Number(ctx.auth.user?.role_id))) {
      return ctx.response.status(401).json({
        message: 'You are not authorized to perform this action',
      })
    }
    const payload = await CreateValidatorForOnBoardTeacherAsUser.validate(ctx.request.all())

    // Academic session check removed

    const staff = await Staff.query()
      .preload('school')
      .preload('role_type')
      .where('id', payload.staff_id)
      .andWhere('school_id', ctx.auth.user!.school_id as number)
      .first()

    if (!staff) {
      return ctx.response.status(404).json({
        message: 'Staff not found',
      })
    }

    const existingUser = await User.query()
      .where('staff_id', staff.id)
      .first()

    if (existingUser) {
      return ctx.response.status(400).json({
        message: 'This staff member is already onboarded as a user',
      })
    }

    const usernameTaken = await User.query().where('username', payload.username).first()
    if (usernameTaken) {
      return ctx.response.status(400).json({
        message: `The username "${payload.username}" is already taken. Please choose a different username.`,
      })
    }

    const isHospitalStaff = staff.staff_type === 'Hospital Staff'
    const isTeachingStaff = !isHospitalStaff && Boolean(staff.role_type?.is_teaching_role)
    const assignedRoleId = isTeachingStaff ? 6 : 12

    const trx = await db.transaction()
    try {
      const branchCode = staff.school?.branch_code || 'school'
      const user = await User.create(
        {
          staff_id: payload.staff_id,
          school_id: ctx.auth.user!.school_id as number,
          is_active: true,
          password: payload.password,
          role_id: assignedRoleId,
          name: staff.first_name + ' ' + staff.last_name,
          username: payload.username,
          email: `${staff.first_name.toLowerCase()}-${staff.last_name.toLowerCase()}@${branchCode}.saral`,
        },
        { client: trx }
      )

      if (isTeachingStaff && payload.assign_classes && payload.assign_classes.length > 0) {
        for (const division_id of payload.assign_classes) {
          const clas = await Divisions.query().where('id', division_id).first()

          if (!clas) {
            await trx.rollback()
            return ctx.response.status(404).json({
              message: 'Class not found',
            })
          }

          // clas.useTransaction(trx)
          // await clas.merge({ is_assigned: true }).save()

          let already_assigned_class = await ClassTeacherMaster.query()
            .where('division_id', division_id)
            .andWhere('staff_id', staff.id)
            .first()

          if (already_assigned_class) {
            await already_assigned_class.merge({ status: 'Active' }).useTransaction(trx).save()
          } else {
            await ClassTeacherMaster.create(
              {
                academic_year: 1,
                division_id: division_id,
                staff_id: staff.id,
                status: 'Active',
              },
              { client: trx }
            )
          }
        }
      }
      if (Array.isArray(payload.policy_ids) && payload.policy_ids.length > 0) {
        await user.related('policies').attach(payload.policy_ids)
      }
      await user.load('policies')
      await trx.commit()
      return ctx.response.json(user.serialize())
    } catch (error) {
      console.log('error', error.message)
      await trx.rollback()
      return ctx.response.status(500).json({
        message: error.message,
      })
    }
  }

  async UpdateOnBoardedStaff(ctx: HttpContext) {
    const user_id = ctx.params.user_id
    const trx = await db.transaction()

    try {
      // ✅ Authorization check
      if (![1, 2, 8, 11].includes(Number(ctx.auth.user?.role_id))) {
        return ctx.response.status(401).json({
          message: 'You are not authorized to perform this action',
        })
      }

      const user = await User.query()
        .preload('staff')
        .where('id', user_id)
        .andWhere('school_id', ctx.auth.user!.school_id as number)
        .andWhereNotNull('staff_id')
        .first()

      if (!user) {
        return ctx.response.status(404).json({ message: 'User not found' })
      }

      // Academic session check removed

      const { assign_classes, unassign_classes, policy_ids, ...payload } =
        await UpdateValidatorForOnBoardTeacherAsUser.validate(ctx.request.all())

      if (assign_classes) {
        for (const division_id of assign_classes) {
          const clas = await Divisions.query().where('id', division_id).first()

          if (!clas) {
            return ctx.response.status(404).json({
              message: 'Class not found',
            })
          }

          let already_assigned_class = await ClassTeacherMaster.query()
            .where('division_id', division_id)
            .andWhere('staff_id', user.staff.id)
            .andWhere('academic_year', 1)
            .first()

          if (already_assigned_class) continue

          await ClassTeacherMaster.create(
            {
              academic_year: 1,
              division_id: division_id,
              staff_id: user.staff.id,
              status: 'Active',
            },
            { client: trx }
          )
        }
      }

      if (unassign_classes) {
        for (const division_id of unassign_classes) {
          const clas = await Divisions.query().where('id', division_id).first()

          if (!clas) {
            return ctx.response.status(404).json({
              message: 'Class not found',
            })
          }

          let already_assigned_class = await ClassTeacherMaster.query()
            .where('division_id', division_id)
            .andWhere('staff_id', user.staff.id)
            .andWhere('academic_year', 1)
            .first()

          if (already_assigned_class)
            await already_assigned_class.merge({ status: 'Inactive' }).useTransaction(trx).save()
        }
      }

      user.useTransaction(trx)
      await user.merge(payload).save()

      if (Array.isArray(policy_ids)) {
        await user.related('policies').sync(policy_ids)
      }
      await user.load('policies')
      await trx.commit()
      return ctx.response.json(user.serialize())
    } catch (error) {
      await trx.rollback()
      return ctx.response.status(500).json({
        message: error.message,
      })
    }
  }

  async deleteUser(ctx: HttpContext) {
    const user_id = ctx.params.user_id
    const currentUserId = ctx.auth.user?.id
    const currentUserRoleId = Number(ctx.auth.user?.role_id)
    const schoolId = ctx.auth.user?.school_id

    // Authorization check (Admin, Principal, IT Admin, Super Admin, Developer)
    if (![1, 2, 5, 8, 11].includes(currentUserRoleId)) {
      return ctx.response.status(401).json({
        message: 'You are not authorized to perform this action',
      })
    }

    if (Number(user_id) === Number(currentUserId)) {
      return ctx.response.status(400).json({
        message: 'You cannot delete your own account',
      })
    }

    const user = await User.query()
      .where('id', user_id)
      .andWhere('school_id', schoolId as number)
      .first()

    if (!user) {
      return ctx.response.status(404).json({ message: 'User not found' })
    }

    const trx = await db.transaction()

    try {
      // 1. If user is linked to staff, clean up staff-specific class teacher allocations
      if (user.staff_id) {
        await db
          .from('class_teacher_masters')
          .useTransaction(trx)
          .where('staff_id', user.staff_id)
          .delete()
      }

      // 2. Clean up foreign keys referencing user_id
      await db
        .from('auth_access_tokens')
        .useTransaction(trx)
        .where('tokenable_id', user.id)
        .delete()

      await db
        .from('user_policies')
        .useTransaction(trx)
        .where('user_id', user.id)
        .delete()

      await db
        .from('staff_attendance_edit_requests')
        .useTransaction(trx)
        .where('requested_by', user.id)
        .orWhere('actioned_by', user.id)
        .delete()

      await db
        .from('leave_logs')
        .useTransaction(trx)
        .where('performed_by', user.id)
        .delete()

      await db
        .from('staff_leave_applications')
        .useTransaction(trx)
        .where('applied_by', user.id)
        .update({ applied_by: null })

      await db
        .from('staff_leave_applications')
        .useTransaction(trx)
        .where('approved_by', user.id)
        .update({ approved_by: null })

      // 3. Delete the user
      user.useTransaction(trx)
      await user.delete()

      await trx.commit()
      return ctx.response.ok({ message: 'User deleted successfully' })
    } catch (error: any) {
      await trx.rollback()
      console.error('Error deleting user:', error)
      return ctx.response.status(500).json({
        message: error.message || 'Failed to delete user',
      })
    }
  }
}

