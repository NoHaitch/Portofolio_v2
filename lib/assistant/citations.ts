export function getCitations(text: string) {
  return [...text.matchAll(/\[[ \t]*(\d+(?:[ \t]*,[ \t]*\d+)*)[ \t]*\]/g)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    text: match[0],
    indices: match[1].split(',').map((index) => Number(index.trim())),
  }))
}
