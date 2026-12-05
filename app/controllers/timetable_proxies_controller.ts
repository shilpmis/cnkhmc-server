import type { HttpContext } from '@adonisjs/core/http'
import db from '@adonisjs/lucid/services/db'
import Access from '#services/access_control'
import PeriodsConfig from '#models/PeriodsConfig'
import SubjectDivisionMaster from '#models/SubjectDivisionMaster'
import {
  clashFor,
  dateKey,
  dutiesOn,
  dutyOverlaps,
  isDate,
  periodOfProxy,
  periodsOnDay,
  scheduleOn,
  subjectsOfDivision,
  weekdayOf,
} from '#services/timetable_proxy'

/** Roles that run the timetable (Admin, Principal, Clerk, Super Admin, Developer), or a template granting it. */
const TIMETABLE_ROLE_IDS = [1, 2, 4, 8, 11]

const staffName = (r: any) => [r.first_name, r.middle_name, r.last_name].filter(Boolean).join(' ').trim()

export default class TimetableProxiesController {
  private async mayAssign(ctx: HttpContext) {
    if (await Access.allows(ctx.auth.user!, 'update', 'Timetable', TIMETABLE_ROLE_IDS)) return true
    ctx.response.forbidden({ success: false, message: 'You are not allowed to assign proxy teachers.' })
    return false
  }

  /**
   * GET timetable/proxies?date=YYYY-MM-DD&academic_session_id=
   * Every period of that date with who teaches it (its teacher or a proxy), and the teaching staff who can be
   * chosen, so the screen can offer only teachers who are free at that time.
   */
  async day(ctx: HttpContext) {
    const date = String(ctx.request.input('date', ''))
    if (!isDate(date)) return ctx.response.badRequest({ success: false, message: 'Choose a date.' })
    const academicYear = Number(ctx.request.input('academic_session_id')) || null
    const schoolId = Number(ctx.auth.user!.school_id) || null

    const schedule = await scheduleOn(date, academicYear, schoolId)
    const duties = await dutiesOn(date, schoolId)
    const staffIds = [
      ...new Set([...schedule.flatMap((p) => [p.staff_id, p.proxy?.proxy_staff_id]), ...duties.map((d) => d.staff_id)].filter(Boolean)),
    ]
    const teachers = await db
      .from('staff')
      .leftJoin('staff_role_master as sm', 'sm.id', 'staff.staff_role_id')
      .where((q) => {
        q.where('sm.is_teaching_role', 1)
        // hospital doctors who take lectures can stand in too
        q.orWhere((m) => m.where('staff.staff_type', 'Hospital Staff').whereRaw('LOWER(staff.staff_category) = ?', ['medical']))
        if (staffIds.length) q.orWhereIn('staff.id', staffIds as number[])
      })
      .where((q) => q.where('staff.is_active', true).orWhereNull('staff.is_active'))
      .if(schoolId, (q) => q.where('staff.school_id', schoolId!))
      .select('staff.id', 'staff.first_name', 'staff.middle_name', 'staff.last_name', 'sm.role as designation')
      .orderBy('staff.first_name', 'asc')
    const nameOf = new Map<number, string>(teachers.map((t: any) => [Number(t.id), staffName(t)]))

    // the subjects of each class, so the proxy can be given another subject than the period's own
    const subjects = await subjectsOfDivision([...new Set(schedule.map((p) => Number(p.division_id)).filter(Boolean))])
    const subjectsFor = (p: (typeof schedule)[number]) =>
      subjects.filter((s) => s.division_id === Number(p.division_id) && s.academic_year === Number(p.academic_year))
    const subjectName = new Map<number, string>(subjects.map((s) => [s.id, s.subject_name]))

    // the subjects each teacher is assigned in these classes (by the timetable or the subject-teacher list), so a
    // proxy is offered the subject they teach there
    const teacherSubjects = new Map<number, Set<number>>()
    const sdmIds = subjects.map((s) => s.id)
    if (sdmIds.length) {
      const fromTimetable = await db
        .from('periods_config as pc')
        .join('staff_enrollments as se', 'se.id', 'pc.staff_enrollment_id')
        .whereIn('pc.subjects_division_masters_id', sdmIds)
        .distinct('se.staff_id', 'pc.subjects_division_masters_id as sdm_id')
      const fromAssignments = await db
        .from('subjects_division_staff_masters as sdsm')
        .join('staff_enrollments as se', 'se.id', 'sdsm.staff_enrollment_id')
        .whereIn('sdsm.subjects_division_id', sdmIds)
        .where((q) => q.where('sdsm.status', 'Active').orWhereNull('sdsm.status'))
        .distinct('se.staff_id', 'sdsm.subjects_division_id as sdm_id')
      for (const r of [...fromTimetable, ...fromAssignments]) {
        const staff = Number(r.staff_id)
        if (!teacherSubjects.has(staff)) teacherSubjects.set(staff, new Set())
        teacherSubjects.get(staff)!.add(Number(r.sdm_id))
      }
    }

    return ctx.response.ok({
      success: true,
      date,
      day: weekdayOf(date),
      duties: duties.map((d) => ({ ...d, staff_name: nameOf.get(Number(d.staff_id)) ?? null })),
      periods: schedule.map((p) => ({
        ...p,
        subjects: subjectsFor(p).map((s) => ({ id: s.id, subject_id: s.subject_id, name: s.subject_name, code: s.code })),
        // its own teacher is on a duty during this period, so it needs a proxy
        own_teacher_duty: duties.find((d) => Number(d.staff_id) === Number(p.staff_id) && dutyOverlaps(d, p))?.duty_type ?? null,
        proxy: p.proxy
          ? {
              id: p.proxy.id,
              proxy_staff_id: Number(p.proxy.proxy_staff_id),
              proxy_name: nameOf.get(Number(p.proxy.proxy_staff_id)) ?? null,
              reason: p.proxy.reason,
              // the subject the proxy teaches in this period
              subjects_division_masters_id: p.proxy.subjects_division_masters_id
                ? Number(p.proxy.subjects_division_masters_id)
                : p.subjects_division_masters_id,
              subject_name: p.proxy.subjects_division_masters_id
                ? (subjectName.get(Number(p.proxy.subjects_division_masters_id)) ?? null)
                : p.subject_name,
            }
          : null,
      })),
      teachers: teachers.map((t: any) => ({
        id: Number(t.id),
        name: staffName(t),
        designation: t.designation ?? null,
        // subject assignments (subjects_division_masters ids) of this teacher in the classes of that day
        subject_ids: [...(teacherSubjects.get(Number(t.id)) ?? [])],
      })),
    })
  }

