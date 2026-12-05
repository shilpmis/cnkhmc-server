/**
 * Order for attendance lists: by roll number (as a number, so 2 comes before 10), students without one
 * last, then by name.
 */
export function byRollNumber(
  a: { roll_number?: unknown; student_name?: string },
  b: { roll_number?: unknown; student_name?: string }
): number {
  const roll = (value: unknown) => {
    const n = Number(value)
    return value === null || value === undefined || value === '' || !Number.isFinite(n) || n <= 0 ? null : n
  }
  const ra = roll(a.roll_number)
  const rb = roll(b.roll_number)
  if (ra !== null && rb !== null && ra !== rb) return ra - rb
  if (ra === null && rb !== null) return 1
  if (ra !== null && rb === null) return -1
  return String(a.student_name ?? '').localeCompare(String(b.student_name ?? ''))
}
