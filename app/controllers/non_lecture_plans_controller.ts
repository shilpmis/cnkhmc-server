import type { HttpContext } from '@adonisjs/core/http'
import vine from '@vinejs/vine'
import db from '@adonisjs/lucid/services/db'
import ExcelJS from 'exceljs'
import path from 'node:path'
import fs from 'node:fs'
// @ts-ignore
import PdfPrinterPkg from 'pdfmake/js/Printer.js'
import NonLectureTemplate from '#models/non_lecture_template'
import NonLectureTemplateTopic from '#models/non_lecture_template_topic'
import NonLecturePlanRow from '#models/non_lecture_plan_row'
import NonLectureLog from '#models/non_lecture_log'
import NonLectureTeacherAssignment from '#models/non_lecture_teacher_assignment'
import { mayManageNonLecture, maySeeNonLectureTemplate } from '#services/non_lecture_access'
import { normalizeYearLevel } from '#services/SyllabusHoursService'
import { isProxyFor } from '#services/timetable_proxy'
import {
  buildPlanWorkbook,
  batchesOfPlan,
  coverageByRow,
  hoursByBatch,
  isWholeClassBatch,
  parsePlanWorksheet,
  recalculateProgress,
  rowCoveredForAll,
  toTeachingHours,
  type PlanDocumentInput,
} from '#services/non_lecture_plan'
import {
  buildLessonPlanSheetDefinition,
  isoDate,
  lessonPlanKey,
  sheetDate,
  type LessonPlanSheet,
} from '#services/non_lecture_lp_sheet'

const PdfPrinter = PdfPrinterPkg.default || PdfPrinterPkg
const fonts = {
  Roboto: {
    normal: path.resolve(process.cwd(), 'node_modules/pdfmake/build/fonts/Roboto/Roboto-Regular.ttf'),
    bold: path.resolve(process.cwd(), 'node_modules/pdfmake/build/fonts/Roboto/Roboto-Medium.ttf'),
    italics: path.resolve(process.cwd(), 'node_modules/pdfmake/build/fonts/Roboto/Roboto-Italic.ttf'),
    bolditalics: path.resolve(process.cwd(), 'node_modules/pdfmake/build/fonts/Roboto/Roboto-MediumItalic.ttf'),
  },
}

const MAX_UPLOAD_ROWS = 2000

const text = (max: number) => vine.string().trim().maxLength(max).nullable().optional()
const rowSchema = vine.object({
  id: vine.number().optional(),
  lesson_plan_number: text(30),
  sl_no: text(30),
  competency: text(2000),
  specific_competency: text(3000),
  miller: text(80),
  content: text(5000),
  outcome: text(3000),
  bloom: text(120),
  priority: text(40),
  tl_mm: text(2000),
  assessment: text(2000),
  integration: text(2000),
  required_hours: vine.number().min(0).max(100).optional(),
})
const savePlanSchema = vine.compile(
  vine.object({
    topics: vine
      .array(
        vine.object({
          id: vine.number().optional(),
          title: vine.string().trim().minLength(1).maxLength(255),
          hours: vine.number().min(0).max(1000).optional(),
          assigned_staff_ids: vine.array(vine.number()).maxLength(100).optional(),
          rows: vine.array(rowSchema).maxLength(500).optional(),
        })
      )
      .maxLength(200),
    removed_topic_ids: vine.array(vine.number()).optional(),
    teaching_hours: vine.number().min(0).max(10000).nullable().optional(),
  })
)

/** '' becomes null so the validator treats an empty cell as "no value". */
function blankToNull(value: any): any {
  if (Array.isArray(value)) return value.map(blankToNull)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, blankToNull(v)]))
  }
  return typeof value === 'string' && value.trim() === '' ? null : value
}

const sessionLabel = (year?: number | null) => (year ? `${year}-${String(year + 1).slice(2)}` : '')

export default class NonLecturePlansController {
  /** Find the template in the caller's school; writes also need the right to change non-lecture templates. */
  private async authorize(ctx: HttpContext, write: 'create' | 'update' | null) {
    const user = ctx.auth.user!
    const template = await NonLectureTemplate.query()
      .where('id', ctx.params.id)
      .preload('class')
      .first()

    // a teacher only reaches the plans of the templates assigned to them
    if (
      !template ||
      (template.schoolId && Number(template.schoolId) !== Number(user.school_id)) ||
      !(await maySeeNonLectureTemplate(user, template.id))
    ) {
      ctx.response.notFound({ success: false, message: 'Template not found' })
      return null
    }
    if (write && !(await mayManageNonLecture(user, write))) {
      ctx.response.forbidden({ success: false, message: 'You are not allowed to change non-lecture lesson plans.' })
      return null
    }
    return template
  }

