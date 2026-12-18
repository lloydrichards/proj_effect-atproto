/**
 * Typed failures for signed repository reads, writes, and verification.
 */
import { Data } from "effect";

/**
 * A repository could not be opened, read, staged, or verified. Inspect
 * `operation` and `cause` for the failed boundary.
 */
export class RepositoryError extends Data.TaggedError("SignedRepositoryError")<{
  readonly operation: "open" | "read" | "stage" | "verify";
  readonly reason?: "continuity";
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * A create attempted to replace an existing record at `path`.
 */
export class RecordAlreadyExists extends Data.TaggedError(
  "SignedRecordAlreadyExists",
)<{
  readonly path: string;
}> {}

/**
 * An update could not find the record at `path`.
 */
export class RecordNotFound extends Data.TaggedError("SignedRecordNotFound")<{
  readonly path: string;
}> {}