  /**
   * POST timetable/proxies  { date, periods_config_id, proxy_staff_id, subjects_division_masters_id?, reason? }
   * Gives one period of that date to another teacher. Replaces an earlier proxy of the same period. The proxy
   * teaches the period's own subject unless another subject of that class is chosen.
   */
  async store(ctx: HttpContext) {
    if (!(await this.mayAssign(ctx))) return
    const user = ctx.auth.user!
    const date = String(ctx.request.input('date', ''))
    const periodId = Number(ctx.request.input('periods_config_id'))
    const proxyStaffId = Number(ctx.request.input('proxy_staff_id'))
    const reason = String(ctx.request.input('reason', '') || '').trim().slice(0, 255) || null
    const chosenSubject = Number(ctx.request.input('subjects_division_masters_id')) || null
    if (!isDate(date) || !periodId || !proxyStaffId) {
      return ctx.response.badRequest({ success: false, message: 'Choose the date, the period and the proxy teacher.' })
    }

    const row = await PeriodsConfig.query().where('id', periodId).preload('period_config_class_day').first()
    if (!row) return ctx.response.notFound({ success: false, message: 'This period is no longer in the timetable. Reload the page.' })
    const day = weekdayOf(date)
    if ((row as any).period_config_class_day?.day !== day) {
      return ctx.response.badRequest({ success: false, message: 'This period is not held on the chosen date.' })
    }

    const schedule = await scheduleOn(date, null, Number(user.school_id) || null)
    const period = schedule.find((p) => p.id === periodId)
    if (!period) return ctx.response.badRequest({ success: false, message: 'This period is not held on the chosen date.' })
    if (Number(period.staff_id) === proxyStaffId) {
      return ctx.response.badRequest({ success: false, message: 'Choose a teacher other than the period’s own teacher.' })
    }
    const staff = await db.from('staff').where('id', proxyStaffId).select('id', 'first_name', 'middle_name', 'last_name', 'school_id').first()
    if (!staff || (user.school_id && staff.school_id && Number(staff.school_id) !== Number(user.school_id))) {
      return ctx.response.badRequest({ success: false, message: 'Teacher not found.' })
    }
    const clash = clashFor(proxyStaffId, period, schedule, await dutiesOn(date, Number(user.school_id) || null))
    if (clash) {
      return ctx.response.conflict({ success: false, message: `${staffName(staff)} ${clash}. Choose a teacher who is free then.` })
    }

    const existing = period.proxy
    // the subject: the one chosen (a subject of this class in this session), else the earlier choice, else the period's own
    let subjectId = existing?.subjects_division_masters_id ? Number(existing.subjects_division_masters_id) : period.subjects_division_masters_id
    if (chosenSubject) {
      const subject = await db
        .from('subjects_division_masters')
        .where('id', chosenSubject)
        .where('division_id', period.division_id)
        .where('academic_year', period.academic_year)
        .first()
      if (!subject) return ctx.response.badRequest({ success: false, message: 'Choose a subject taught in this class.' })
      subjectId = Number(subject.id)
    }

    const values = {
      school_id: user.school_id ?? null,
      date,
      academic_year: period.academic_year,
      periods_config_id: period.id,
      division_id: period.division_id,
      period_order: period.period_order,
      batch_name: period.batch_name,
      subjects_division_masters_id: subjectId,
      original_staff_id: period.staff_id,
      proxy_staff_id: proxyStaffId,
      reason,
      created_by: user.id,
      updated_at: new Date(),
    }
    // changing only the teacher keeps the reason given earlier
    if (existing && !reason) values.reason = existing.reason
    if (existing) {
      await db.from('timetable_proxies').where('id', existing.id).update(values)
    } else {
      // the same period may already have a proxy saved under its old id (timetable rebuilt since)
      await db.from('timetable_proxies').where('date', date).where('periods_config_id', period.id).delete()
      await db.table('timetable_proxies').insert({ ...values, created_at: new Date() })
    }
    return ctx.response.ok({ success: true, message: `${staffName(staff)} will take this period on ${date}.` })
  }