  /** 1st-year plans use their own sheet layout; decided by the subject's year, else the class name. */
  private async isFirstYear(template: NonLectureTemplate): Promise<boolean> {
    if (template.subjectId) {
      const subject = await db.from('subjects').where('id', Number(template.subjectId)).select('year').first()
      if (subject?.year) return normalizeYearLevel(subject.year) === '1st Year'
    }
    if (!template.classId) return false
    const klass = await db.from('classes').where('id', Number(template.classId)).select('class').first()
    return normalizeYearLevel(klass?.class) === '1st Year'
  }

  private headingFor(template: NonLectureTemplate): string {
    const klass = (template.class as any)?.class
    const session = sessionLabel(template.academicSessionId)
    const inner = [klass, session].filter(Boolean).join(' ')
    return inner ? `${template.title} (${inner})` : template.title
  }

  private async teacherNames(templateId: number): Promise<string[]> {
    const assignments = await NonLectureTeacherAssignment.query()
      .where('template_id', templateId)
      .where('status', 'Active')
      .preload('staff')
    const names = assignments.map((a) => `${a.staff?.first_name ?? ''} ${a.staff?.last_name ?? ''}`.trim()).filter(Boolean)
    return [...new Set(names)]
  }

  /** The plan as the screens use it: topics, rows and how much has been covered. */
  private async planView(template: NonLectureTemplate) {
    const topics = await NonLectureTemplateTopic.query()
      .where('template_id', template.id)
      .orderBy('topic_order', 'asc')
      .preload('rows', (q) => q.orderBy('row_order', 'asc'))
    const logs = await NonLectureLog.query().where('template_id', template.id)
    const batches = await batchesOfPlan(template, logs)
    const coverage = coverageByRow(logs, batches)
    const key = (name: string) => name.trim().toLowerCase()

    let totalRows = 0
    let coveredRows = 0
    const topicViews = topics.map((topic) => {
      const rows = topic.rows.map((row) => {
        const covering = logs.filter((l) => (l.rowIds || []).map(Number).includes(row.id))
        const dates = covering.map((l) => isoDate(l.date)).sort()
        return {
          ...row.serialize(),
          covered_count: covering.length,
          covered_batches: [...new Set(covering.map((l) => l.batchName).filter(Boolean))],
          // which batches have had this row, and when
          batch_status: batches.map((b) => {
            const own = covering.filter((l) => isWholeClassBatch(l.batchName) || key(String(l.batchName)) === key(b))
            const ownDates = own.map((l) => isoDate(l.date)).sort()
            return { batch: b, covered: own.length > 0, dates: ownDates }
          }),
          fully_covered: rowCoveredForAll(coverage.get(row.id), batches),
          last_covered_on: dates.length ? dates[dates.length - 1] : null,
        }
      })
      const covered = rows.filter((r) => r.fully_covered).length
      const topicHours = hoursByBatch(
        logs.filter((l) => l.topicId === topic.id),
        batches
      )
      totalRows += rows.length
      coveredRows += covered
      const requiredHours = rows.length ? topic.rows.reduce((s, r) => s + Number(r.requiredHours || 0), 0) : Number(topic.hours)
      return {
        id: topic.id,
        title: topic.title,
        assigned_staff_ids: topic.assignedStaffIds || [],
        topic_order: topic.topicOrder,
        hours: Number(topic.hours),
        required_hours: requiredHours,
        logged_hours: Number(topic.completedHours || 0),
        is_completed: topic.isCompleted,
        batch_progress: batches.map((b) => ({ batch: b, hours: Math.round((topicHours.get(key(b)) || 0) * 100) / 100 })),
        rows_total: rows.length,
        rows_covered: covered,
        percent: rows.length ? Math.round((covered / rows.length) * 100) : requiredHours > 0 ? Math.min(100, Math.round((Number(topic.completedHours || 0) / requiredHours) * 100)) : 0,
        rows,
      }
    })

    const subjectRow = template.subjectId ? await db.from('subjects').where('id', Number(template.subjectId)).first() : null

    // a batch's sheet can be exported once that batch has had all rows; the combined sheet needs every batch
    const lessonPlans = this.groupLessonPlans(topics).map((group) => {
      const covered = group.rows.filter((r) => rowCoveredForAll(coverage.get(r.row.id), batches)).length
      return {
        key: group.key,
        lesson_plan_number: group.lessonPlanNumber,
        topics: [...new Set(group.rows.map((r) => r.topic.title))],
        rows_total: group.rows.length,
        rows_covered: covered,
        ready: covered === group.rows.length,
        batches: batches.map((batch) => {
          const done = group.rows.filter((r) => coverage.get(r.row.id)?.has(batch.trim().toLowerCase())).length
          return { batch, rows_covered: done, ready: done === group.rows.length }
        }),
      }
    })

    return {
      template: {
        id: template.id,
        title: template.title,
        class_id: template.classId,
        class_name: (template.class as any)?.class ?? null,
        subject_id: template.subjectId,
        subject_name: (subjectRow?.name as string | undefined) ?? null,
        academic_session_id: template.academicSessionId,
        teaching_hours: template.teachingHours === null ? null : Number(template.teachingHours),
        total_hours: Number(template.totalHours),
        session_label: sessionLabel(template.academicSessionId),
        heading: this.headingFor(template),
        is_first_year: await this.isFirstYear(template),
        teachers: await this.teacherNames(template.id),
      },
      topics: topicViews,
      lesson_plans: lessonPlans,
      batches,
      summary: {
        topics: topicViews.length,
        topics_completed: topicViews.filter((t) => t.is_completed).length,
        rows: totalRows,
        rows_covered: coveredRows,
        percent: totalRows ? Math.round((coveredRows / totalRows) * 100) : 0,
        logged_hours: Math.round(topicViews.reduce((s, t) => s + t.logged_hours, 0) * 100) / 100,
        required_hours: Math.round(topicViews.reduce((s, t) => s + t.required_hours, 0) * 100) / 100,
      },
    }
  }

