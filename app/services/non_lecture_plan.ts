import ExcelJS from 'exceljs'
import NonLectureTemplateTopic from '#models/non_lecture_template_topic'
import NonLecturePlanRow from '#models/non_lecture_plan_row'
import NonLectureLog from '#models/non_lecture_log'
import NonLectureTemplate from '#models/non_lecture_template'
import NonLectureTeacherAssignment from '#models/non_lecture_teacher_assignment'
import db from '@adonisjs/lucid/services/db'

/**
 * Non-lecture lesson plan: the sheet layout, reading it, writing it, and keeping progress.
 *
 * Sheet layout (one block per topic):
 *   <Subject> (<Class> <Year>) Non-Lecture Lesson Plan Number :- <n>  Date:- <date>  Teacher Name : <name>
 *   Topic : <topic>
 *   Sl. No | Domain of Competency | Subject Area | Millers Level | SLO | Blooms Domain/ Guilbert's Level |
 *   Priority | T-L Methods | Formative Assessment | Integration
 *   <rows...>
 */

export interface PlanHead {
  key: keyof PlanRowInput
  label: string
  width: number
}

/** The heads, in sheet order. */
export const PLAN_HEADS: PlanHead[] = [
  { key: 'slNo', label: 'Sl. No', width: 8 },
  { key: 'competency', label: 'Domain of Competency', width: 24 },
  { key: 'content', label: 'Subject Area', width: 34 },
  { key: 'miller', label: 'Millers Level', width: 14 },
  { key: 'outcome', label: 'SLO', width: 30 },
  { key: 'bloom', label: "Blooms Domain/ Guilbert's Level", width: 22 },
  { key: 'priority', label: 'Priority', width: 12 },
  { key: 'tlMm', label: 'T-L Methods', width: 22 },
  { key: 'assessment', label: 'Formative Assessment', width: 22 },
  { key: 'integration', label: 'Integration', width: 20 },
]

/** The 1st-year sheet: an extra "Specific Competencies" column, and "Gilbert's Level". */
export const FIRST_YEAR_PLAN_HEADS: PlanHead[] = [
  { key: 'slNo', label: 'Sl. No', width: 8 },
  { key: 'competency', label: 'Domain of Competency', width: 24 },
  { key: 'content', label: 'Subject Area', width: 34 },
  { key: 'specificCompetency', label: 'Specific Competencies', width: 34 },
  { key: 'miller', label: 'Millers Level', width: 14 },
  { key: 'outcome', label: 'SLO', width: 30 },
  { key: 'bloom', label: "Gilbert's Level", width: 22 },
  { key: 'priority', label: 'Priority', width: 12 },
  { key: 'tlMm', label: 'T-L Methods', width: 22 },
  { key: 'assessment', label: 'Formative Assessment', width: 22 },
  { key: 'integration', label: 'Integration', width: 20 },
]

/** The sheet layout used by a plan: 1st year has its own, every other year shares one. */
export const headsForYear = (firstYear: boolean | undefined) => (firstYear ? FIRST_YEAR_PLAN_HEADS : PLAN_HEADS)

export interface PlanRowInput {
  slNo: string | null
  competency: string | null
  specificCompetency: string | null
  miller: string | null
  content: string | null
  outcome: string | null
  bloom: string | null
  priority: string | null
  tlMm: string | null
  assessment: string | null
  integration: string | null
  lessonPlanNumber: string | null
  requiredHours: number
}

export interface ParsedTopic {
  title: string
  rows: PlanRowInput[]
}

export interface ParsedPlan {
  topics: ParsedTopic[]
  warnings: string[]
}

const clean = (value: unknown): string =>
  String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')

export function cellText(cell: ExcelJS.Cell): string {
  const v: any = cell.value
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') {
    if (v instanceof Date) return v.toISOString().slice(0, 10)
    if (Array.isArray(v.richText)) return v.richText.map((r: any) => r.text).join('').trim()
    if (v.text !== undefined) return String(v.text).trim()
    if (v.result !== undefined) return String(v.result).trim()
    return ''
  }
  return String(v).trim()
}

