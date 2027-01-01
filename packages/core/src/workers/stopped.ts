/** Thrown by a long job when the server is going down. The next start goes on with it. */
export class StoppedError extends Error {}

/** Thrown by a job that cannot do its work yet, through no fault of its own. It is run at that time, and this was no attempt. */
export class PostponedError extends Error {
  constructor(readonly until: string) {
    super(`Not before ${until}`)
  }
}
