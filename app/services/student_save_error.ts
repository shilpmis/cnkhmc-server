/**
 * Turns a failure while saving a student into a message the person filling the form can act on.
 * Database errors are never sent as they are: they carry the SQL and the values being saved.
 */

const DUPLICATES: Array<[string, string]> = [
  // longest key names first: "aadhar_dise_no" must not be read as the student's Aadhaar
  ['aadhar_dise_no', 'Another student already has this Aadhaar DISE number.'],
  ['aadhar_no', 'Another student already has this Aadhaar number.'],
  ['admission_number', 'Another student already has this admission number.'],
  ['enrollment_code', 'Another student already has this enrollment code.'],
  ['account_no', 'Another student already has this bank account number.'],
]

/** "students_data.middle_name" -> "Middle name" */
const fieldLabel = (field: string) => {
  const name = String(field || '').split('.').pop() || 'value'
  const words = name.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function studentSaveError(error: any): { status: number; body: Record<string, any> } {
  if (error?.code === 'E_VALIDATION_ERROR' && Array.isArray(error.messages)) {
    const messages = error.messages.map((m: any) => ({
      field: m.field,
      message: `${fieldLabel(m.field)}: ${String(m.message).replace(/^The \S+ field /, '').replace(/^The \S+ /, '')}`,
    }))
    return {
      status: 422,
      body: {
        message: messages.map((m: any) => m.message).join('; '),
        errors: { code: 'E_VALIDATION_ERROR', messages },
      },
    }
  }

  const sql = String(error?.sqlMessage || '')
  const column = fieldLabel(/column '([^']+)'/.exec(sql)?.[1] || '')

  if (error?.code === 'ER_DUP_ENTRY') {
    const key = /for key '([^']+)'/.exec(sql)?.[1] || ''
    const found = DUPLICATES.find(([name]) => key.includes(name))
    return { status: 409, body: { message: found?.[1] || 'A student with these details already exists.' } }
  }
  if (error?.code === 'ER_DATA_TOO_LONG') {
    return { status: 422, body: { message: `${column} is too long.` } }
  }
  if (['ER_WARN_DATA_OUT_OF_RANGE', 'WARN_DATA_TRUNCATED', 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'ER_TRUNCATED_WRONG_VALUE'].includes(error?.code)) {
    return { status: 422, body: { message: `${column} has a value that cannot be saved. Please check it.` } }
  }
  return {
    status: 500,
    body: { message: `The student could not be saved. Reason: ${reason(error)}` },
  }
}

/** Why an unexpected failure happened, in one line, without any SQL or saved values. */
function reason(error: any): string {
  const message = String(error?.message || '')
    .replace(/\s+/g, ' ')
    .trim()
  const carriesQuery = !!error?.sqlMessage || /\b(select|insert|update|delete)\b/i.test(message)
  if (carriesQuery || !message) return String(error?.code || error?.name || 'unknown error')
  return message.slice(0, 200)
}
