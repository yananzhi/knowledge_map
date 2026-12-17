import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import { z } from "zod";
import {
  NoteProposalKindSchema,
  NoteProposalConflictSchema,
  NoteProposalStatusSchema,
  NoteScopeSchema,
  NoteTargetSchema,
} from "@knowledge-world/shared";
import { atomicRename } from "../concurrency/atomic-rename.js";

const ProposalSourceSchema = z.object({
  sessionId: z.string().min(1).optional(),
  requestId: z.string().uuid().optional(),
  toolCallId: z.string().min(1).optional(),
  answerId: z.string().min(1).optional(),
}).strict();

const ProposalResultSchema = z.object({
  revision: z.string().min(1),
  commit: z.string().min(1).nullable(),
  beforeCommit: z.string().nullable(),
}).strict();

const ProposalAttachmentSchema = z.object({
  imageId: z.string().min(1),
  path: z.string().regex(/^\.\/assets\/[a-f0-9]{64}\.(?:png|jpe?g|webp|gif)$/),
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  byteLength: z.number().int().positive().max(20 * 1024 * 1024),
  alt: z.string().max(300).optional(),
}).strict();

const StoredProposalSchema = z.object({
  proposalId: z.string().uuid(),
  kind: NoteProposalKindSchema,
  status: NoteProposalStatusSchema,
  scope: NoteScopeSchema,
  target: NoteTargetSchema.optional(),
  baseRevision: z.string().nullable(),
  baseMarkdown: z.string(),
  proposedMarkdown: z.string(),
  changeCount: z.number().int().nonnegative(),
  summary: z.string(),
  title: z.string().min(1).max(160).optional(),
  parentId: z.string().min(1).optional(),
  parentLabel: z.string().min(1).optional(),
  source: ProposalSourceSchema.optional(),
  /** User-approved chat images copied into the note when this proposal is applied. */
  attachments: z.array(ProposalAttachmentSchema).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  result: ProposalResultSchema.optional(),
  errorCode: z.string().optional(),
  conflicts: z.array(NoteProposalConflictSchema).optional(),
  previewToken: z.string().optional(),
  previewRevision: z.string().optional(),
}).strict();

export type StoredNoteProposal = z.infer<typeof StoredProposalSchema>;
export type NoteProposalSource = z.infer<typeof ProposalSourceSchema>;

export class NoteProposalStoreError extends Error {
  constructor(readonly kind: "missing" | "corrupt", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NoteProposalStoreError";
  }
}

/**
 * Runtime-only proposal records. They live under `.kw-notes/` (not in Git);
 * applying a proposal is what creates a real note version and Git commit.
 */
export class NoteProposalStore {
  private readonly mapDir: string;
  private readonly proposalDirectory: string;
  private readonly scope: z.infer<typeof NoteScopeSchema>;

  constructor(mapDir: string, scope: z.infer<typeof NoteScopeSchema>) {
    this.mapDir = path.resolve(mapDir);
    this.proposalDirectory = path.join(this.mapDir, ".kw-notes", "proposals");
    this.scope = NoteScopeSchema.parse(scope);
  }

  async read(proposalId: string): Promise<StoredNoteProposal | null> {
    const filePath = this.proposalPath(proposalId);
    try {
      const raw: unknown = await fse.readJson(filePath);
      const proposal = StoredProposalSchema.parse(raw);
      this.assertScope(proposal);
      if (proposal.proposalId !== proposalId) throw new Error("proposal id mismatch");
      return proposal;
    } catch (error) {
      if (isMissingError(error)) return null;
      throw new NoteProposalStoreError("corrupt", "note proposal record is corrupt", { cause: error });
    }
  }

  async write(proposal: StoredNoteProposal): Promise<void> {
    const parsed = StoredProposalSchema.parse(proposal);
    this.assertScope(parsed);
    await fse.ensureDir(this.proposalDirectory);
    const filePath = this.proposalPath(parsed.proposalId);
    const temporaryPath = path.join(this.proposalDirectory, `.proposal-${randomUUID()}.tmp`);
    try {
      await fse.writeFile(temporaryPath, `${JSON.stringify(parsed, null, 2)}\n`, { flag: "wx" });
      await atomicRename(temporaryPath, filePath);
    } finally {
      await fse.remove(temporaryPath).catch(() => undefined);
    }
  }

  async remove(proposalId: string): Promise<void> {
    await fse.remove(this.proposalPath(proposalId));
  }

  async list(): Promise<StoredNoteProposal[]> {
    let entries: string[];
    try {
      entries = await fse.readdir(this.proposalDirectory);
    } catch (error) {
      if (isMissingError(error)) return [];
      throw new NoteProposalStoreError("corrupt", "note proposal directory is unreadable", { cause: error });
    }
    const proposals: StoredNoteProposal[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const proposalId = entry.slice(0, -5);
      if (!z.string().uuid().safeParse(proposalId).success) {
        throw new NoteProposalStoreError("corrupt", "note proposal directory contains an invalid id");
      }
      const proposal = await this.read(proposalId);
      if (proposal) proposals.push(proposal);
    }
    return proposals;
  }

  private assertScope(proposal: StoredNoteProposal): void {
    if (proposal.scope.userId !== this.scope.userId || proposal.scope.mapId !== this.scope.mapId) {
      throw new NoteProposalStoreError("corrupt", "note proposal belongs to a different map scope");
    }
    if (proposal.target) {
      if (
        proposal.target.userId !== this.scope.userId
        || proposal.target.mapId !== this.scope.mapId
      ) {
        throw new NoteProposalStoreError("corrupt", "note proposal target belongs to a different map scope");
      }
    }
  }

  private proposalPath(proposalId: string): string {
    if (!z.string().uuid().safeParse(proposalId).success) {
      throw new NoteProposalStoreError("missing", "invalid note proposal id");
    }
    return path.join(this.proposalDirectory, `${proposalId}.json`);
  }
}

function isMissingError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
