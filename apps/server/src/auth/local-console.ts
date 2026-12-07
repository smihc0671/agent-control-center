import { timingSafeEqual } from 'node:crypto';
import process from 'node:process';

export function requireLocalInteractiveConsole(): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Owner enrollment and recovery require an interactive local console.');
  }
}

export function confirmMatchingPasswords(password: string, confirmation: string): void {
  const passwordBytes = Buffer.from(password);
  const confirmationBytes = Buffer.from(confirmation);
  if (
    passwordBytes.length !== confirmationBytes.length ||
    !timingSafeEqual(passwordBytes, confirmationBytes)
  ) {
    throw new Error('Password confirmation does not match.');
  }
}