/** Which plan field a column heading belongs to, or null. */
export function headKeyFor(heading: string): keyof PlanRowInput | 'hours' | null {
  const c = clean(heading)
  if (!c) return null
  if (['slno', 'sino', 'srno', 'sno', 'code'].includes(c)) return 'slNo'
  if (c.includes('specificcompet')) return 'specificCompetency'
  if (c.includes('competency')) return 'competency'
  if (c.includes('miller')) return 'miller'
  if (c.includes('content') || c.includes('subjectarea') || c === 'subject' || c === 'topicarea') return 'content'
  if (c.includes('slo') || c.includes('outcome') || c.includes('learningobjective')) return 'outcome'
  if (c.includes('bloom') || c.includes('guilbert') || c.includes('gilbert')) return 'bloom'
  if (c.includes('priority')) return 'priority'
  if (c.includes('tl') || c.includes('method') || c.includes('media')) return 'tlMm'
  if (c.includes('assessment') || c.includes('formative')) return 'assessment'
  if (c.includes('integration')) return 'integration'
  // "Hours", "Hrs", "Hours Required", "No. of Hours", "Duration (hrs)" ...
  if (c === 'hrs' || c.includes('hour') || c.includes('duration')) return 'hours'
  return null
}

/**
 * Hours from a sheet cell: "2", "1.5", "1,5", "1.5 hrs", "1:30" (hours:minutes) or "45 min".
 * Returns null when the cell holds no usable number.
 */
export function parseHoursCell(text: string): number | null {
  const t = text.trim().toLowerCase().replace(',', '.')
  const clock = /^(\d{1,3}):(\d{2})$/.exec(t)
  if (clock) return Number(clock[1]) + Number(clock[2]) / 60
  const num = /^(\d+(?:\.\d+)?)/.exec(t)
  if (!num) return null
  const value = Number(num[1])
  if (!Number.isFinite(value) || value <= 0) return null
  return /min/.test(t) ? value / 60 : value
}

const emptyRow = (): PlanRowInput => ({
  slNo: null,
  competency: null,
  specificCompetency: null,
  miller: null,
  content: null,
  outcome: null,
  bloom: null,
  priority: null,
  tlMm: null,
  assessment: null,
  integration: null,
  lessonPlanNumber: null,
  requiredHours: 1,
})

/** Lesson plan number from a title line such as "... Non-Lecture Lesson Plan Number :- 3 Date:- ..." */
export function lessonPlanNumberFrom(text: string): string | null {
  const m = /lesson\s*plan\s*(?:number|no\.?)\s*:?\s*-?\s*(.*)$/i.exec(text.replace(/\s+/g, ' '))
  if (!m) return null
  const value = m[1].split(/date\s*:|teacher\s*name/i)[0].replace(/^[:\-\s]+|[:\-\s]+$/g, '').trim()
  return value || null
}

/**
 * The topic name of a "topic row": one cell merged across the sheet (e.g. "Total RBC Count" over all the
 * columns), with the sub-topic rows below it. Returns null for any other row. A merged cell reports its
 * text in every column it covers, so such a row would otherwise be read as a data row.
 * `skip` is true for the second and later rows of a topic cell that is also merged downwards.
 */
function mergedTopicRow(row: ExcelJS.Row, texts: string[]): { title: string; skip: boolean } | null {
  const filled = texts.map((t, i) => (t === '' ? 0 : i + 1)).filter(Boolean)
  if (filled.length < 3) return null
  const cells = filled.map((c) => row.getCell(c))
  if (!cells.every((c) => c.isMerged)) return null
  const master = cells[0].master
  if (!cells.every((c) => c.master.address === master.address)) return null
  return { title: texts[filled[0] - 1].replace(/\s+/g, ' ').trim(), skip: Number(master.row) !== row.number }
}

