export const sourceFileThresholds: Readonly<{
  reviewLines: number;
  maximumLines: number;
}>;

export function classifySourceFileSize(
  relativeFile: string,
  lineCount: number,
): { level: 'warning' | 'error'; message: string } | undefined;
