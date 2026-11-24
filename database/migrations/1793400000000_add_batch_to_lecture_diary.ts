import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Lectures taught to the class in batches (practicals, labs).
 *
 * A topic is taught once to each batch, so hours taught are tracked per batch. A topic is complete only
 * when every batch has had it. `daily_diaries.batch_name` records which batch a diary entry was for, and
 * `lesson_plan_batch_progress` holds the hours each batch has had of a topic.
 */
export default class extends BaseSchema {
  async up() {
    if (!(await this.schema.hasColumn('daily_diaries', 'batch_name'))) {
      this.schema.alterTable('daily_diaries', (table) => {
        table.string('batch_name', 100).nullable()
      })
    }

    if (!(await this.schema.hasTable('lesson_plan_batch_progress'))) {
      this.schema.createTable('lesson_plan_batch_progress', (table) => {
        table.increments('id').primary()
        table
          .integer('topic_id')
          .unsigned()
          .notNullable()
          .references('id')
          .inTable('lesson_plan_topics')
          .onDelete('CASCADE')
        table.string('batch_name', 100).notNullable()
        table.decimal('completed_hours', 6, 2).notNullable().defaultTo(0)
        table.timestamp('created_at', { useTz: true }).nullable()
        table.timestamp('updated_at', { useTz: true }).nullable()
        table.unique(['topic_id', 'batch_name'])
      })
    }
  }

  async down() {
    this.schema.dropTableIfExists('lesson_plan_batch_progress')
    if (await this.schema.hasColumn('daily_diaries', 'batch_name')) {
      this.schema.alterTable('daily_diaries', (table) => {
        table.dropColumn('batch_name')
      })
    }
  }
}