  /** The rows of each lesson plan: numbered ones in number order, then each topic's rows without a number. */
  private groupLessonPlans(topics: NonLectureTemplateTopic[]) {
    const groups = new Map<
      string,
      { key: string; lessonPlanNumber: string | null; rows: { topic: NonLectureTemplateTopic; row: NonLecturePlanRow }[] }
    >()
    for (const topic of topics) {
      for (const row of topic.rows) {
        const key = lessonPlanKey(row.lessonPlanNumber, topic.id)
        const group = groups.get(key) || {
          key,
          lessonPlanNumber: String(row.lessonPlanNumber ?? '').trim() || null,
          rows: [],
        }
        group.rows.push({ topic, row })
        groups.set(key, group)
      }
    }
    return [...groups.values()].sort((a, b) => {
      if (!a.lessonPlanNumber || !b.lessonPlanNumber) return Number(!a.lessonPlanNumber) - Number(!b.lessonPlanNumber)
      return a.lessonPlanNumber.localeCompare(b.lessonPlanNumber, undefined, { numeric: true })
    })
  }

  /** A lesson plan sheet: its rows, and the dates, teachers, conclusions and books from the diary logs. */
  private toSheet(
    group: ReturnType<NonLecturePlansController['groupLessonPlans']>[number],
    logs: NonLectureLog[]
  ): LessonPlanSheet {
    const rowIds = new Set(group.rows.map((r) => r.row.id))
    const own = logs.filter((l) => (l.rowIds || []).some((id) => rowIds.has(Number(id))))

    const byBatch = new Map<string, Set<string>>()
    for (const log of own) {
      const batch = isWholeClassBatch(log.batchName) ? '' : String(log.batchName).trim()
      byBatch.set(batch, (byBatch.get(batch) || new Set<string>()).add(sheetDate(log.date)))
    }
    const dates = [...byBatch.entries()].map(([batch, set]) => {
      const list = [...set].join(', ')
      if (batch) return `${batch}: ${list}`
      return byBatch.size > 1 ? `Whole class: ${list}` : list
    })
    const unique = (values: (string | null | undefined)[]) => [
      ...new Set(values.map((v) => String(v ?? '').trim()).filter(Boolean)),
    ]

    return {
      lessonPlanNumber: group.lessonPlanNumber,
      topicNames: unique(group.rows.map((r) => r.topic.title)),
      rows: group.rows.map(({ row }) => ({
        slNo: row.slNo,
        competency: row.competency,
        specificCompetency: row.specificCompetency,
        miller: row.miller,
        content: row.content,
        outcome: row.outcome,
        bloom: row.bloom,
        priority: row.priority,
        tlMm: row.tlMm,
        assessment: row.assessment,
        integration: row.integration,
      })),
      dates,
      teachers: unique(
        own.map((l) => [l.staff?.first_name, l.staff?.middle_name, l.staff?.last_name].filter(Boolean).join(' '))
      ),
      conclusions: unique(own.map((l) => l.conclusion)),
      referenceBooks: unique(own.map((l) => l.referenceBook)),
    }
  }

