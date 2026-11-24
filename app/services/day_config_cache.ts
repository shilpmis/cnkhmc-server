import db from '@adonisjs/lucid/services/db'

/**
 * Class-day config ids of a school timetable, kept for a short time.
 *
 * Checking a teacher or a lab for one period needs "every day-config of this timetable (for this weekday)".
 * A timetable save checks many periods, and every check asked the database the same question again
 * (tens of thousands of identical queries). These rows change only when a class is first set up for the
 * timetable, so a short cache answers the repeats; it is cleared whenever a day-config is created or deleted.
 */
const TTL_MS = 30_000

type Entry = { at: number; ids: number[] }
const weekCache = new Map<number, Entry>()
const dayCache = new Map<string, Entry>()

const fresh = (entry: Entry | undefined) => !!entry && Date.now() - entry.at < TTL_MS

/** Every class-day config id of a school timetable (the whole week, all classes). */
export async function weekConfigIdsFor(schoolTimetableConfigId: number): Promise<number[]> {
  const hit = weekCache.get(schoolTimetableConfigId)
  if (hit && fresh(hit)) return hit.ids
  const rows = await db.from('class_day_config').where('school_timetable_config_id', schoolTimetableConfigId).select('id')
  const ids = rows.map((r: any) => Number(r.id))
  weekCache.set(schoolTimetableConfigId, { at: Date.now(), ids })
  return ids
}

/** The class-day config ids of one weekday of a school timetable (all classes). */
export async function sameDayConfigIdsFor(schoolTimetableConfigId: number, day: string): Promise<number[]> {
  const key = `${schoolTimetableConfigId}|${day}`
  const hit = dayCache.get(key)
  if (hit && fresh(hit)) return hit.ids
  const rows = await db
    .from('class_day_config')
    .where('school_timetable_config_id', schoolTimetableConfigId)
    .where('day', day)
    .select('id')
  const ids = rows.map((r: any) => Number(r.id))
  dayCache.set(key, { at: Date.now(), ids })
  return ids
}

/** Call after a class-day config is created or deleted. */
export function clearDayConfigCache() {
  weekCache.clear()
  dayCache.clear()
}
