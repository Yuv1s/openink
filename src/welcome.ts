const KEY = 'openink-welcomed'

/** Whether the first cards were never seen here. Not when this browser can't remember that they were. */
export function isNew(): boolean {
  try {
    return !localStorage.getItem(KEY)
  } catch {
    return false
  }
}

export function setNew(now: boolean): void {
  try {
    if (now) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, 'yes')
  } catch {
    // isNew says no then
  }
}