  /** "Subject - Batch: 2026", the first line of the boxed details. */
  private async subjectLine(template: NonLectureTemplate): Promise<string> {
    const subject = template.subjectId
      ? await db.from('subjects').where('id', Number(template.subjectId)).select('name').first()
      : null
    const batch = template.classId
      ? await db
          .from('classes as c')
          .join('batches as b', 'b.id', 'c.batch_id')
          .where('c.id', Number(template.classId))
          .select('b.name')
          .first()
      : null
    const name = String(subject?.name || template.title)
    return batch?.name ? `${name} - Batch: ${batch.name}` : name
  }

  /**
   * GET non-lecture-templates/by-subject/:subjectId
   * What a teacher sees when logging the diary for a timetable period of this subject: the subject's
   * non-lecture plans, limited to the topics assigned to the teacher (all topics when none are assigned).
   */
  async forSubject(ctx: HttpContext) {
    const user = ctx.auth.user!
    const templates = await NonLectureTemplate.query()
      .where('subject_id', ctx.params.subjectId)
      .where('is_active', true)
      .where((q) => q.where('school_id', Number(user.school_id)).orWhereNull('school_id'))
    const staffId = user.staff_id ? Number(user.staff_id) : null
    // a proxy teacher covering this period sees every topic, as its own teacher would
    const covering = await isProxyFor(staffId, Number(ctx.request.input('periods_config_id')), String(ctx.request.input('date', '')))
    const isTeacher = [6, 10].includes(Number(user.role_id)) && !covering

    const data = []
    for (const template of templates) {
      const topics = await NonLectureTemplateTopic.query()
        .where('template_id', template.id)
        .orderBy('topic_order', 'asc')
        .preload('rows', (q) => q.orderBy('row_order', 'asc'))
      const visible = topics.filter(
        (t) => !isTeacher || !t.assignedStaffIds.length || (staffId !== null && t.assignedStaffIds.map(Number).includes(staffId))
      )
      if (!visible.length) continue
      const logs = await NonLectureLog.query().where('template_id', template.id)
      // Rows covered, kept per batch: a row logged for one batch is still open for the others
      const batches = await batchesOfPlan(template, logs)
      const coverage = coverageByRow(logs, batches)
      const coveredByBatch: Record<string, number[]> = {}
      for (const b of batches) {
        coveredByBatch[b] = [...coverage.entries()].filter(([, set]) => set.has(b.trim().toLowerCase())).map(([id]) => id)
      }
      const covered = [...coverage.entries()].filter(([, set]) => set.size > 0).map(([id]) => id)
      data.push({
        template_id: template.id,
        batch_name: 'All',
        batches,
        covered_by_batch: coveredByBatch,
        covered_row_ids: covered,
        template: {
          id: template.id,
          title: template.title,
          activity_type: template.activityType,
          topics: visible.map((t) => ({ ...t.serialize(), rows: t.rows.map((r) => r.serialize()) })),
        },
      })
    }
    return ctx.response.ok({ success: true, data })
  }

  /** GET non-lecture-templates/:id/plan */
  async getPlan(ctx: HttpContext) {
    const template = await this.authorize(ctx, null)
    if (!template) return
    return ctx.response.ok({ success: true, data: await this.planView(template) })
  }

