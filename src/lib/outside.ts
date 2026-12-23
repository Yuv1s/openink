/** Text from a file as it can be shown: what doesn't show can make it read as another, so that becomes a mark. */
export function readable(text: string): string {
  if (!text.trim()) return ''
  // Two joiners and the marks that pick a letter's shape are left, as Hindi, Japanese and emoji need them.
  const letters = [...text.replace(/(?![\u200c\u200d\p{VS}])[\p{C}\p{DI}\u2028\u2029\u2800]/gu, '\ufffd')]
  // No device takes a file name longer than this, and no name of a person needs it.
  return letters.length > 255 ? `${letters.slice(0, 200).join('')}… (${letters.length} characters)` : letters.join('')
}
