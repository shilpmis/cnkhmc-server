import db from '@adonisjs/lucid/services/db'
import { DateTime } from 'luxon'

/**
 * Proxy (substitute) teachers. On one date a period of the weekly timetable is taken by another teacher,
 * usually because its own teacher is absent. The weekly timetable is never changed: a proxy only says who
 * teaches that period on that date.
 */

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const

/** "mon".."sat" for a YYYY-MM-DD date ("sun" on Sundays, when there are no periods). */
export const weekdayOf = (date: string) => DAYS[DateTime.fromISO(date).weekday % 7]

export const isDate = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && DateTime.fromISO(value).isValid

/** YYYY-MM-DD of a stored date (the driver returns a Date). */
export const dateKey = (value: unknown): string => {
  if (value instanceof Date) {
    const m = String(value.getMonth() + 1).padStart(2, '0')
    return `${value.getFullYear()}-${m}-${String(value.getDate()).padStart(2, '0')}`
  }
  return String(value ?? '').slice(0, 10)
}

export interface DayPeriod {
  id: number
  division_id: number
  class_id: number
  class_name: string | null
  period_order: number
  start_time: string | null
  end_time: string | null
  batch_name: string | null
  subjects_division_masters_id: number | null
  subject_id: number | null
  subject_name: string | null
  staff_id: number | null
  staff_name: string | null
  academic_year: number
}

const name = (r: any) => [r.first_name, r.middle_name, r.last_name].filter(Boolean).join(' ').trim() || null

/** Every teaching period of the live timetable on that weekday, in one query. */
export async function periodsOnDay(day: string, academicYear?: number | null): Promise<DayPeriod[]> {
  const query = db
    .from('periods_config as pc')
    .join('class_day_config as cdc', 'cdc.id', 'pc.class_day_config_id')
    .join('school_timetable_config as stc', 'stc.id', 'cdc.school_timetable_config_id')
    .leftJoin('divisions as d', 'd.id', 'pc.division_id')
    .leftJoin('classes as c', 'c.id', 'd.class_id')
    .leftJoin('subjects_division_masters as sdm', 'sdm.id', 'pc.subjects_division_masters_id')
    .leftJoin('subjects as s', 's.id', 'sdm.subject_id')
    .leftJoin('staff_enrollments as se', 'se.id', 'pc.staff_enrollment_id')
    .leftJoin('staff as st', 'st.id', 'se.staff_id')
    .where('cdc.day', day)
    .where((q) => q.where('pc.is_break', false).orWhereNull('pc.is_break'))
    .select(
      'pc.id',
      'pc.division_id',
      'd.class_id',
      'c.class as class_name',
      'pc.period_order',
      'pc.start_time',
      'pc.end_time',
      'pc.batch_name',
      'pc.subjects_division_masters_id',
      'sdm.subject_id',
      's.name as subject_name',
      'se.staff_id',
      'st.first_name',
      'st.middle_name',
      'st.last_name',
      'stc.academic_year'
    )
    .orderBy('pc.period_order', 'asc')
  if (academicYear) query.where('stc.academic_year', academicYear)
  const rows = await query
  return rows.map((r: any) => ({
    id: r.id,
    division_id: r.division_id,
    class_id: r.class_id,
    class_name: r.class_name ?? null,
    period_order: r.period_order,
    start_time: r.start_time ? String(r.start_time).slice(0, 5) : null,
    end_time: r.end_time ? String(r.end_time).slice(0, 5) : null,
    batch_name: r.batch_name ?? null,
    subjects_division_masters_id: r.subjects_division_masters_id ?? null,
    subject_id: r.subject_id ?? null,
    subject_name: r.subject_name ?? null,
    staff_id: r.staff_id ?? null,
    staff_name: name(r),
    academic_year: r.academic_year,
  }))
}

/** Two periods overlap when their times overlap; without times, when they have the same order. */
export const overlaps = (a: DayPeriod, b: DayPeriod) => {
  if (a.start_time && a.end_time && b.start_time && b.end_time) {
    return a.start_time < b.end_time && b.start_time < a.end_time
  }
  return a.period_order === b.period_order
}