  /**
   * PUT non-lecture-templates/:id/plan
   * The topics listed are saved in the order given; the rows of each listed topic are replaced by the
   * rows sent. Topics that are not listed are left alone unless named in removed_topic_ids.
   */
  async savePlan(ctx: HttpContext) {
    const template = await this.authorize(ctx, 'update')
    if (!template) return

    const payload = await savePlanSchema.validate(blankToNull(ctx.request.only(['topics', 'removed_topic_ids', 'teaching_hours'])))
    const trx = await db.transaction()

    try {
      if (payload.removed_topic_ids?.length) {
        await NonLectureTemplateTopic.query({ client: trx })
          .where('template_id', template.id)
          .whereIn('id', payload.removed_topic_ids)
          .delete()
      }

      const savedTopics = await NonLectureTemplateTopic.query({ client: trx }).where('template_id', template.id)
      const savedRows = await NonLecturePlanRow.query({ client: trx }).whereIn(
        'topic_id',
        savedTopics.map((t) => t.id)
      )

      let order = 1
      // new places of existing topics, written in one query at the end instead of one per topic
      const newOrder = new Map<number, number>()
      for (const incoming of payload.topics) {
        let topic: NonLectureTemplateTopic | null = savedTopics.find((t) => t.id === incoming.id) ?? null
        if (!topic) {
          topic = await NonLectureTemplateTopic.create(
            {
              templateId: template.id,
              topicOrder: order,
              title: incoming.title,
              hours: incoming.hours ?? 1,
              activityType: template.activityType,
            },
            { client: trx }
          )
        } else {
          topic.useTransaction(trx)
          topic.merge({ title: incoming.title })
          if (topic.topicOrder !== order) newOrder.set(topic.id, order)
        }
        order++
        const staffIds = incoming.assigned_staff_ids
        const sameStaff =
          staffIds &&
          staffIds.length === (topic.assignedStaffIds || []).length &&
          staffIds.every((id, i) => Number(id) === Number(topic!.assignedStaffIds[i]))
        if (staffIds && !sameStaff) topic.assignedStaffIds = staffIds

        if (incoming.rows) {
          const existing = savedRows.filter((r) => r.topicId === topic!.id)
          const keepIds = new Set(incoming.rows.map((r) => r.id).filter(Boolean) as number[])
          const toDelete = existing.filter((r) => !keepIds.has(r.id)).map((r) => r.id)
          if (toDelete.length) await NonLecturePlanRow.query({ client: trx }).whereIn('id', toDelete).delete()

          let rowOrder = 1
          let hoursSum = 0
          for (const r of incoming.rows) {
            const values = {
              rowOrder: rowOrder++,
              lessonPlanNumber: r.lesson_plan_number ?? null,
              slNo: r.sl_no ?? null,
              competency: r.competency ?? null,
              specificCompetency: r.specific_competency ?? null,
              miller: r.miller ?? null,
              content: r.content ?? null,
              outcome: r.outcome ?? null,
              bloom: r.bloom ?? null,
              priority: r.priority ?? null,
              tlMm: r.tl_mm ?? null,
              assessment: r.assessment ?? null,
              integration: r.integration ?? null,
              requiredHours: r.required_hours ?? 1,
            }
            hoursSum += Number(values.requiredHours)
            const current = r.id ? existing.find((x) => x.id === r.id) : null
            if (current) {
              current.useTransaction(trx)
              current.merge(values)
              await current.save()
            } else {
              await NonLecturePlanRow.create({ ...values, topicId: topic.id, isCompleted: false, completedHours: 0 }, { client: trx })
            }
          }
          // a topic with rows is as long as its rows add up to
          const hours = incoming.rows.length ? Math.round(hoursSum * 100) / 100 : incoming.hours
          if (hours !== undefined && Number(topic.hours) !== Number(hours)) topic.hours = hours
        } else if (incoming.hours !== undefined && Number(topic.hours) !== Number(incoming.hours)) {
          topic.hours = incoming.hours
        }
        if (topic.$isDirty) await topic.save()
      }

      if (newOrder.size) {
        const ids = [...newOrder.keys()]
        await trx.rawQuery(
          `UPDATE non_lecture_template_topics SET topic_order = CASE id ${ids.map(() => 'WHEN ? THEN ?').join(' ')} END, updated_at = ? WHERE id IN (${ids.map(() => '?').join(', ')})`,
          [...ids.flatMap((id) => [id, newOrder.get(id)!]), new Date(), ...ids]
        )
      }

      const all = await NonLectureTemplateTopic.query({ client: trx }).where('template_id', template.id)
      template.useTransaction(trx)
      template.totalHours = Math.round(all.reduce((s, t) => s + Number(t.hours || 0), 0) * 100) / 100
      if (payload.teaching_hours !== undefined) template.teachingHours = toTeachingHours(payload.teaching_hours)
      await template.save()

      await trx.commit()
    } catch (error: any) {
      await trx.rollback()
      console.error('NonLecturePlansController.savePlan error:', error)
      return ctx.response.status(500).json({ success: false, message: 'Failed to save the lesson plan: ' + error.message })
    }

    await recalculateProgress(template.id)
    return ctx.response.ok({ success: true, message: 'Lesson plan saved', data: await this.planView(template) })
  }

