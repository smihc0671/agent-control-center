export function publishArtifact(
  source: string,
  destination: string,
  commit: string,
  digest: string,
): Promise<{ verified: boolean }>;
