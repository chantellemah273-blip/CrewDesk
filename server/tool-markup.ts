/** Keep provider protocol fragments out of the chat and conversation history. */
export function stripToolMarkup(text: string, trim = true): string {
  const marker = text.search(/<｜｜DSML｜｜|<\|?DSML\|?>|<\/?antml:/i)
  const cut = marker >= 0 ? text.slice(0, marker) : text
  const cleaned = cut
    .replace(/<\/?(?:antml:[a-z_]+|antmlThinking|function_calls|invoke|parameter)[^>]*>/gi, '')
    .replace(/<\｜\｜DSML\｜\｜[\s\S]*$/i, '')
  return trim ? cleaned.trim() : cleaned
}