  /**
   * POST non-lecture-templates/:id/plan/upload   (multipart: file, replace_rows=true|false)
   * Reads the lesson plan sheet. A topic with the same title is updated, a new title is added.
   */
  async uploadPlan(ctx: HttpContext) {
    const template = await this.authorize(ctx, 'create')
    if (!template) return

    const file = ctx.request.file('file', { extnames: ['xlsx'], size: '10mb' })
    if (!file) return ctx.response.badRequest({ success: false, message: 'Please choose an .xlsx file.' })
    if (!file.isValid) return ctx.response.badRequest({ success: false, message: file.errors.map((e) => e.message).join(', ') })

    const replaceRows = String(ctx.request.input('replace_rows', 'true')) !== 'false'

    const workbook = new ExcelJS.Workbook()
    try {
      await workbook.xlsx.readFile(file.tmpPath!)
    } catch {
      return ctx.response.badRequest({ success: false, message: 'The file could not be read as an Excel workbook.' })
    }

    const topicsFound: ReturnType<typeof parsePlanWorksheet>['topics'] = []
    const warnings: string[] = []
    for (const ws of workbook.worksheets) {
      if (ws.rowCount === 0) continue
      const parsed = parsePlanWorksheet(ws)
      topicsFound.push(...parsed.topics)
      warnings.push(...parsed.warnings)
    }
    const totalRows = topicsFound.reduce((s, t) => s + t.rows.length, 0)
    if (totalRows === 0) {
      return ctx.response.badRequest({
        success: false,
        message: 'No lesson plan rows were found. Download the template, fill the rows under the heads and upload it again.',
        warnings,
      })
    }
    if (totalRows > MAX_UPLOAD_ROWS) {
      return ctx.response.badRequest({ success: false, message: `A file can hold up to ${MAX_UPLOAD_ROWS} rows.` })
    }

    // blocks of the sheet with the same topic name are one topic
    const titleKey = (title: string) => title.trim().toLowerCase()
    const incoming = new Map<string, { title: string; rows: (typeof topicsFound)[number]['rows'] }>()
    for (const found of topicsFound) {
      if (found.rows.length === 0) continue
      const title = found.title.slice(0, 255)
      const block = incoming.get(titleKey(title))
      if (block) block.rows.push(...found.rows)
      else incoming.set(titleKey(title), { title, rows: [...found.rows] })
    }
    const sumHours = (rows: { requiredHours: number }[]) => Math.round(rows.reduce((s, r) => s + Number(r.requiredHours), 0) * 100) / 100

    // rows are written in batches: one query per row takes minutes for a long syllabus and the request times out
    const trx = await db.transaction()
    let created = 0
    let updated = 0
    let imported = 0
    try {
      const topicsOfPlan = () => NonLectureTemplateTopic.query({ client: trx }).where('template_id', template.id)
      let topics = await topicsOfPlan()
      const known = new Set(topics.map((t) => titleKey(t.title)))
      let nextOrder = topics.reduce((m, t) => Math.max(m, t.topicOrder), 0) + 1
      const now = new Date()

      const fresh = [...incoming.entries()].filter(([key]) => !known.has(key)).map(([, block]) => block)
      created = fresh.length
      updated = incoming.size - fresh.length
      if (fresh.length) {
        await trx.table('non_lecture_template_topics').multiInsert(
          fresh.map((block) => ({
            template_id: template.id,
            topic_order: nextOrder++,
            title: block.title,
            hours: sumHours(block.rows),
            activity_type: template.activityType,
            created_at: now,
            updated_at: now,
          }))
        )
        topics = await topicsOfPlan()
      }

      const topicByTitle = new Map<string, NonLectureTemplateTopic>()
      for (const topic of topics) {
        if (!topicByTitle.has(titleKey(topic.title))) topicByTitle.set(titleKey(topic.title), topic)
      }
      const existingIds = [...incoming.keys()].filter((key) => known.has(key)).map((key) => topicByTitle.get(key)!.id)
      if (replaceRows && existingIds.length) await NonLecturePlanRow.query({ client: trx }).whereIn('topic_id', existingIds).delete()
      // rows that stay when the sheet is added below them
      const kept = !replaceRows && existingIds.length ? await NonLecturePlanRow.query({ client: trx }).whereIn('topic_id', existingIds) : []

      const inserts: Record<string, any>[] = []
      for (const [key, block] of incoming) {
        const topic = topicByTitle.get(key)!
        const before = kept.filter((row) => row.topicId === topic.id)
        const start = before.reduce((m, row) => Math.max(m, row.rowOrder), 0)
        block.rows.forEach((r, i) => {
          inserts.push({
            topic_id: topic.id,
            row_order: start + i + 1,
            lesson_plan_number: r.lessonPlanNumber?.slice(0, 30) ?? null,
            sl_no: (r.slNo ?? String(i + 1)).slice(0, 30),
            competency: r.competency?.slice(0, 2000) ?? null,
            specific_competency: r.specificCompetency?.slice(0, 3000) ?? null,
            miller: r.miller?.slice(0, 80) ?? null,
            content: r.content?.slice(0, 5000) ?? null,
            outcome: r.outcome?.slice(0, 3000) ?? null,
            bloom: r.bloom?.slice(0, 120) ?? null,
            priority: r.priority?.slice(0, 40) ?? null,
            tl_mm: r.tlMm?.slice(0, 2000) ?? null,
            assessment: r.assessment?.slice(0, 2000) ?? null,
            integration: r.integration?.slice(0, 2000) ?? null,
            required_hours: r.requiredHours,
            is_completed: false,
            completed_hours: 0,
            created_at: now,
            updated_at: now,
          })
        })
        imported += block.rows.length

        const hours = Math.round((sumHours(block.rows) + before.reduce((s, row) => s + Number(row.requiredHours), 0)) * 100) / 100
        if (known.has(key) && Number(topic.hours) !== hours) {
          topic.useTransaction(trx)
          topic.hours = hours
          await topic.save()
        } else {
          topic.hours = hours
        }
      }
      for (let i = 0; i < inserts.length; i += 250) {
        await trx.table('non_lecture_plan_rows').multiInsert(inserts.slice(i, i + 250))
      }

      template.useTransaction(trx)
      template.totalHours = Math.round(topics.reduce((s, t) => s + Number(t.hours || 0), 0) * 100) / 100
      await template.save()
      await trx.commit()
    } catch (error: any) {
      await trx.rollback()
      console.error('NonLecturePlansController.uploadPlan error:', error)
      return ctx.response.status(500).json({ success: false, message: 'Failed to import the lesson plan: ' + (error.sqlMessage || error.message) })
    }

    await recalculateProgress(template.id)
    return ctx.response.ok({
      success: true,
      message: `Imported ${imported} row(s): ${created} new topic(s), ${updated} topic(s) updated.`,
      warnings,
      data: await this.planView(template),
    })
  }

