import koffi from 'koffi';

const crypt32 = koffi.load('crypt32.dll');
const kernel32 = koffi.load('kernel32.dll');
koffi.struct('ACC_DATA_BLOB', {
  cbData: 'uint32_t',
  pbData: 'uint8_t *',
});
const CryptUnprotectData = crypt32.func(
  'int32_t __stdcall CryptUnprotectData(const ACC_DATA_BLOB *input, void *description, const ACC_DATA_BLOB *entropy, void *reserved, void *prompt, uint32_t flags, _Out_ ACC_DATA_BLOB *output)',
);
const LocalFree = kernel32.func('void * __stdcall LocalFree(void *memory)');
const GetLastError = kernel32.func('uint32_t __stdcall GetLastError(void)');

const entropy = Buffer.from('AgentControlCenter:R4:WorkerCredential:v1', 'utf8');

export function unprotectWorkerPassword(ciphertext: Buffer): Buffer {
  if (ciphertext.length < 16 || ciphertext.length > 16_384) {
    throw new Error('Protected worker credential size is invalid.');
  }
  const input = { cbData: ciphertext.length, pbData: ciphertext };
  const additionalEntropy = { cbData: entropy.length, pbData: entropy };
  const output = {} as { cbData: number; pbData: unknown };
  if (!CryptUnprotectData(input, null, additionalEntropy, null, null, 0, output)) {
    throw new Error(
      `CryptUnprotectData failed with Win32 error ${String(GetLastError() as number)}.`,
    );
  }
  try {
    if (output.cbData < 16 || output.cbData > 1024 || output.cbData % 2 !== 0) {
      throw new Error('Unprotected worker credential size is invalid.');
    }
    const plaintext = Buffer.from(koffi.view(output.pbData, output.cbData));
    for (let offset = 0; offset < plaintext.length; offset += 2) {
      if (plaintext.readUInt16LE(offset) === 0) {
        plaintext.fill(0);
        throw new Error('Unprotected worker credential contains an invalid NUL character.');
      }
    }
    const terminated = Buffer.alloc(plaintext.length + 2);
    plaintext.copy(terminated);
    plaintext.fill(0);
    return terminated;
  } finally {
    Buffer.from(koffi.view(output.pbData, output.cbData)).fill(0);
    LocalFree(output.pbData);
  }
}
