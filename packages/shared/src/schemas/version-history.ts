import { z } from "zod";

/** User-friendly commit info for version history display */
export const CommitInfoForUserSchema = z.object({
  hash: z.string(),
  fullHash: z.string(),
  message: z.string(),
  userMessage: z.string(),
  timestamp: z.string(),
  isCurrentHead: z.boolean(),
});
export type CommitInfoForUser = z.infer<typeof CommitInfoForUserSchema>;

/** Version list response */
export const VersionListResponseSchema = z.object({
  commits: z.array(CommitInfoForUserSchema),
  total: z.number(),
});
export type VersionListResponse = z.infer<typeof VersionListResponseSchema>;

/** Revert request body */
export const RevertRequestSchema = z.object({
  commitHash: z.string(),
  reason: z.string().optional(),
});
export type RevertRequest = z.infer<typeof RevertRequestSchema>;

/** Revert response */
export const RevertResponseSchema = z.object({
  success: z.boolean(),
  newCommit: z.object({
    hash: z.string(),
    message: z.string(),
    timestamp: z.string(),
  }).optional(),
  revertedCommitCount: z.number(),
  warnings: z.array(z.string()),
});
export type RevertResponse = z.infer<typeof RevertResponseSchema>;
