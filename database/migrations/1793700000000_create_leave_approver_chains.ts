import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * Ordered leave approvers. `staff_leave_approvers` is who a staff member's leave goes to (step 1, 2, 3 ...);
 * `leave_application_approvals` is the copy taken for one application, with each approver's decision.
 */
export default class extends BaseSchema {
  async up() {
    if (!(await this.schema.hasTable('staff_leave_approvers'))) {
      this.schema.createTable('staff_leave_approvers', (table) => {
        table.increments('id')
        table.integer('school_id').unsigned().notNullable()
        table.integer('staff_id').unsigned().notNullable()
        table.integer('approver_staff_id').unsigned().notNullable()
        table.integer('step_order').unsigned().notNullable()
        table.timestamp('created_at').notNullable().defaultTo(this.now())
        table.unique(['staff_id', 'step_order'])
        table.index(['approver_staff_id'])
      })
    }

    if (!(await this.schema.hasTable('leave_application_approvals'))) {
      this.schema.createTable('leave_application_approvals', (table) => {
        table.increments('id')
        table.integer('leave_application_id').unsigned().notNullable()
        table.integer('approver_staff_id').unsigned().notNullable()
        table.integer('step_order').unsigned().notNullable()
        table.string('status', 20).notNullable().defaultTo('pending')
        table.string('remarks', 255).nullable()
        // the user who made the decision: the approver, or an admin deciding in their place
        table.integer('actioned_by').unsigned().nullable()
        table.timestamp('actioned_at').nullable()
        table.unique(['leave_application_id', 'step_order'], { indexName: 'leave_app_approvals_step_unique' })
        table.index(['approver_staff_id', 'status'], 'leave_app_approvals_approver_index')
      })
    }
  }

  async down() {
    this.schema.dropTableIfExists('leave_application_approvals')
    this.schema.dropTableIfExists('staff_leave_approvers')
  }
}
