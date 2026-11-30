import { headsForYear, type PlanRowInput } from '#services/non_lecture_plan'

/**
 * The non-lecture "Lesson Plan sheet" PDF, in the same design as the lecture lesson plan export: college
 * heading, a boxed details section, the syllabus grid, then Conclusion, Reference Book and HOD signature.
 */

export interface LessonPlanSheet {
  /** null when the rows carry no lesson plan number */
  lessonPlanNumber: string | null
  topicNames: string[]
  rows: Array<Partial<Record<keyof PlanRowInput, any>>>
  /** one entry per batch, e.g. "Batch A: 03/03/26 & 05/03/26" */
  dates: string[]
  teachers: string[]
  conclusions: string[]
  referenceBooks: string[]
}

export interface LessonPlanSheetDocument {
  /** e.g. "Human Physiology - Batch: 2026" */
  subjectLine: string
  firstYear: boolean
  sheets: LessonPlanSheet[]
}

/** Which lesson plan a row belongs to: its number, or its topic when it has none. */
export const lessonPlanKey = (lpNumber: string | null | undefined, topicId: number) => {
  const number = String(lpNumber ?? '').trim()
  return number ? `lp:${number}` : `topic:${topicId}`
}

/** "YYYY-MM-DD" from the database's date (a Date object) or from a string. */
export function isoDate(value: unknown): string {
  if (value instanceof Date) {
    const mm = String(value.getMonth() + 1).padStart(2, '0')
    return `${value.getFullYear()}-${mm}-${String(value.getDate()).padStart(2, '0')}`
  }
  return String(value ?? '').slice(0, 10)
}

/** DD/MM/YY, as on the lecture sheet. Accepts the database's date or a "YYYY-MM-DD" string. */
export function sheetDate(value: unknown): string {
  const date = isoDate(value)
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  return m ? `${m[3]}/${m[2]}/${m[1].slice(-2)}` : date
}

export function joinWithAmpersand(items: string[]): string {
  if (items.length === 0) return 'N/A'
  if (items.length === 1) return items[0]
  return items.slice(0, -1).join(', ') + ' & ' + items[items.length - 1]
}

const unique = (values: unknown[]) => [...new Set(values.map((v) => String(v ?? '').trim()).filter(Boolean))]

// column widths in percent, in the order of the sheet's heads
const WIDTHS = ['5%', '12%', '13%', '7%', '20%', '9%', '7%', '10%', '9%', '8%']
const FIRST_YEAR_WIDTHS = ['5%', '11%', '10%', '12%', '6%', '17%', '8%', '7%', '8%', '8%', '8%']
const LONG_TEXT = ['competency', 'specificCompetency', 'content', 'outcome']

