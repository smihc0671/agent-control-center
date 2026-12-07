export function inside(root: string, candidate: string): boolean;
export function ordinaryAncestors(filename: string): Promise<void>;
export function inventory(root: string): Promise<Record<string, unknown>>;
export function verifyArtifact(
  root: string,
  commit: string,
  expectedManifestSha256?: string,
): Promise<{
  verified: boolean;
  commit: string;
  manifestSha256: string;
  fileCount: number;
  activationApproved: false;
}>;