/** How many rows a (possibly vertically merged) cell covers. */
function rowsCovered(ws: ExcelJS.Worksheet, cell: ExcelJS.Cell, column: number): number {
  if (!cell.isMerged) return 1
  const master = cell.master.address
  let count = 0
  for (let r = Number(cell.master.row); r <= ws.rowCount; r++) {
    const next = ws.getRow(r).getCell(column)
    if (!next.isMerged || next.master.address !== master) break
    count++
  }
  return Math.max(1, count)
}

/**
 * Read a worksheet in the sheet layout. Understands several topic blocks in one sheet, a heading row
 * anywhere in the sheet (one for every topic, or a single one at the top), merged cells, and a lesson plan
 * number in the title line.
 */
export function parsePlanWorksheet(ws: ExcelJS.Worksheet): ParsedPlan {
  const warnings: string[] = []
  const topics: ParsedTopic[] = []
  let current: ParsedTopic | null = null
  let columnMap: Record<number, keyof PlanRowInput | 'hours'> | null = null
  let lessonPlanNumber: string | null = null
  let headingLine = ''
  // after a "Topic :" line the topic's own heading row may follow; when it does not, the one above stays
  let headingMayFollow = false

  const maxCol = Math.max(ws.columnCount, 12)

  for (let r = 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r)
    const texts: string[] = []
    for (let c = 1; c <= maxCol; c++) texts.push(cellText(row.getCell(c)))
    const nonEmpty = texts.filter((t) => t !== '')
    if (nonEmpty.length === 0) continue

    const first = nonEmpty[0]

    // Title line: carries the lesson plan number, and closes the block above it
    if (/lesson\s*plan\s*(number|no)/i.test(first)) {
      lessonPlanNumber = lessonPlanNumberFrom(first)
      columnMap = null
      continue
    }

    // "Topic : ..." line starts a new topic
    const topicMatch = /^topic\s*:?\s*-?\s*(.*)$/i.exec(first)
    if (topicMatch && !texts.some((t) => /competency/i.test(t))) {
      current = { title: topicMatch[1].trim() || `Topic ${topics.length + 1}`, rows: [] }
      topics.push(current)
      headingMayFollow = true
      continue
    }

    // A topic name merged across the sheet starts a new topic; the rows below are its sub-topics.
    // Checked before the heading row: the repeated text of a merged cell must not look like headings.
    const merged = mergedTopicRow(row, texts)
    if (merged) {
      if (merged.skip) continue
      current = { title: merged.title, rows: [] }
      topics.push(current)
      continue
    }

    // The heading row repeated under a later topic is not a data row
    if (columnMap && headingLine && texts.join('|').toLowerCase() === headingLine) continue

    // Heading row: needs at least Competency or Content plus one more known head
    const heads = texts.map((t) => headKeyFor(t))
    const known = heads.filter(Boolean)
    // with a heading already known, only a row of short labels replaces it: syllabus text is never taken for one
    const mayBeHeading = !columnMap || (headingMayFollow && nonEmpty.every((t) => t.length <= 40))
    if (mayBeHeading && known.length >= 3 && (heads.includes('competency') || heads.includes('content'))) {
      columnMap = {}
      heads.forEach((h, i) => {
        if (h && !Object.values(columnMap!).includes(h)) columnMap![i + 1] = h
      })
      headingLine = texts.join('|').toLowerCase()
      headingMayFollow = false
      continue
    }

    // Data row
    if (columnMap) {
      headingMayFollow = false
      // rows that come before any topic name get a numbered topic
      if (!current) {
        current = { title: `Topic ${topics.length + 1}`, rows: [] }
        topics.push(current)
      }
      const item = emptyRow()
      item.lessonPlanNumber = lessonPlanNumber
      let any = false
      for (const [colStr, key] of Object.entries(columnMap)) {
        const text = texts[Number(colStr) - 1] ?? ''
        if (!text) continue
        if (key === 'hours') {
          const hours = parseHoursCell(text)
          // one hours cell merged over several sub-topics is shared between them, not counted for each
          const span = rowsCovered(ws, row.getCell(Number(colStr)), Number(colStr))
          if (hours !== null) item.requiredHours = Math.round((hours / span) * 100) / 100
          else warnings.push(`Row ${r}: the hours value "${text}" was not understood, so 1 hour is used.`)
          continue
        }
        ;(item as any)[key] = text
        any = true
      }
      if (any) current.rows.push(item)
    }
  }

  if (topics.length === 0) warnings.push('No topic or heading row was found. Use the downloaded template.')
  for (const t of topics) if (t.rows.length === 0) warnings.push(`Topic "${t.title}" has no rows.`)
  return { topics, warnings }
}