function sheetContent(doc: LessonPlanSheetDocument, sheet: LessonPlanSheet, logo: string | null): any[] {
  const heads = headsForYear(doc.firstYear)
  const gridBody: any[] = [heads.map((h) => ({ text: h.label, style: 'tableHeader', alignment: 'center' }))]
  const rows = sheet.rows.length ? sheet.rows : [{}]
  rows.forEach((row, idx) => {
    gridBody.push(
      heads.map((h) => ({
        text: String((row as any)[h.key] || (h.key === 'slNo' && sheet.rows.length ? idx + 1 : '')),
        fontSize: 7,
        ...(LONG_TEXT.includes(h.key) ? {} : { alignment: 'center' }),
      }))
    )
  })

  const subTopics = unique(sheet.rows.map((r) => r.content)).join(', ')
  const competencies = unique(sheet.rows.map((r) => (doc.firstYear ? r.specificCompetency || r.competency : r.competency)))
  const teachers = joinWithAmpersand(sheet.teachers)
  const dates = sheet.dates.length ? sheet.dates.join('; ') : 'N/A'

  return [
    // 1. Header: logo + college name
    {
      columns: [
        { width: 70, stack: [logo ? { image: 'logo', width: 60, height: 60, alignment: 'center' } : { text: '' }] },
        {
          width: '*',
          stack: [
            { text: 'C. N. Kothari Homoeopathic Medical College', style: 'collegeTitle', alignment: 'center' },
            { text: '&', style: 'collegeAmpersand', alignment: 'center' },
            { text: 'Research Centre - VYARA', style: 'collegeTitle', alignment: 'center' },
          ],
          margin: [-30, 10, 0, 0],
        },
      ],
      margin: [0, 0, 0, 4],
    },
    {
      canvas: [
        { type: 'rect', x: 0, y: 0, w: 781, h: 1.5, color: '#1e293b' },
        { type: 'rect', x: 0, y: 4, w: 781, h: 0.5, color: '#1e293b' },
      ],
      margin: [0, 2, 0, 4],
    },
    // 2. Boxed details section
    {
      table: {
        widths: ['100%'],
        body: [
          [
            {
              stack: [
                { text: doc.subjectLine, style: 'detailsSubject', alignment: 'center' },
                { text: 'Non-Lecture', style: 'detailsType', alignment: 'center' },
                {
                  text: `Lesson Plan Number:- ${sheet.lessonPlanNumber || 'N/A'}`,
                  bold: true,
                  color: '#b91c1c',
                  alignment: 'center',
                  margin: [0, 2, 0, 4],
                  fontSize: 9,
                },
                {
                  columns: [
                    { text: `Date:- ${dates}`, width: '*' },
                    { text: `Teachers:- ${teachers}`, width: '*', alignment: 'right' },
                  ],
                  columnGap: 12,
                  bold: true,
                  color: '#b91c1c',
                  fontSize: 8,
                  margin: [0, 4, 0, 4],
                },
                {
                  canvas: [{ type: 'line', x1: 0, y1: 0, x2: 755, y2: 0, lineWidth: 0.5, lineColor: '#cbd5e1' }],
                  margin: [0, 4, 0, 4],
                },
                {
                  text: [{ text: 'Topic: ', bold: true }, { text: sheet.topicNames.join(' / ') || 'N/A' }],
                  margin: [0, 2, 0, 4],
                  fontSize: 8,
                },
                {
                  table: {
                    widths: ['100%'],
                    body: [[{ text: `Sub Topic - ${subTopics || 'N/A'}`, bold: true, fontSize: 8, margin: [5, 2, 5, 2] }]],
                  },
                  layout: {
                    hLineWidth: () => 1,
                    vLineWidth: () => 1,
                    hLineColor: () => '#16a34a',
                    vLineColor: () => '#16a34a',
                    paddingLeft: () => 0,
                    paddingRight: () => 0,
                    paddingTop: () => 0,
                    paddingBottom: () => 0,
                  },
                  margin: [0, 3, 0, 5],
                },
                {
                  text: [{ text: 'Specific Competencies:- ', bold: true }, { text: competencies.join(', ') || 'N/A' }],
                  margin: [0, 2, 0, 2],
                  fontSize: 8,
                },
              ],
              margin: [8, 6, 8, 6],
            },
          ],
        ],
      },
      layout: {
        hLineWidth: () => 1,
        vLineWidth: () => 1,
        hLineColor: () => '#94a3b8',
        vLineColor: () => '#94a3b8',
      },
      margin: [0, 0, 0, 10],
    },
    // 3. Grid table
    {
      table: { headerRows: 1, widths: doc.firstYear ? FIRST_YEAR_WIDTHS : WIDTHS, body: gridBody },
      layout: {
        hLineWidth: (i: number, node: any) => (i === 0 || i === node.table.body.length ? 1 : 0.5),
        vLineWidth: (i: number, node: any) => (i === 0 || i === node.table.widths.length ? 1 : 0.5),
        hLineColor: () => '#475569',
        vLineColor: () => '#475569',
        paddingLeft: () => 4,
        paddingRight: () => 4,
        paddingTop: () => 4,
        paddingBottom: () => 4,
      },
      margin: [0, 0, 0, 8],
    },
    // 4. Conclusion, Reference Book, HOD signature
    {
      stack: [
        {
          text: [
            { text: 'Conclusion:- ', bold: true },
            { text: sheet.conclusions.join('\n') || 'N/A' },
          ],
          color: '#b91c1c',
          margin: [0, 0, 0, 2],
          fontSize: 8,
        },
        {
          table: {
            widths: ['100%'],
            body: [
              [
                {
                  stack: [
                    { text: 'Reference Book:-', bold: true, fontSize: 7, margin: [0, 0, 0, 2] },
                    { text: sheet.referenceBooks.join('\n') || 'N/A', fontSize: 7 },
                  ],
                  margin: [5, 3, 5, 3],
                },
              ],
            ],
          },
          layout: {
            hLineWidth: () => 0.5,
            vLineWidth: () => 0.5,
            hLineColor: () => '#cbd5e1',
            vLineColor: () => '#cbd5e1',
          },
          margin: [0, 2, 0, 4],
        },
        { text: 'HOD:-', bold: true, color: '#b91c1c', alignment: 'right', margin: [0, 0, 20, 0], fontSize: 8 },
      ],
      unbreakable: true,
    },
  ]
}

/** pdfmake document: one lesson plan sheet after another, each starting on a new page. */
export function buildLessonPlanSheetDefinition(doc: LessonPlanSheetDocument, logo: string | null): any {
  const content: any[] = []
  doc.sheets.forEach((sheet, index) => {
    if (index > 0) content.push({ text: '', pageBreak: 'before' })
    content.push(...sheetContent(doc, sheet, logo))
  })

  return {
    pageSize: 'A4',
    pageOrientation: 'landscape',
    pageMargins: [30, 30, 30, 30],
    content,
    ...(logo ? { images: { logo } } : {}),
    styles: {
      collegeTitle: { fontSize: 13, bold: true, color: '#1e293b' },
      collegeAmpersand: { fontSize: 11, bold: true, color: '#1e293b' },
      detailsSubject: { fontSize: 11, bold: true, color: '#1e293b' },
      detailsType: { fontSize: 9, bold: true, color: '#1e293b', margin: [0, 1, 0, 1] },
      tableHeader: { bold: true, fontSize: 8, color: '#0f172a', fillColor: '#f1f5f9' },
    },
    defaultStyle: { font: 'Roboto', fontSize: 8 },
  }
}