  /** GET non-lecture-templates/plan-template?template_id=  A blank sheet with the heads. */
  async downloadTemplate(ctx: HttpContext) {
    const user = ctx.auth.user!
    let heading = 'Subject (Class Year)'
    let firstYear = false
    const templateId = ctx.request.input('template_id')
    if (templateId) {
      const template = await NonLectureTemplate.query().where('id', templateId).preload('class').first()
      if (
        template &&
        (!template.schoolId || Number(template.schoolId) === Number(user.school_id)) &&
        (await maySeeNonLectureTemplate(user, template.id))
      ) {
        heading = this.headingFor(template)
        firstYear = await this.isFirstYear(template)
      }
    }
    const wb = await buildPlanWorkbook({ heading, firstYear, topics: [] })
    const buffer = Buffer.from(await wb.xlsx.writeBuffer())
    ctx.response.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    ctx.response.header('Content-Disposition', 'attachment; filename="non-lecture-lesson-plan-template.xlsx"')
    return ctx.response.send(buffer)
  }

  /**
   * GET non-lecture-templates/:id/plan/export?format=xlsx|pdf&lp_number=&topic_id=&lesson_plan=&batch=
   * The PDF is laid out like the lecture lesson plan sheet. With lesson_plan (a key from the plan view) it is
   * that one lesson plan, allowed once it is fully covered (for the given batch, or for every batch when no
   * batch is given); without it, every lesson plan, one per page.
   */
  async exportPlan(ctx: HttpContext) {
    const template = await this.authorize(ctx, null)
    if (!template) return

    const format = String(ctx.request.input('format', 'xlsx')).toLowerCase() === 'pdf' ? 'pdf' : 'xlsx'
    const lpNumber = ctx.request.input('lp_number')
    const topicId = ctx.request.input('topic_id')
    const lessonPlan = String(ctx.request.input('lesson_plan') || '')
    // only for the sheet of one lesson plan
    const batch = lessonPlan ? String(ctx.request.input('batch') || '').trim() : ''

    const topicsQuery = NonLectureTemplateTopic.query()
      .where('template_id', template.id)
      .orderBy('topic_order', 'asc')
      .preload('rows', (q) => q.orderBy('row_order', 'asc'))
    if (topicId) topicsQuery.where('id', topicId)
    const topics = await topicsQuery

    // when each batch was taught a row, so the export shows the same topic taught on different dates
    const planLogs = await NonLectureLog.query().where('template_id', template.id).orderBy('date', 'asc')
    const taughtOn = (rowId: number) => {
      const byBatch = new Map<string, string[]>()
      for (const l of planLogs) {
        if (!(l.rowIds || []).map(Number).includes(rowId)) continue
        const batch = isWholeClassBatch(l.batchName) ? 'Whole class' : String(l.batchName).trim()
        const dates = byBatch.get(batch) || []
        dates.push(isoDate(l.date))
        byBatch.set(batch, dates)
      }
      return [...byBatch.entries()].map(([b, d]) => b + ': ' + d.join(', ')).join('; ')
    }

    const input: PlanDocumentInput = {
      heading: this.headingFor(template),
      firstYear: await this.isFirstYear(template),
      lessonPlanNumber: lpNumber ? String(lpNumber) : null,
      date: null,
      teacherName: (await this.teacherNames(template.id)).join(', '),
      topics: topics
        .map((t) => ({
          title: t.title,
          rows: t.rows
            .filter((r) => !lpNumber || String(r.lessonPlanNumber ?? '') === String(lpNumber))
            .map((r) => ({
              slNo: r.slNo,
              competency: r.competency,
              specificCompetency: r.specificCompetency,
              miller: r.miller,
              content: r.content,
              outcome: r.outcome,
              bloom: r.bloom,
              priority: r.priority,
              tlMm: r.tlMm,
              assessment: r.assessment,
              integration: r.integration,
              taught: taughtOn(r.id),
            })),
        }))
        .filter((t) => !lpNumber || t.rows.length > 0),
    }

    const safeName = template.title.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60) || 'plan'