export interface PlanBlock {
  title: string
  /** `taught` (export only): when each batch was taught the row, e.g. "Batch A: 03 Mar 2026; Batch B: 05 Mar 2026" */
  rows: Array<Partial<Record<keyof PlanRowInput | 'taught', any>>>
}

const TAUGHT_HEAD = { label: 'Taught (batch: date)', width: 26 }
/** The sheet's heads, plus a trailing "Taught" column when the export carries batch dates. */
const headsFor = (input: PlanDocumentInput) => {
  const withTaught = input.topics.some((t) => t.rows.some((r) => r.taught))
  const heads = headsForYear(input.firstYear)
  return { heads, withTaught, count: heads.length + (withTaught ? 1 : 0) }
}

export interface PlanDocumentInput {
  /** e.g. "Organon of Medicine (4th BHMS 2026-27)" */
  heading: string
  lessonPlanNumber?: string | null
  date?: string | null
  teacherName?: string | null
  /** Use the 1st-year sheet layout */
  firstYear?: boolean
  topics: PlanBlock[]
}

const titleLine = (input: PlanDocumentInput) =>
  `${input.heading} Non-Lecture Lesson Plan Number :- ${input.lessonPlanNumber ?? ''}   Date:- ${input.date ?? ''}   Teacher Name : ${input.teacherName ?? ''}`.replace(/\s+/g, ' ')

/** Excel in the sheet layout (a blank one when topics have no rows). */
export async function buildPlanWorkbook(input: PlanDocumentInput): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Non-Lecture Lesson Plan', {
    pageSetup: {
      orientation: 'landscape',
      paperSize: 9,
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      margins: { left: 0.7, right: 0.7, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 },
    },
    views: [{ zoomScale: 70, zoomScaleNormal: 70 }],
  })
  const { heads, withTaught, count: columnCount } = headsFor(input)
  heads.forEach((h, i) => (ws.getColumn(i + 1).width = h.width))
  if (withTaught) ws.getColumn(heads.length + 1).width = TAUGHT_HEAD.width

  const border: Partial<ExcelJS.Borders> = {
    top: { style: 'thin' },
    left: { style: 'thin' },
    bottom: { style: 'thin' },
    right: { style: 'thin' },
  }
  let r = 1
  const topics = input.topics.length ? input.topics : [{ title: '', rows: [] }]

  for (const topic of topics) {
    ws.mergeCells(r, 1, r, columnCount)
    const t = ws.getCell(r, 1)
    t.value = titleLine(input)
    t.font = { bold: true, size: 12, name: 'Calibri' }
    t.alignment = { vertical: 'middle', wrapText: true }
    t.border = border
    ws.getRow(r).height = 33.95
    r++

    ws.mergeCells(r, 1, r, columnCount)
    const tp = ws.getCell(r, 1)
    tp.value = `Topic : ${topic.title}`
    tp.font = { bold: true, size: 11, name: 'Calibri' }
    tp.border = { top: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } }
    r++

    heads.forEach((h, i) => {
      const c = ws.getCell(r, i + 1)
      c.value = h.label
      c.font = { bold: true, size: 12, name: 'Times New Roman', family: 1 }
      c.alignment = { vertical: 'middle', wrapText: true }
      c.border = border
    })
    if (withTaught) {
      const c = ws.getCell(r, heads.length + 1)
      c.value = TAUGHT_HEAD.label
      c.font = { bold: true, size: 12, name: 'Times New Roman', family: 1 }
      c.alignment = { vertical: 'middle', wrapText: true }
      c.border = border
    }
    ws.getRow(r).height = 31.5
    r++

    const rows = topic.rows
    rows.forEach((row, idx) => {
      heads.forEach((h, i) => {
        const c = ws.getCell(r, i + 1)
        const value = (row as any)[h.key] ?? (h.key === 'slNo' && topic.rows.length ? String(idx + 1) : '')
        c.value = value === null ? '' : value
        c.alignment = { vertical: 'top', wrapText: true }
        c.border = border
      })
      if (withTaught) {
        const c = ws.getCell(r, heads.length + 1)
        c.value = (row as any).taught ?? ''
        c.alignment = { vertical: 'top', wrapText: true }
        c.border = border
      }
      r++
    })
    r++ // blank line between topics
  }
  return wb
}

