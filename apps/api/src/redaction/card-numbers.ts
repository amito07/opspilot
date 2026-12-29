// At least 14 digits, with single spaces or dashes between them.
const DIGIT_RUN = /\d(?:[ -]?\d){13,}/
// Payment cards start with 2 to 6. Nanosecond timestamps start with 1.
const FIRST_DIGIT = /^[2-6]/
// Decimals such as 0.30000000000000004 are matched first, only to step over them.
const DECIMAL_OR_RUN = new RegExp(`\\d\\.\\d+|(${DIGIT_RUN.source})`, 'g')

export function redactCardNumbers(text: string): string {
  return text.replace(DECIMAL_OR_RUN, (match, run?: string) => (run ? redactRun(run) : match))
}

/** The run may hold other numbers too ("50 4111 1111 1111 1111"), so every sequence of groups is tried. */
function redactRun(run: string): string {
  const groups = [...run.matchAll(/\d+/g)]
  let result = ''
  let copiedTo = 0
  let cardEnd = 0
  groups.forEach((first, start) => {
    const end = findCardEnd(groups, start)
    if (end <= cardEnd) return
    if (first.index >= cardEnd) result += `${run.slice(copiedTo, first.index)}[redacted:card]`
    cardEnd = copiedTo = end
  })
  return result + run.slice(copiedTo)
}

/** Where the longest card number starting at this group ends, or 0. */
function findCardEnd(groups: RegExpExecArray[], start: number): number {
  let digits = ''
  let end = 0
  for (const group of groups.slice(start, start + 19)) {
    digits += group[0]
    if (digits.length > 19) break
    if (digits.length >= 14 && FIRST_DIGIT.test(digits) && passesLuhn(digits)) end = group.index + group[0].length
    // Short groups at the front are separate small numbers, not part of a card number.
    if (group[0].length < 3) break
  }
  return end
}

function passesLuhn(digits: string): boolean {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    const digit = Number(digits[digits.length - 1 - i])
    const doubled = i % 2 === 1 ? digit * 2 : digit
    sum += doubled > 9 ? doubled - 9 : doubled
  }
  return sum % 10 === 0
}
