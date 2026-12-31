/** What went wrong, as a code the page puts into words. */
export class SkillError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