  /**
   * POST timetable/duties  { date, staff_id, start_time, end_time, duty_type?, notes? }
   * Records a duty such as supervision. Refused when the teacher covers a period as proxy in that time.
   */
  async storeDuty(ctx: HttpContext) {
    if (!(await this.mayAssign(ctx))) return
    const user = ctx.auth.user!
    const date = String(ctx.request.input('date', ''))
    const staffId = Number(ctx.request.input('staff_id'))
    const time = (key: string) => {
      const value = String(ctx.request.input(key, '') || '').slice(0, 5)
      return /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : null
    }
    const start = time('start_time')
    const end = time('end_time')
    const dutyType = String(ctx.request.input('duty_type', '') || '').trim().slice(0, 60) || 'Supervision'
    const notes = String(ctx.request.input('notes', '') || '').trim().slice(0, 255) || null
    if (!isDate(date) || !staffId || !start || !end) {
      return ctx.response.badRequest({ success: false, message: 'Choose the date, the teacher and the time of the duty.' })
    }
    if (start >= end) return ctx.response.badRequest({ success: false, message: 'The duty must end after it starts.' })
    const staff = await db.from('staff').where('id', staffId).select('id', 'first_name', 'middle_name', 'last_name', 'school_id').first()
    if (!staff || (user.school_id && staff.school_id && Number(staff.school_id) !== Number(user.school_id))) {
      return ctx.response.badRequest({ success: false, message: 'Teacher not found.' })
    }

    const schoolId = Number(user.school_id) || null
    const existing = await dutiesOn(date, schoolId)
    const sameTime = existing.find((d) => Number(d.staff_id) === staffId && d.start_time < end && start < d.end_time)
    if (sameTime) {
      return ctx.response.conflict({
        success: false,
        message: `${staffName(staff)} already has ${sameTime.duty_type} from ${sameTime.start_time} to ${sameTime.end_time}.`,
      })
    }
    const covering = (await scheduleOn(date, null, schoolId)).find(
      (p) => p.proxy && Number(p.proxy.proxy_staff_id) === staffId && dutyOverlaps({ start_time: start, end_time: end }, p)
    )
    if (covering) {
      return ctx.response.conflict({
        success: false,
        message: `${staffName(staff)} covers ${covering.subject_name || 'a period'} (${covering.class_name}) at ${covering.start_time} as proxy. Give that period to someone else first.`,
      })
    }

    await db.table('teacher_duties').insert({
      school_id: user.school_id ?? null,
      staff_id: staffId,
      date,
      start_time: start,
      end_time: end,
      duty_type: dutyType,
      notes,
      created_by: user.id,
      created_at: new Date(),
      updated_at: new Date(),
    })
    return ctx.response.ok({ success: true, message: `${dutyType} recorded for ${staffName(staff)}, ${start}–${end}.` })
  }

  /** DELETE timetable/duties/:id */
  async destroyDuty(ctx: HttpContext) {
    if (!(await this.mayAssign(ctx))) return
    const user = ctx.auth.user!
    const query = db.from('teacher_duties').where('id', Number(ctx.params.id))
    if (user.school_id) query.where((q) => q.where('school_id', user.school_id!).orWhereNull('school_id'))
    const deleted = await query.delete()
    if (!deleted) return ctx.response.notFound({ success: false, message: 'Duty not found.' })
    return ctx.response.ok({ success: true, message: 'Duty removed.' })
  }

