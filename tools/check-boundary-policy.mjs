export const sourceFileThresholds = Object.freeze({
  reviewLines: 400,
  maximumLines: 600,
});

export function classifySourceFileSize(relativeFile, lineCount) {
  if (isExcludedFromSizeReview(relativeFile)) return undefined;

  if (lineCount > sourceFileThresholds.maximumLines) {
    return {
      level: 'error',
      message: `${relativeFile} has ${lineCount} lines; maximum is ${sourceFileThresholds.maximumLines}`,
    };
  }

  if (lineCount >= sourceFileThresholds.reviewLines) {
    return {
      level: 'warning',
      message: `${relativeFile} has ${lineCount} lines; review cohesion and responsibilities (warning threshold ${sourceFileThresholds.reviewLines})`,
    };
  }

  return undefined;
}

function isExcludedFromSizeReview(relativeFile) {
  const normalized = relativeFile.replaceAll('\\', '/');
  return (
    normalized.includes('/migrations/') ||
    normalized.includes('/fixtures/') ||
    normalized.includes('/generated/') ||
    normalized.endsWith('/migrations.ts')
  );
}
