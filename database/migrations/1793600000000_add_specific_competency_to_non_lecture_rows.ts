import { BaseSchema } from '@adonisjs/lucid/schema'

/** 1st-year non-lecture plan sheets have an extra "Specific Competencies" column. */
export default class extends BaseSchema {
  async up() {
    if (!(await this.schema.hasColumn('non_lecture_plan_rows', 'specific_competency'))) {
      this.schema.alterTable('non_lecture_plan_rows', (table) => {
        table.text('specific_competency').nullable()
      })
    }
  }

  async down() {
    if (await this.schema.hasColumn('non_lecture_plan_rows', 'specific_competency')) {
      this.schema.alterTable('non_lecture_plan_rows', (table) => {
        table.dropColumn('specific_competency')
      })
    }
  }
}
