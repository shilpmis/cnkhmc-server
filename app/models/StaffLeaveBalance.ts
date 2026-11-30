import Base from '#models/base'
import { belongsTo, column } from '@adonisjs/lucid/orm'
import type { BelongsTo } from '@adonisjs/lucid/types/relations'
import Staff from './Staff.js'
import LeaveTypeMaster from './LeaveTypeMaster.js'

// MySQL returns decimal columns as text; adding days to text would glue the digits together
const toDays = (value: unknown) => (value === null || value === undefined ? value : Number(value))

export default class StaffLeaveBalance extends Base {
  @column()
  declare staff_id: number

  @column()
  declare leave_type_id: number

  @column()
  declare academic_year: number



  @column({ consume: toDays })
  declare total_leaves: number

  @column({ consume: toDays })
  declare used_leaves: number

  @column({ consume: toDays })
  declare pending_leaves: number

  @column({ consume: toDays })
  declare carried_forward: number

  @column({ consume: toDays })
  declare available_balance: number

  @belongsTo(() => Staff, {
    localKey: 'id',
    foreignKey: 'staff_id',
  })
  declare staff: BelongsTo<typeof Staff>

  @belongsTo(() => LeaveTypeMaster, {
    localKey: 'id',
    foreignKey: 'leave_type_id',
  })
  declare leave_type: BelongsTo<typeof LeaveTypeMaster>

  
  
}
