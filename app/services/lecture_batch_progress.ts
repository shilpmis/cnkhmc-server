import db from '@adonisjs/lucid/services/db'

/**
 * Per-batch progress of lecture topics.
 *
 * A subject taught in batches is taught once to each batch, so a topic is complete only when every batch
 * has had its hours. Lectures without a batch keep using the topic's own hours.
 */

/** Batch a timetable period is for (null for a whole-class lecture). */
export async function batchOfPeriod(periodsConfigId: number): Promise<string | null> {
  if (!periodsConfigId) return null
  const row = await db.from('periods_config').where('id', periodsConfigId).select('batch_name').first()
  const name = row?.batch_name ? String(row.batch_name).trim() : ''
  return name || null
}

/** Batches the timetable runs for the subject of this period in its division. */
export async function expectedBatchesForPeriod(periodsConfigId: number): Promise<string[]> {
  const period = await db
    .from('periods_config')
    .where('id', periodsConfigId)
    .select('division_id', 'subjects_division_masters_id')
    .first()
  if (!period?.subjects_division_masters_id) return []
  const rows = await db
    .from('periods_config')
    .where('subjects_division_masters_id', period.subjects_division_masters_id)
    .where('division_id', period.division_id)
    .whereNotNull('batch_name')
    .where('batch_name', '!=', '')
    .distinct('batch_name')
  return rows.map((r: any) => String(r.batch_name).trim()).filter(Boolean)
}

/** topic id -> batch name -> hours taught to that batch. */
export async function batchHoursByTopic(topicIds: number[]): Promise<Map<number, Map<string, number>>> {
  const result = new Map<number, Map<string, number>>()
  if (!topicIds.length) return result
  const rows = await db.from('lesson_plan_batch_progress').whereIn('topic_id', topicIds)
  for (const r of rows) {
    const byBatch = result.get(Number(r.topic_id)) || new Map<string, number>()
    byBatch.set(String(r.batch_name), Number(r.completed_hours) || 0)
    result.set(Number(r.topic_id), byBatch)
  }
  return result
}

/** Add taught hours to one batch of a topic. Returns the batch's new total. */
export async function addBatchHours(topicId: number, batchName: string, hours: number): Promise<number> {
  const existing = await db.from('lesson_plan_batch_progress').where({ topic_id: topicId, batch_name: batchName }).first()
  const now = new Date()
  if (existing) {
    const total = Math.round((Number(existing.completed_hours) + hours) * 100) / 100
    await db.from('lesson_plan_batch_progress').where('id', existing.id).update({ completed_hours: total, updated_at: now })
    return total
  }
  const total = Math.round(hours * 100) / 100
  await db.table('lesson_plan_batch_progress').insert({
    topic_id: topicId,
    batch_name: batchName,
    completed_hours: total,
    created_at: now,
    updated_at: now,
  })
  return total
}

/**
 * Whole-class state of a topic taught in batches: the hours every batch has reached (the lowest) and
 * whether every expected batch has had the required hours.
 */
export function wholeClassProgress(
  batchHours: Map<string, number> | undefined,
  expectedBatches: string[],
  required: number
) {
  const batches = new Set([...(batchHours?.keys() || []), ...expectedBatches])
  if (batches.size === 0) return { hours: 0, done: false }
  let lowest = Infinity
  for (const b of batches) lowest = Math.min(lowest, batchHours?.get(b) || 0)
  return { hours: Math.round(lowest * 100) / 100, done: lowest >= required - 0.01 }
}
