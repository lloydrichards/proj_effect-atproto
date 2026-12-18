import type * as Reference from "@atproto/repo";
import { isCborCid, type CborCid } from "@atproto/lex-data";
import { Array as Arr, Effect, Schema, String as Text } from "effect";
import * as Car from "../Car.js";
import type * as LexCbor from "../LexCbor.js";
import { Nsid, RecordKey } from "../Syntax.js";
import { Tid } from "../Tid.js";

import type {
  Head,
  RecordOperation,
  RecoveredSnapshot,
  RepoDiff,
  SigningKey,
  Snapshot,
} from "../SignedRepo.js";
import {
  RecordAlreadyExists,
  RecordNotFound,
  RepositoryError,
} from "../SignedRepoErrors.js";

// Resolve the optional peer at runtime so clients can bundle the SDK without it.
const referencePackage = "@atproto/repo";

// SAFETY: The runtime module name matches the exact peer used for these types.
const {
  BlockMap,
  MemoryBlockstore,
  Repo,
  verifyDiff,
  verifyRepo,
  WriteOpAction,
} = (await import(/* @vite-ignore */ referencePackage)) as typeof Reference;

const maxDiffBytes = 2_000_000;
const isNsid = Schema.is(Nsid);

const isCollection = (
  value: string,
): value is `${string}.${string}.${string}` => isNsid(value);

const isRecordKey = Schema.is(RecordKey);
const isTid = Schema.is(Tid);

const attempt = <A>(
  operation: RepositoryError["operation"],
  message: string,
  run: () => Promise<A>,
) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new RepositoryError({ operation, message, cause }),
  });

const isRepoBlock = (
  block: Car.Block,
): block is Car.Block & { readonly cid: CborCid } => isCborCid(block.cid);

const readArchive = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  operation: "open" | "verify",
) {
  const archive = yield* Car.read(bytes, { cborOnly: true }).pipe(
    Effect.mapError(
      (cause) =>
        new RepositoryError({
          operation,
          message: "Could not read the repo CAR.",
          cause,
        }),
    ),
  );

  const [root] = archive.roots;

  if (root === undefined || !isCborCid(root))
    return yield* new RepositoryError({
      operation,
      message:
        "A repository CAR must have a DAG-CBOR commit as its first root.",
    });

  if (!Arr.every(archive.blocks, isRepoBlock))
    return yield* new RepositoryError({
      operation,
      message: "Expected DAG-CBOR repository blocks.",
    });

  return { root, blocks: new BlockMap<CborCid>(archive.blocks) };
});

const exportCar = (
  operation: "stage" | "verify",
  root: LexCbor.CidLink,
  blocks: Iterable<Car.Block>,
) =>
  Car.write([root], blocks).pipe(
    Effect.mapError(
      (cause) =>
        new RepositoryError({
          operation,
          message: "Could not export the repo CAR.",
          cause,
        }),
    ),
  );

const readRecord = Effect.fnUntraced(function* (
  storage: Reference.MemoryBlockstore,
  path: string,
  cid: LexCbor.CidLink,
) {
  const bytes = yield* attempt("read", "Could not read the record block.", () =>
    storage.getBytes(cid),
  );

  if (bytes === null)
    return yield* new RepositoryError({
      operation: "read",
      message: "The record block is missing.",
    });

  return { path, cid, bytes };
});

type Opened = {
  readonly repo: Reference.Repo;
  readonly storage: Reference.MemoryBlockstore;
};

const load = Effect.fnUntraced(function* (
  did: string,
  bytes: Uint8Array | null,
  expectedCid?: string | null,
): Effect.fn.Return<Opened | null, RepositoryError> {
  if (bytes === null) {
    if (expectedCid !== undefined && expectedCid !== null)
      return yield* new RepositoryError({
        operation: "open",
        message: "The repository head has no CAR.",
      });

    return null;
  }

  const { root, blocks } = yield* readArchive(bytes, "open");

  if (expectedCid !== undefined && root.toString() !== expectedCid)
    return yield* new RepositoryError({
      operation: "open",
      message: "The repository CAR root differs from the expected head.",
    });

  const storage = new MemoryBlockstore(blocks);

  const repo = yield* attempt("open", "Could not load the repo snapshot.", () =>
    Repo.load(storage, root),
  );

  if (repo.did !== did)
    return yield* new RepositoryError({
      operation: "open",
      message: "The repository CAR belongs to a different account.",
    });

  return { storage, repo };
});

