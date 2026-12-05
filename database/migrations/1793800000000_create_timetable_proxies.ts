import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Proxy (substitute) teachers: on one date, one period of the timetable is taken by another teacher.
 * The timetable itself is not changed. The period is also kept by division, order and batch, because
 * term switches and restored versions recreate the rows of the live timetable with new ids.
 */
export default class extends BaseSchema {
  protected tableName = 'timetable_proxies'

  async up() {
    if (await this.schema.hasTable(this.tableName)) return
    this.schema.createTable(this.tableName, (table) => {
      table.increments('id')
      table.integer('school_id').unsigned().nullable().references('id').inTable('schools').onDelete('CASCADE')
      table.date('date').notNullable()
      table.integer('academic_year').unsigned().nullable()
      table.integer('periods_config_id').unsigned().notNullable()
      table.integer('division_id').unsigned().nullable()
      table.integer('period_order').nullable()
      table.string('batch_name', 255).nullable()
      table.integer('subjects_division_masters_id').unsigned().nullable()
      table.integer('original_staff_id').unsigned().nullable().references('id').inTable('staff').onDelete('SET NULL')
      table.integer('proxy_staff_id').unsigned().notNullable().references('id').inTable('staff').onDelete('CASCADE')
      table.string('reason', 255).nullable()
      table.integer('created_by').unsigned().nullable().references('id').inTable('users').onDelete('SET NULL')
      table.timestamp('created_at').nullable()
      table.timestamp('updated_at').nullable()

      table.unique(['date', 'periods_config_id'], { indexName: 'timetable_proxies_date_period_unique' })
      table.index(['proxy_staff_id', 'date'], 'timetable_proxies_proxy_date_index')
      table.index(['original_staff_id', 'date'], 'timetable_proxies_original_date_index')
    })
  }

  async down() {
    this.schema.dropTableIfExists(this.tableName)
  }
}
