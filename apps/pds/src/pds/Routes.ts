/**
 * Mounts the protected post write, public reads, and repository event stream.
 */
import {
  CurrentAccount,
  RequireAccount,
  XrpcServer,
  type Xrpc,
} from "effect-atproto";
import { getRepo, subscribeRepos } from "@repo/domain/RepoStream";
import {
  Data,
  Effect,
  Layer,
  Predicate,
  Schema,
  Stream,
  String as Text,
} from "effect";
import {
  CreatePostScope,
  createRecord,
  deleteRecord,
  getRecord,
  listRecords,
  PdsApi,
  PostCollection,
  PostWriteScope,
  putRecord,
  TextPost,
} from "./Contract.js";
import { PdsRepository } from "./Repository.js";

const decodePost = Schema.decodeUnknownEffect(TextPost);

const { "#commit": commitMessage } =
  Data.taggedEnum<Xrpc.SubscriptionMessage<typeof subscribeRepos>>();

const readableRepository = Effect.fnUntraced(function* (repo: string) {
  const repository = yield* PdsRepository;

  if (repo !== repository.did && Text.toLowerCase(repo) !== repository.handle)
    return yield* Effect.fail(
      XrpcServer.error("InvalidRequest", {
        message: "The repository is not hosted by this PDS.",
      }),
    );

  return repository;
});

const writableRepository = Effect.fnUntraced(function* (
  input: { readonly repo: string; readonly collection: string },
  createOnly = false,
) {
  const account = yield* CurrentAccount;
  const repository = yield* PdsRepository;

  if (
    (input.repo !== repository.did &&
      Text.toLowerCase(input.repo) !== repository.handle) ||
    account.did !== repository.did ||
    !(
      account.scopes.includes(PostWriteScope) ||
      (createOnly && account.scopes.includes(CreatePostScope))
    )
  )
    return yield* Effect.fail(XrpcServer.error("Forbidden"));

  if (input.collection !== PostCollection)
    return yield* Effect.fail(
      XrpcServer.error("InvalidRequest", {
        message: "This PDS accepts text posts.",
      }),
    );

  return repository;
});

const validatedPost = Effect.fnUntraced(function* (input: {
  readonly validate?: boolean;
  readonly record: unknown;
}) {
  if (input.validate === false)
    return yield* Effect.fail(
      XrpcServer.error("InvalidRequest", {
        message: "This PDS requires record validation.",
      }),
    );

  return yield* decodePost(input.record, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() =>
      XrpcServer.error("InvalidRequest", {
        message: "Expected a text-only post with a valid createdAt.",
      }),
    ),
  );
});

type WriteError = Effect.Error<ReturnType<PdsRepository["Service"]["create"]>>;

const logWriteFailure = (error: WriteError) =>
  Effect.logError("PDS post write failed", error).pipe(
    Effect.andThen(Effect.fail(XrpcServer.error("InternalServerError"))),
  );

const handleMutationFailure = (
  error: WriteError,
): Effect.Effect<
  never,
  XrpcServer.DeclaredError<"InvalidSwap" | "RepoBusy" | "InternalServerError">
> =>
  Predicate.isTagged(error, "PdsWriteRejected") &&
  error.code !== "RecordAlreadyExists"
    ? Effect.fail(XrpcServer.error(error.code))
    : logWriteFailure(error);

const writeStatus = {
  Forbidden: 403,
  InvalidRequest: 400,
  InvalidSwap: 400,
  RepoBusy: 409,
  InternalServerError: 500,
} as const;