export interface ProxyRow {
  id: number
  date: string
  periods_config_id: number
  division_id: number | null
  period_order: number | null
  batch_name: string | null
  /** the subject the proxy teaches (the period's own subject unless the admin chose another) */
  subjects_division_masters_id: number | null
  original_staff_id: number | null
  proxy_staff_id: number
  reason: string | null
}

/** The proxies of one date. */
export async function proxiesOn(date: string, schoolId?: number | null): Promise<ProxyRow[]> {
  const query = db.from('timetable_proxies').where('date', date)
  if (schoolId) query.where((q) => q.where('school_id', schoolId).orWhereNull('school_id'))
  const rows = await query
  return rows.map((r: any) => ({ ...r, date: dateKey(r.date) }))
}

/**
 * The period of that date a proxy stands for. Matched by its id, or (when the live timetable has been
 * rebuilt since) by class, order and batch on that weekday.
 */
export const periodOfProxy = (proxy: ProxyRow, periods: DayPeriod[]) =>
  periods.find((p) => p.id === Number(proxy.periods_config_id)) ||
  periods.find(
    (p) =>
      p.division_id === Number(proxy.division_id) &&
      p.period_order === Number(proxy.period_order) &&
      (p.batch_name ?? '') === (proxy.batch_name ?? '')
  )

/**
 * Who teaches each period on that date: its own teacher, or the proxy. Periods given to a proxy say so.
 */
export async function scheduleOn(date: string, academicYear?: number | null, schoolId?: number | null) {
  const periods = await periodsOnDay(weekdayOf(date), academicYear)
  const proxies = await proxiesOn(date, schoolId)
  const byPeriod = new Map<number, ProxyRow>()
  for (const proxy of proxies) {
    const period = periodOfProxy(proxy, periods)
    if (period) byPeriod.set(period.id, proxy)
  }
  return periods.map((p) => {
    const proxy = byPeriod.get(p.id)
    return { ...p, teacher_staff_id: proxy ? Number(proxy.proxy_staff_id) : p.staff_id, proxy: proxy ?? null }
  })
}

export interface DutyRow {
  id: number
  staff_id: number
  date: string
  start_time: string
  end_time: string
  duty_type: string
  notes: string | null
}

/** Duties (supervision and the like) of one date. Times as HH:MM. */
export async function dutiesOn(date: string, schoolId?: number | null): Promise<DutyRow[]> {
  const query = db.from('teacher_duties').where('date', date).orderBy('start_time', 'asc')
  if (schoolId) query.where((q) => q.where('school_id', schoolId).orWhereNull('school_id'))
  const rows = await query
  return rows.map((r: any) => ({
    ...r,
    date: dateKey(r.date),
    start_time: String(r.start_time).slice(0, 5),
    end_time: String(r.end_time).slice(0, 5),
  }))
}

/** Does the duty take the teacher away during this period? Without period times, never. */
export const dutyOverlaps = (duty: { start_time: string; end_time: string }, period: DayPeriod) =>
  !!period.start_time && !!period.end_time && duty.start_time < period.end_time && period.start_time < duty.end_time

/**
 * Why this teacher cannot take the period on that date, or null when they can: they teach (or cover)
 * another class at the same time, or are on a duty such as supervision then.
 */
export function clashFor(
  staffId: number,
  period: DayPeriod,
  schedule: Awaited<ReturnType<typeof scheduleOn>>,
  duties: DutyRow[] = []
): string | null {
  const duty = duties.find((d) => Number(d.staff_id) === Number(staffId) && dutyOverlaps(d, period))
  if (duty) return `is on ${duty.duty_type} from ${duty.start_time} to ${duty.end_time}`
  const busy = schedule.find(
    (p) => p.id !== period.id && Number(p.teacher_staff_id) === Number(staffId) && overlaps(p, period)
  )
  if (!busy) return null
  const what = `${busy.subject_name || 'a period'} (${busy.class_name || 'another class'}${busy.batch_name ? `, ${busy.batch_name}` : ''})`
  return busy.proxy
    ? `already covers ${what} at ${busy.start_time ?? `period ${busy.period_order}`}`
    : `teaches ${what} at ${busy.start_time ?? `period ${busy.period_order}`}`
}