    if (format === 'xlsx') {
      const wb = await buildPlanWorkbook(input)
      const buffer = Buffer.from(await wb.xlsx.writeBuffer())
      ctx.response.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      ctx.response.header('Content-Disposition', `attachment; filename="${safeName}_lesson_plan.xlsx"`)
      return ctx.response.send(buffer)
    }

    const logs = await NonLectureLog.query()
      .where('template_id', template.id)
      .orderBy('date', 'asc')
      .orderBy('id', 'asc')
      .preload('staff')
    let groups = this.groupLessonPlans(topics)
    if (lpNumber) groups = groups.filter((g) => g.lessonPlanNumber === String(lpNumber))
    if (lessonPlan) {
      groups = groups.filter((g) => g.key === lessonPlan)
      if (!groups.length) {
        return ctx.response.notFound({ success: false, message: 'This lesson plan has no rows.' })
      }
      const batches = await batchesOfPlan(template, logs)
      const wanted = batch ? batches.filter((b) => b.toLowerCase() === batch.toLowerCase()) : batches
      if (batch && !wanted.length) {
        return ctx.response.notFound({ success: false, message: 'This plan has no such batch.' })
      }
      const coverage = coverageByRow(logs, batches)
      if (!groups[0].rows.every((r) => rowCoveredForAll(coverage.get(r.row.id), wanted))) {
        return ctx.response.badRequest({
          success: false,
          message: `This lesson plan can be exported once all of its rows have been taught to ${batch ? wanted[0] : 'every batch'}.`,
        })
      }
    }
    // a batch's sheet shows its own sessions and those held for the whole class
    const sheetLogs = batch
      ? logs.filter((l) => isWholeClassBatch(l.batchName) || String(l.batchName).trim().toLowerCase() === batch.toLowerCase())
      : logs
    const sheets = groups.map((group) => this.toSheet(group, sheetLogs))
    // a plan without rows still prints one empty sheet
    if (!sheets.length) {
      sheets.push({
        lessonPlanNumber: null,
        topicNames: topics.map((t) => t.title),
        rows: [],
        dates: [],
        teachers: [],
        conclusions: [],
        referenceBooks: [],
      })
    }

    let logo: string | null = null
    try {
      const logoPath = path.resolve(process.cwd(), 'resources/logo.jpg')
      if (fs.existsSync(logoPath)) logo = `data:image/jpeg;base64,${fs.readFileSync(logoPath).toString('base64')}`
    } catch {
      logo = null
    }

    const printer = new PdfPrinter(fonts, fs as any, { resolve: () => {}, resolved: () => Promise.resolve() })
    const definition = buildLessonPlanSheetDefinition(
      { subjectLine: await this.subjectLine(template), firstYear: !!input.firstYear, sheets },
      logo
    )
    const pdfDoc = await (printer as any).createPdfKitDocument(definition)
    const chunks: Buffer[] = []
    pdfDoc.on('data', (chunk: Buffer) => chunks.push(chunk))
    const done = new Promise<Buffer>((resolve, reject) => {
      pdfDoc.on('end', () => resolve(Buffer.concat(chunks)))
      pdfDoc.on('error', reject)
    })
    pdfDoc.end()
    const pdf = await done

    ctx.response.header('Content-Type', 'application/pdf')
    const suffix = lessonPlan
      ? `_LP_${groups[0].lessonPlanNumber || groups[0].rows[0].topic.id}${batch ? `_${batch}` : ''}`
      : ''
    ctx.response.header(
      'Content-Disposition',
      `attachment; filename="${safeName}_lesson_plan${suffix.replace(/[^a-zA-Z0-9._-]+/g, '_')}.pdf"`
    )
    return ctx.response.send(pdf)
  }
}
