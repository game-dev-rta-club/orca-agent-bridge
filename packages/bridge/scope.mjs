// GitHub discovery uses lower-case sets. The CLI and Orca use arrays, including
// mixed-case values when a caller supplies a configuration directly.
export const repository = /^[a-z0-9][a-z0-9_-]{0,99}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i

function contains(list, key) {
  return list instanceof Set ? list.has(key) : list.some(value => value.toLowerCase() === key)
}

// Missing include means the whole account. An empty selection means none.
export function inScope({ include, exclude = [] }, name) {
  if (typeof name !== 'string' || !repository.test(name)) return false
  const key = name.toLowerCase()
  return (include === undefined || contains(include, key)) && !contains(exclude, key)
}
