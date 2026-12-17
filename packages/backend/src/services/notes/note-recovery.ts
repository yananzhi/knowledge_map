import { computeNoteMarkdownHash } from "./note-revision.js";
import { NoteAssets } from "./note-assets.js";
import { NoteStore, type StoredNoteTransaction } from "./note-store.js";

export type NoteRecoveryResult =
  | { readonly kind: "published"; readonly markdown: string }
  | { readonly kind: "rolled-back"; readonly markdown: string };

/** Reconciles one prepared note save using durable hashes and its exact before image. */
export class NoteRecovery {
  constructor(private readonly store: NoteStore, private readonly assets: NoteAssets) {}

  async reconcile(transaction: StoredNoteTransaction): Promise<NoteRecoveryResult> {
    const [before, current] = await Promise.all([
      this.store.readTransactionBackup(transaction.requestId),
      this.store.readBody(transaction.target),
    ]);
    if (computeNoteMarkdownHash(before) !== transaction.beforeSha256) {
      throw new Error("note-recovery: before image hash does not match transaction");
    }

    const currentHash = computeNoteMarkdownHash(current.markdown);
    if (currentHash === transaction.desiredSha256) {
      await this.assets.verifyCandidateAssets(
        transaction.target,
        current.markdown,
        transaction.candidateAssetPaths,
        transaction.retainedMissingPaths,
      );
      await this.cancelStagedUploads(transaction);
      return { kind: "published", markdown: current.markdown };
    }
    if (currentHash === transaction.beforeSha256) {
      await this.assets.removeUnreferencedCandidates(
        transaction.target,
        transaction.candidateAssetPaths,
        before,
      );
      await this.cancelStagedUploads(transaction);
      return { kind: "rolled-back", markdown: current.markdown };
    }
    throw new Error("note-recovery: current body matches neither transaction image");
  }

  private async cancelStagedUploads(transaction: StoredNoteTransaction): Promise<void> {
    for (const uploadId of transaction.uploadIds) {
      await this.assets.cancel(transaction.target, uploadId);
    }
  }
}