const Handlers = XrpcServer.handlers(PdsApi, (builder) =>
  builder
    .handle(
      createRecord,
      ({ input }) =>
        Effect.gen(function* () {
          const repository = yield* writableRepository(input, true);
          const post = yield* validatedPost(input);

          return yield* repository
            .create(post, input.rkey, input.swapCommit)
            .pipe(
              Effect.catchTags({
                PdsWriteRejected: ({ code }) =>
                  Effect.fail(XrpcServer.error(code)),
                PdsRepositoryError: logWriteFailure,
              }),
            );
        }),
      { errorStatus: { ...writeStatus, RecordAlreadyExists: 409 } },
    )
    .handle(
      putRecord,
      ({ input }) =>
        Effect.gen(function* () {
          const repository = yield* writableRepository(input);
          const post = yield* validatedPost(input);

          return yield* repository
            .put(post, input)
            .pipe(Effect.catch(handleMutationFailure));
        }),
      { errorStatus: writeStatus },
    )
    .handle(
      deleteRecord,
      ({ input }) =>
        Effect.gen(function* () {
          const repository = yield* writableRepository(input);

          return yield* repository
            .remove(input)
            .pipe(Effect.catch(handleMutationFailure));
        }),
      { errorStatus: writeStatus },
    )
    .handle(
      getRecord,
      ({ params }) =>
        Effect.gen(function* () {
          const repository = yield* readableRepository(params.repo);

          const record =
            params.collection === PostCollection
              ? yield* repository.getRecord(params.rkey, params.cid)
              : null;

          if (record === null)
            return yield* Effect.fail(XrpcServer.error("RecordNotFound"));

          return record;
        }).pipe(
          Effect.catchTag("PdsRepositoryError", (error) =>
            Effect.logError("PDS record read failed", error).pipe(
              Effect.andThen(
                Effect.fail(XrpcServer.error("InternalServerError")),
              ),
            ),
          ),
        ),
      {
        errorStatus: {
          InvalidRequest: 400,
          RecordNotFound: 400,
          InternalServerError: 500,
        },
      },
    )
    .handle(
      listRecords,
      ({ params }) =>
        Effect.gen(function* () {
          const repository = yield* readableRepository(params.repo);

          if (params.collection !== PostCollection) return { records: [] };

          return yield* repository.listRecords(
            params.limit,
            params.cursor,
            params.reverse,
          );
        }).pipe(
          Effect.catchTag("PdsRepositoryError", (error) =>
            Effect.logError("PDS record listing failed", error).pipe(
              Effect.andThen(
                Effect.fail(XrpcServer.error("InternalServerError")),
              ),
            ),
          ),
        ),
      { errorStatus: { InvalidRequest: 400, InternalServerError: 500 } },
    )
    .handle(
      getRepo,
      ({ params }) =>
        Effect.gen(function* () {
          const repository = yield* PdsRepository;

          if (params.did !== repository.did)
            return yield* Effect.fail(XrpcServer.error("RepoNotFound"));

          if (params.since !== undefined)
            return yield* Effect.fail(
              XrpcServer.error("InvalidRequest", {
                message: "This PDS serves full repository snapshots.",
              }),
            );

          const snapshot = yield* repository.snapshot;

          if (snapshot === null)
            return yield* Effect.fail(XrpcServer.error("RepoNotFound"));

          return {
            body: Stream.make(snapshot),
            contentLength: snapshot.byteLength,
          };
        }).pipe(
          Effect.catchTag("PdsRepositoryError", (error) =>
            Effect.logError("PDS repository export failed", error).pipe(
              Effect.andThen(
                Effect.fail(XrpcServer.error("InternalServerError")),
              ),
            ),
          ),
        ),
      {
        errorStatus: {
          RepoNotFound: 404,
          RepoTakendown: 403,
          RepoSuspended: 403,
          RepoDeactivated: 403,
          InvalidRequest: 400,
          InternalServerError: 500,
        },
      },
    )
    .handle(subscribeRepos, ({ params }) =>
      Stream.unwrap(
        Effect.map(PdsRepository, (repository) =>
          repository.events(params.cursor).pipe(
            Stream.map((payload) => commitMessage({ payload })),
            Stream.mapError((error) =>
              XrpcServer.error(
                Predicate.isTagged(error, "PdsFutureCursor")
                  ? "FutureCursor"
                  : "InternalServerError",
              ),
            ),
          ),
        ),
      ),
    ),
);

/** Supply the PDS repository and an account verifier to mount the routes. */
export const PdsRoutes = XrpcServer.layer(PdsApi).pipe(
  Layer.provide([Handlers, RequireAccount.layer]),
);
