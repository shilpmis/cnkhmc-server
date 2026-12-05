import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Duties that take a teacher away from their periods for part of a day (exam supervision and the like).
 * Their periods in that time go to proxy teachers, and they are not offered as a proxy then.
 */
export default class extends BaseSchema {
  protected tableName = 'teacher_duties'

  async up() {
    if (await this.schema.hasTable(this.tableName)) return
    this.schema.createTable(this.tableName, (table) => {
      table.increments('id')
      table.integer('school_id').unsigned().nullable().references('id').inTable('schools').onDelete('CASCADE')
      table.integer('staff_id').unsigned().notNullable().references('id').inTable('staff').onDelete('CASCADE')
      table.date('date').notNullable()
      table.time('start_time').notNullable()
      table.time('end_time').notNullable()
      table.string('duty_type', 60).notNullable().defaultTo('Supervision')
      table.string('notes', 255).nullable()
      table.integer('created_by').unsigned().nullable().references('id').inTable('users').onDelete('SET NULL')
      table.timestamp('created_at').nullable()
      table.timestamp('updated_at').nullable()

      table.index(['date'], 'teacher_duties_date_index')
      table.index(['staff_id', 'date'], 'teacher_duties_staff_date_index')
    })
  }

  async down() {
    this.schema.dropTableIfExists(this.tableName)
  }
}
