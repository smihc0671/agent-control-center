export function createBackup(
  source: string,
  target: string,
): Promise<{
  sha256: string;
  restoreCopyVerified: boolean;
  admissionFrozen: false;
  canTerminate: false;
}>;
export function verifyBackup(
  filename: string,
  expectedHash?: string,
): Promise<{ sha256: string; integrity: string }>;
export function recoverCopy(copy: string, target: string): ReturnType<typeof createBackup>;