// ─────────────────────────── progress ───────────────────────────

/** A log with no batch, or "All", was held for the whole class. */
export const isWholeClassBatch = (name: string | null | undefined) => {
  const key = String(name ?? '').trim().toLowerCase()
  return key === '' || key === 'all'
}
const batchKey = (name: string) => name.trim().toLowerCase()

/**
 * The batches a non-lecture plan is conducted in: those of its teacher assignments, those the timetable
 * runs for its subject and class, and any batch that has already been logged. Matched by name, ignoring
 * case, so "Batch A" and "batch a" are one batch.
 */
export async function batchesOfPlan(template: NonLectureTemplate, logs: NonLectureLog[]): Promise<string[]> {
  const labels = new Map<string, string>()
  const add = (name: string | null | undefined) => {
    if (isWholeClassBatch(name)) return
    const clean = String(name).trim()
    if (!labels.has(batchKey(clean))) labels.set(batchKey(clean), clean)
  }

  const assignments = await NonLectureTeacherAssignment.query().where('template_id', template.id).where('status', 'Active')
  assignments.forEach((a) => add(a.batchName))

  if (template.subjectId && template.classId) {
    try {
      const query = db
        .from('periods_config as pc')
        .join('subjects_division_masters as sdm', 'sdm.id', 'pc.subjects_division_masters_id')
        .join('divisions as d', 'd.id', 'pc.division_id')
        .join('class_day_config as cdc', 'pc.class_day_config_id', 'cdc.id')
        .join('school_timetable_config as stc', 'cdc.school_timetable_config_id', 'stc.id')
        .where('sdm.subject_id', template.subjectId)
        .where('d.class_id', template.classId)
        .whereNotNull('pc.batch_name')
        .distinct('pc.batch_name')
      if (template.academicSessionId) query.where('stc.academic_year', template.academicSessionId)
      const rows = await query
      rows.forEach((r: any) => add(r.batch_name))
    } catch {
      // the timetable is only a hint; assignments and logs still define the batches
    }
  }

  logs.forEach((l) => add(l.batchName))
  return [...labels.values()]
}

/** row id -> keys of the batches that have covered it. A whole-class log covers every batch. */
export function coverageByRow(logs: NonLectureLog[], batches: string[]) {
  const covered = new Map<number, Set<string>>()
  const everyBatch = batches.map(batchKey)
  for (const log of logs) {
    const keys = isWholeClassBatch(log.batchName) ? everyBatch : [batchKey(String(log.batchName))]
    for (const id of log.rowIds || []) {
      const set = covered.get(Number(id)) || new Set<string>()
      keys.forEach((k) => set.add(k))
      // a whole-class log in a plan without batches still marks the row
      if (!keys.length) set.add('')
      covered.set(Number(id), set)
    }
  }
  return covered
}

/** True when the row has been covered for every batch (or at all, when the plan has no batches). */
export const rowCoveredForAll = (covered: Set<string> | undefined, batches: string[]) =>
  !!covered && covered.size > 0 && batches.every((b) => covered.has(batchKey(b)))

