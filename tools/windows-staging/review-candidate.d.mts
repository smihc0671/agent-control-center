export function candidateSourceAllowed(name: string): boolean;
export function worktreePin(): Promise<{
  baselineCommit: string;
  sourceSha256: string;
  files: Record<string, string>;
}>;
export function verifyReviewCandidate(
  root: string,
  sourceSha256: string,
  expectedManifestSha256: string,
): Promise<{
  verified: true;
  root: string;
  sourceSha256: string;
  manifestSha256: string;
  inventoryEntries: number;
  sourceFiles: number;
  commitPinned: false;
  publicationApproved: false;
  activationApproved: false;
}>;