/**
 * Is this staff member the proxy for that period on that date? Used where a teacher may only act on their
 * own classes (attendance, assigned topics), so a proxy can act too.
 */
export async function isProxyFor(staffId: number | null | undefined, periodsConfigId: number, date: string): Promise<boolean> {
  return !!(await proxyRowFor(staffId, periodsConfigId, date))
}

/** The proxy row that gives this staff member that period on that date, if any. */
async function proxyRowFor(staffId: number | null | undefined, periodsConfigId: number, date: string) {
  if (!staffId || !periodsConfigId || !isDate(date)) return null
  const period = await db.from('periods_config').where('id', periodsConfigId).select('id', 'division_id', 'period_order', 'batch_name').first()
  if (!period) return null
  const proxies = await db.from('timetable_proxies').where('date', date).where('proxy_staff_id', staffId)
  return (
    proxies.find((p: any) => Number(p.periods_config_id) === Number(period.id)) ||
    proxies.find(
      (p: any) =>
        Number(p.division_id) === Number(period.division_id) &&
        Number(p.period_order) === Number(period.period_order) &&
        (p.batch_name ?? '') === (period.batch_name ?? '')
    ) ||
    null
  )
}

/**
 * The subject a proxy teaches in that period on that date: the admin may give the proxy another subject of
 * the class than the period's own (e.g. the proxy teaches their own subject). Null when the staff member is
 * not the proxy for that period then.
 */
export async function proxySubjectFor(staffId: number | null | undefined, periodsConfigId: number, date: string) {
  const proxy = await proxyRowFor(staffId, periodsConfigId, date)
  if (!proxy?.subjects_division_masters_id) return null
  const sdm = await db.from('subjects_division_masters').where('id', proxy.subjects_division_masters_id).select('id', 'subject_id').first()
  return sdm?.subject_id ? { subjectsDivisionMastersId: Number(sdm.id), subjectId: Number(sdm.subject_id) } : null
}

/** The subjects taught in a class (division) in an academic session: the choices for a proxy's subject. */
export async function subjectsOfDivision(divisionIds: number[], academicYear?: number | null) {
  if (!divisionIds.length) return []
  const query = db
    .from('subjects_division_masters as sdm')
    .join('subjects as s', 's.id', 'sdm.subject_id')
    .whereIn('sdm.division_id', divisionIds)
    .where((q) => q.where('sdm.status', 'Active').orWhereNull('sdm.status'))
    .select('sdm.id', 'sdm.division_id', 'sdm.academic_year', 'sdm.subject_id', 's.name as subject_name', 'sdm.code_for_division')
    .orderBy('s.name', 'asc')
  if (academicYear) query.where('sdm.academic_year', academicYear)
  return (await query).map((r: any) => ({
    id: Number(r.id),
    division_id: Number(r.division_id),
    academic_year: Number(r.academic_year),
    subject_id: Number(r.subject_id),
    subject_name: r.subject_name as string,
    code: (r.code_for_division as string | null) ?? null,
  }))
}

/** Does this staff member cover any period of that class and subject on that date? (for attendance) */
export async function coversSubjectOn(staffId: number | null | undefined, divisionId: number, subjectId: number, date: string) {
  if (!staffId || !isDate(date)) return false
  const proxies = await db.from('timetable_proxies').where('date', date).where('proxy_staff_id', staffId).where('division_id', divisionId)
  if (!proxies.length) return false
  const sdmIds = proxies.map((p: any) => p.subjects_division_masters_id).filter(Boolean)
  if (!sdmIds.length) return false
  const match = await db.from('subjects_division_masters').whereIn('id', sdmIds).where('subject_id', subjectId).first()
  return !!match
}