/** Hours each batch has had of a topic: its own sessions plus whole-class sessions. */
export function hoursByBatch(topicLogs: NonLectureLog[], batches: string[]) {
  const result = new Map<string, number>()
  for (const b of batches) result.set(batchKey(b), 0)
  for (const log of topicLogs) {
    const hours = Number(log.hoursSpent || 0)
    if (isWholeClassBatch(log.batchName)) {
      for (const k of result.keys()) result.set(k, (result.get(k) || 0) + hours)
    } else {
      const k = batchKey(String(log.batchName))
      result.set(k, (result.get(k) || 0) + hours)
    }
  }
  return result
}

/**
 * Recalculate what has been covered, from the diary logs. Derived data, so a deleted or edited log
 * automatically reverses its effect. The class is taught in batches, so everything is worked out per batch:
 *  - a plan row is covered when every batch has a log that lists it
 *  - a topic's logged hours is what its slowest batch has had; it is complete when all its rows are
 *    covered (or, for a topic without rows, when every batch has reached its hours)
 */
export async function recalculateProgress(templateId: number): Promise<void> {
  const template = await NonLectureTemplate.find(templateId)
  const topics = await NonLectureTemplateTopic.query().where('template_id', templateId)
  if (!template || topics.length === 0) return
  const logs = await NonLectureLog.query().where('template_id', templateId).orderBy('date', 'asc').orderBy('id', 'asc')
  const batches = await batchesOfPlan(template, logs)
  const coverage = coverageByRow(logs, batches)
  // one read for all topics: a long syllabus has well over a hundred of them
  const allRows = await NonLecturePlanRow.query().whereIn(
    'topic_id',
    topics.map((t) => t.id)
  )

  for (const topic of topics) {
    const topicLogs = logs.filter((l) => l.topicId === topic.id)
    const rows = allRows.filter((x) => x.topicId === topic.id)
    const rowIdsOfTopic = new Set(rows.map((x) => x.id))

    // the latest log that covered each row supplies its conclusion and reference book
    const coveredBy = new Map<number, NonLectureLog>()
    for (const log of logs) {
      for (const id of log.rowIds || []) {
        if (rowIdsOfTopic.has(Number(id))) coveredBy.set(Number(id), log)
      }
    }

    for (const row of rows) {
      const log = coveredBy.get(row.id)
      const covered = rowCoveredForAll(coverage.get(row.id), batches)
      const wanted = {
        isCompleted: covered,
        completedHours: covered ? Number(row.requiredHours) : 0,
        conclusion: log?.conclusion ?? null,
        referenceBook: log?.referenceBook ?? null,
      }
      if (
        Boolean(row.isCompleted) !== wanted.isCompleted ||
        Number(row.completedHours) !== wanted.completedHours ||
        (row.conclusion ?? null) !== wanted.conclusion ||
        (row.referenceBook ?? null) !== wanted.referenceBook
      ) {
        row.merge(wanted)
        await row.save()
      }
    }

    const perBatch = hoursByBatch(topicLogs, batches)
    const slowest = batches.length ? Math.min(...perBatch.values()) : topicLogs.reduce((sum, l) => sum + Number(l.hoursSpent || 0), 0)
    const logged = Math.round(slowest * 100) / 100
    const complete =
      rows.length > 0
        ? rows.every((x) => rowCoveredForAll(coverage.get(x.id), batches))
        : logged >= Number(topic.hours) - 0.01
    if (Number(topic.completedHours) !== logged || Boolean(topic.isCompleted) !== complete) {
      topic.merge({ completedHours: logged, isCompleted: complete })
      await topic.save()
    }
  }
}

/** Teaching hours allotted to a non-lecture subject; empty or invalid input clears the allotment. */
export const toTeachingHours = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null
  const hours = Number(value)
  return Number.isFinite(hours) && hours >= 0 ? Math.round(hours * 100) / 100 : null
}