/** @internal */
export const open = Effect.fn("SignedRepo.open")(function* (
  did: string,
  bytes: Uint8Array | null,
  expectedCid?: string | null,
): Effect.fn.Return<Snapshot, RepositoryError> {
  const snapshot = yield* load(did, bytes, expectedCid);

  return repositoryView(did, snapshot);
});

function repositoryView(did: string, current: Opened | null): Snapshot {
  const head =
    current === null
      ? null
      : {
          cid: current.repo.cid,
          rev: current.repo.commit.rev,
          data: current.repo.commit.data,
        };

  const getRecord = Effect.fn("SignedRepo.getRecord")(function* (
    collection: string,
    rkey: string,
    pin?: string,
  ) {
    if (current === null) return null;

    const path = `${collection}/${rkey}`;

    const cid = yield* attempt("read", "Could not look up the record.", () =>
      current.repo.data.get(path),
    );

    if (cid === null || (pin !== undefined && pin !== cid.toString()))
      return null;

    return yield* readRecord(current.storage, path, cid);
  });

  const listRecords = Effect.fn("SignedRepo.listRecords")(function* (
    collection: string,
    limit: number,
    cursor?: string,
    reverse = false,
  ) {
    if (current === null) return { records: [] };

    const prefix = `${collection}/`;
    const end = `${prefix}\x7f`;
    const bound = cursor === undefined ? undefined : prefix + cursor;
    const { data } = current.repo;

    // The reference MST only walks forward. For descending pages, take the
    // final keys in range before reading any record blocks.
    const leaves = yield* attempt(
      "read",
      "Could not enumerate the collection.",
      () =>
        reverse
          ? data.list(limit + 1, bound ?? prefix, end)
          : data.list(
              undefined,
              prefix,
              bound !== undefined && bound < end ? bound : end,
            ),
    );

    const ordered = reverse
      ? leaves
      : Arr.reverse(Arr.takeRight(leaves, limit + 1));

    const records = yield* Effect.forEach(
      Arr.take(ordered, limit),
      ({ key, value }) => readRecord(current.storage, key, value),
    );

    const last = ordered[limit - 1];

    return last && ordered.length > limit
      ? { records, cursor: Text.slice(last.key, prefix.length) }
      : { records };
  });

  return {
    head,
    getRecord,
    listRecords,
    stageCreate: Effect.fn("SignedRepo.stageCreate")(
      function* (key, collection, rkey, record) {
        const target = yield* locate(current, collection, rkey);

        if (target.cid !== null)
          return yield* new RecordAlreadyExists({ path: target.path });

        const { snapshot, diff, repo } = yield* stage(did, current, head, key, {
          action: WriteOpAction.Create,
          collection: target.collection,
          rkey,
          record,
        });

        const cid = yield* writtenCid(repo, target.path);

        return {
          snapshot,
          diff: {
            ...diff,
            ops: [{ action: "create" as const, path: target.path, cid }],
          },
          recordCid: cid,
        };
      },
    ),
    stageUpdate: Effect.fn("SignedRepo.stageUpdate")(
      function* (key, collection, rkey, record) {
        const target = yield* locate(current, collection, rkey);

        if (target.cid === null)
          return yield* new RecordNotFound({ path: target.path });

        const { snapshot, diff, repo } = yield* stage(did, current, head, key, {
          action: WriteOpAction.Update,
          collection: target.collection,
          rkey,
          record,
        });

        const cid = yield* writtenCid(repo, target.path);

        const ops: ReadonlyArray<RecordOperation> = cid.equals(target.cid)
          ? []
          : [{ action: "update", path: target.path, cid, prev: target.cid }];

        return { snapshot, diff: { ...diff, ops }, recordCid: cid };
      },
    ),
    stageDelete: Effect.fn("SignedRepo.stageDelete")(
      function* (key, collection, rkey) {
        const target = yield* locate(current, collection, rkey);

        if (target.cid === null) return null;

        const { snapshot, diff } = yield* stage(did, current, head, key, {
          action: WriteOpAction.Delete,
          collection: target.collection,
          rkey,
        });

        return {
          snapshot,
          diff: {
            ...diff,
            ops: [
              {
                action: "delete" as const,
                path: target.path,
                cid: null,
                prev: target.cid,
              },
            ],
          },
        };
      },
    ),
  };
}

