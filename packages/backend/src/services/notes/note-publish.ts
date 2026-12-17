import type { NoteAsset, NoteTarget } from "@knowledge-world/shared";
import { computeNoteMarkdownHash } from "./note-revision.js";
import { NoteAssets } from "./note-assets.js";
import { NoteStore, type StoredNoteTransaction } from "./note-store.js";

export interface PrepareNotePublishInput {
  readonly requestId: string;
  readonly target: NoteTarget;
  readonly baseRevision: string;
  readonly beforeMarkdown: string;
  readonly desiredMarkdown: string;
  readonly uploadIds: readonly string[];
  readonly retainedMissingPaths: readonly string[];
  readonly createdAt: string;
}

/** Persists the before image and intent before a save can publish files. */
export class NotePublish {
  constructor(private readonly store: NoteStore, private readonly assets: NoteAssets) {}

  async prepare(input: PrepareNotePublishInput): Promise<StoredNoteTransaction> {
    const candidateAssetPaths = await this.assets.candidateNewAssetPaths(
      input.target,
      input.desiredMarkdown,
      input.uploadIds,
      input.retainedMissingPaths,
    );
    const transaction: StoredNoteTransaction = {
      requestId: input.requestId,
      kind: "save",
      state: "prepared",
      target: input.target,
      beforeSha256: computeNoteMarkdownHash(input.beforeMarkdown),
      desiredSha256: computeNoteMarkdownHash(input.desiredMarkdown),
      baseRevision: input.baseRevision,
      uploadIds: [...new Set(input.uploadIds)],
      retainedMissingPaths: [...new Set(input.retainedMissingPaths)],
      candidateAssetPaths,
      createdAt: input.createdAt,
    };
    await this.store.prepareTransaction(transaction, input.beforeMarkdown);
    return transaction;
  }

  async publish(
    transaction: StoredNoteTransaction,
    markdown: string,
    retainedMissingPaths: readonly string[],
    writeMarkdown: () => Promise<void>,
  ): Promise<NoteAsset[]> {
    if (computeNoteMarkdownHash(markdown) !== transaction.desiredSha256) {
      throw new Error("note-publish: desired markdown differs from prepared transaction");
    }
    const assets = await this.assets.publish(
      transaction.target,
      markdown,
      transaction.uploadIds,
      retainedMissingPaths,
      writeMarkdown,
    );
    await this.store.writeTransaction({ ...transaction, state: "published" });
    return assets;
  }

  async finish(requestId: string): Promise<void> {
    await this.store.removeTransaction(requestId);
  }
}
