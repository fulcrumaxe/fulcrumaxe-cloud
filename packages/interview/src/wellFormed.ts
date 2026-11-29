/** True when the text has no unpaired UTF-16 surrogate. Postgres rejects such text in jsonb (22P02), so the answer path and the upload prefill both refuse it first. The package's TS lib predates `isWellFormed`, Node 20+ has it. */
export const isWellFormed = (text: string): boolean => (text as string & { isWellFormed(): boolean }).isWellFormed();