const locate = Effect.fnUntraced(function* (
  current: Opened | null,
  collection: string,
  rkey: string,
) {
  if (!isCollection(collection) || !isRecordKey(rkey))
    return yield* new RepositoryError({
      operation: "stage",
      message: "Invalid collection or record key.",
    });

  const path = `${collection}/${rkey}`;

  const cid =
    current === null
      ? null
      : yield* attempt("stage", "Could not check the record key.", () =>
          current.repo.data.get(path),
        );

  return { path, cid, collection };
});

const stage = Effect.fnUntraced(function* (
  did: string,
  current: Opened | null,
  head: Head | null,
  key: SigningKey,
  operation: Reference.RecordWriteOp,
) {
  const update = yield* attempt(
    "stage",
    "Could not sign the repository commit.",
    () => {
      if (current !== null) return current.repo.formatCommit(operation, key);

      if (operation.action !== WriteOpAction.Create)
        return Promise.reject(new Error("The repository has no head."));

      return Repo.formatInitCommit(new MemoryBlockstore(), did, key, [
        operation,
      ]);
    },
  );

  const blocks = yield* exportCar("stage", update.cid, update.relevantBlocks);

  if (blocks.byteLength > maxDiffBytes)
    return yield* new RepositoryError({
      operation: "stage",
      message: "The repository diff exceeds the commit event size limit.",
    });

  const { repo, snapshot } = yield* applyCommit("stage", current, update);

  const diff: Omit<RepoDiff, "ops"> = {
    repo: did,
    commit: repo.cid,
    rev: repo.commit.rev,
    since: head?.rev ?? null,
    blocks,
  };

  return {
    snapshot,
    repo,
    diff: head === null ? diff : { ...diff, prevData: head.data },
  };
});

const writtenCid = Effect.fnUntraced(function* (
  repo: Reference.Repo,
  path: string,
) {
  const cid = yield* attempt(
    "stage",
    "Could not look up the staged record.",
    () => repo.data.get(path),
  );

  if (cid === null)
    return yield* new RepositoryError({
      operation: "stage",
      message: "The written record has no CID.",
    });

  return cid;
});

const applyCommit = Effect.fnUntraced(function* (
  operation: "stage" | "verify",
  current: Opened | null,
  update: Reference.CommitData,
) {
  const storage = new MemoryBlockstore(current?.storage.blocks);

  // Keep the old blocks until traversal. Two paths can share a record CID
  // even when the MST diff reports that CID removed from one path.
  storage.blocks.addBlocks(update.newBlocks);
  const commit = storage.blocks.get(update.cid);

  if (commit === undefined)
    return yield* new RepositoryError({
      operation,
      message: "The repository commit block is missing.",
    });

  const repo = yield* attempt(
    operation,
    "Could not load the committed repository.",
    () => Repo.load(storage, update.cid),
  );

  const blocks = yield* attempt(
    operation,
    "Could not read the committed repository tree.",
    () => BlockMap.from(repo.data.carBlockStream()),
  );

  blocks.set(update.cid, commit);

  return { repo, snapshot: yield* exportCar(operation, update.cid, blocks) };
});

const describeWrite = (
  write: Reference.RecordWriteDescript,
): RecordOperation => {
  const path = `${write.collection}/${write.rkey}`;

  switch (write.action) {
    case WriteOpAction.Create:
      return { action: "create", path, cid: write.cid };
    case WriteOpAction.Update:
      return { action: "update", path, cid: write.cid, prev: write.prev };
    case WriteOpAction.Delete:
      return { action: "delete", path, cid: null, prev: write.cid };
  }
};