  /** DELETE timetable/proxies/:id  The period goes back to its own teacher. */
  async destroy(ctx: HttpContext) {
    if (!(await this.mayAssign(ctx))) return
    const user = ctx.auth.user!
    const query = db.from('timetable_proxies').where('id', Number(ctx.params.id))
    if (user.school_id) query.where((q) => q.where('school_id', user.school_id!).orWhereNull('school_id'))
    const deleted = await query.delete()
    if (!deleted) return ctx.response.notFound({ success: false, message: 'Proxy not found.' })
    return ctx.response.ok({ success: true, message: 'The period is back with its own teacher.' })
  }

  /**
   * GET timetable/proxies/mine?from=YYYY-MM-DD&to=YYYY-MM-DD
   * For the signed-in teacher: periods they cover as proxy (shaped like their own timetable periods, so the
   * same screens can log them), and their own periods given to someone else.
   */
  async mine(ctx: HttpContext) {
    const user = ctx.auth.user!
    const staffId = Number(user.staff_id)
    const from = String(ctx.request.input('from', ''))
    const to = String(ctx.request.input('to', ''))
    if (!staffId) return ctx.response.ok({ success: true, covering: [], given_away: [], duties: [] })
    if (!isDate(from) || !isDate(to) || to < from) return ctx.response.badRequest({ success: false, message: 'Choose a date range.' })

    const rows = await db
      .from('timetable_proxies')
      .whereBetween('date', [from, to])
      .where((q) => q.where('proxy_staff_id', staffId).orWhere('original_staff_id', staffId))
    const covering: any[] = []
    const givenAway: any[] = []
    const names = new Map<number, string>()
    const ids = [...new Set(rows.flatMap((r: any) => [r.proxy_staff_id, r.original_staff_id]).filter(Boolean))]
    if (ids.length) {
      for (const s of await db.from('staff').whereIn('id', ids).select('id', 'first_name', 'middle_name', 'last_name')) {
        names.set(Number(s.id), staffName(s))
      }
    }

    const periodsByDay = new Map<string, Awaited<ReturnType<typeof periodsOnDay>>>()
    for (const r of rows) {
      const date = dateKey(r.date)
      const day = weekdayOf(date)
      if (!periodsByDay.has(day)) periodsByDay.set(day, await periodsOnDay(day))
      const period = periodOfProxy({ ...r, date }, periodsByDay.get(day)!)
      if (!period) continue
      if (Number(r.proxy_staff_id) === staffId) {
        const full = await PeriodsConfig.query()
          .where('id', period.id)
          .preload('lab')
          .preload('period_config_subject', (q) => q.preload('subject'))
          .preload('period_config_class_day', (q) => q.preload('class'))
          .first()
        if (!full) continue
        const plain: any = full.serialize()
        const ownSubject = plain.period_config_subject?.subject?.name ?? null
        // the proxy logs the subject they were given, which may differ from the period's own
        if (r.subjects_division_masters_id && Number(r.subjects_division_masters_id) !== Number(full.subjects_division_masters_id)) {
          const given = await SubjectDivisionMaster.query().where('id', Number(r.subjects_division_masters_id)).preload('subject').first()
          if (given) {
            plain.period_config_subject = given.serialize()
            plain.subjects_division_masters_id = given.id
          }
        }
        covering.push({
          ...plain,
          proxy: {
            id: r.id,
            date,
            day,
            original_staff_id: r.original_staff_id,
            original_name: names.get(Number(r.original_staff_id)) ?? null,
            reason: r.reason,
            own_subject_name: ownSubject,
            subject_name: plain.period_config_subject?.subject?.name ?? null,
          },
        })
      } else {
        givenAway.push({
          periods_config_id: period.id,
          date,
          day,
          proxy_staff_id: Number(r.proxy_staff_id),
          proxy_name: names.get(Number(r.proxy_staff_id)) ?? null,
          reason: r.reason,
        })
      }
    }
    const duties = (await db.from('teacher_duties').where('staff_id', staffId).whereBetween('date', [from, to]).orderBy('start_time')).map(
      (d: any) => ({
        id: d.id,
        date: dateKey(d.date),
        start_time: String(d.start_time).slice(0, 5),
        end_time: String(d.end_time).slice(0, 5),
        duty_type: d.duty_type,
        notes: d.notes,
      })
    )
    return ctx.response.ok({ success: true, covering, given_away: givenAway, duties })
  }
}
