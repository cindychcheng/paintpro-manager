// Shared with the client (client/src/utils/jobAddress.ts re-exports it), like totals.ts.
// Lines for the PDF's "Job Address" block.
// The document's own property address wins; when it is empty, the client's job address is used,
// as before. Returns [] when there is neither (the block is then not printed).
export interface JobAddressSource {
  property_address?: string | null;
  job_address?: string | null;
  job_city?: string | null;
  job_state?: string | null;
  job_zip_code?: string | null;
}

export function jobAddressLines(doc: JobAddressSource): string[] {
  const property = (doc.property_address || '').trim();
  if (property) {
    return property.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }
  const lines: string[] = [];
  if (doc.job_address) lines.push(doc.job_address);
  const location = [doc.job_city, doc.job_state, doc.job_zip_code].filter(Boolean).join(', ');
  if (location) lines.push(location);
  return lines;
}
