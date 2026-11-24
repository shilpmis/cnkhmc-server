import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * The chat feature was removed. Messages go first, then members, then rooms (foreign keys).
 * The earlier create migrations stay, so the migration history is unchanged; this one only drops the tables.
 */
export default class extends BaseSchema {
  async up() {
    this.schema.dropTableIfExists('chat_messages')
    this.schema.dropTableIfExists('chat_room_members')
    this.schema.dropTableIfExists('chat_rooms')
  }

  async down() {
    // The feature is gone; there is nothing to restore.
  }
}