/** @internal */
export const verify = Effect.fn("SignedRepo.verify")(function* (
  did: string,
  signingKey: string,
  snapshot: Uint8Array | null,
  event: RepoDiff,
) {
  if (event.repo !== did)
    return yield* new RepositoryError({
      operation: "verify",
      message: "The update belongs to a different repository.",
    });

  if (event.blocks.byteLength > maxDiffBytes)
    return yield* new RepositoryError({
      operation: "verify",
      message: "The commit event exceeds the CAR diff limit.",
    });

  const current = yield* load(did, snapshot);
  const head = current?.repo.commit;

  if (
    event.since !== (head?.rev ?? null) ||
    String(event.prevData) !== String(head?.data)
  )
    return yield* new RepositoryError({
      operation: "verify",
      reason: "continuity",
      message: "The update does not continue the verified repo head.",
    });

  const { root, blocks } = yield* readArchive(event.blocks, "verify");

  const diff = yield* attempt(
    "verify",
    "Could not verify the signed repo diff.",
    () => verifyDiff(current?.repo ?? null, blocks, root, did, signingKey),
  );

  if (
    !diff.commit.cid.equals(event.commit) ||
    diff.commit.rev !== event.rev ||
    (head && event.rev <= head.rev)
  )
    return yield* new RepositoryError({
      operation: "verify",
      message:
        "The event CID or revision does not match a newer verified commit.",
    });

  const advertised = new Map(
    Arr.map(event.ops, (op) => [op.path, op] as const),
  );

  const matches =
    advertised.size === event.ops.length &&
    advertised.size === diff.writes.length &&
    Arr.every(diff.writes, (write) => {
      const verified = describeWrite(write);
      const operation = advertised.get(verified.path);

      return (
        operation?.action === verified.action &&
        String(operation.cid) === String(verified.cid) &&
        (verified.cid === null || blocks.has(verified.cid)) &&
        (operation.action === "create" ||
          operation.prev === undefined ||
          (verified.action !== "create" &&
            String(operation.prev) === String(verified.prev)))
      );
    });

  if (!matches)
    return yield* new RepositoryError({
      operation: "verify",
      message: "The event operations do not match the verified repo diff.",
    });

  const next = yield* applyCommit("verify", current, diff.commit);

  return next.snapshot;
});

/** @internal */
export const recover = Effect.fn("SignedRepo.recover")(function* (
  did: string,
  signingKey: string,
  previous: Uint8Array | null,
  snapshot: Uint8Array,
): Effect.fn.Return<RecoveredSnapshot, RepositoryError> {
  const current = yield* load(did, previous);
  const head = current?.repo.commit;
  const { root, blocks } = yield* readArchive(snapshot, "verify");

  // Verify complete tree reachability without borrowing blocks from the old snapshot.
  yield* attempt(
    "verify",
    "Could not verify the full repository snapshot.",
    () => verifyRepo(blocks, root, did, signingKey),
  );

  const update = yield* attempt(
    "verify",
    "Could not derive the repository transition.",
    () => verifyDiff(current?.repo ?? null, blocks, root, did, signingKey),
  );

  if (!isTid(update.commit.rev))
    return yield* new RepositoryError({
      operation: "verify",
      message: "The recovery snapshot revision is not a TID.",
    });

  if (head !== undefined && update.commit.rev <= head.rev)
    return yield* new RepositoryError({
      operation: "verify",
      message: "The recovery snapshot does not advance the verified revision.",
    });

  if (update.writes.length > 200)
    return yield* new RepositoryError({
      operation: "verify",
      message: "The recovery transition exceeds the commit operation limit.",
    });

  const ops = Arr.map(update.writes, describeWrite);

  for (const op of ops) {
    if (op.cid === null) continue;
    const bytes = blocks.get(op.cid);

    if (bytes === undefined)
      return yield* new RepositoryError({
        operation: "verify",
        message: "The recovery snapshot is missing a record block.",
      });

    update.commit.relevantBlocks.set(op.cid, bytes);
  }

  const car = yield* exportCar(
    "verify",
    update.commit.cid,
    update.commit.relevantBlocks,
  );

  if (car.byteLength > maxDiffBytes)
    return yield* new RepositoryError({
      operation: "verify",
      message: "The recovery diff exceeds the commit event size limit.",
    });

  const diff: RepoDiff = {
    repo: did,
    commit: update.commit.cid,
    rev: update.commit.rev,
    since: head?.rev ?? null,
    ops,
    blocks: car,
  };

  return {
    snapshot,
    diff: head === undefined ? diff : { ...diff, prevData: head.data },
  };
});
