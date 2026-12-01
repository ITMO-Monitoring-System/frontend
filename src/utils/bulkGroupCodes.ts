export const MAX_BULK_GROUP_CODES = 100;

export function parseBulkGroupCodes(input: string) {
  const codes: string[] = [];
  const skipped: { code: string; reason: string }[] = [];
  const seen = new Set<string>();
  let total = 0;

  // Keep the preview bounded even when a large list is pasted.
  for (const [raw] of input.matchAll(/[^,\r\n]+/g)) {
    const code = raw.trim();
    if (!code) continue;
    if (++total > MAX_BULK_GROUP_CODES) break;

    if (Array.from(code).length > 25) {
      skipped.push({ code, reason: 'Код длиннее 25 символов' });
    } else if (code === '.' || code === '..' || /[\/\\\p{Cc}]/u.test(code)) {
      skipped.push({ code, reason: 'Код содержит недопустимые символы' });
    } else if (seen.has(code)) {
      skipped.push({ code, reason: 'Дублируется в списке' });
    } else {
      seen.add(code);
      codes.push(code);
    }
  }

  return { codes, skipped, overLimit: total > MAX_BULK_GROUP_CODES };
}
