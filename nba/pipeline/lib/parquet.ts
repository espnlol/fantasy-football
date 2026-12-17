import { parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';

export type ParquetRow = Record<string, string | number | boolean | null>;

/** hyparquet returns int32/int64 columns as bigint; every consumer here wants plain numbers
 * (NBA ids all fit safely in a JS number), so this flattens them once at the source. */
function normalizeRow(row: Record<string, unknown>): ParquetRow {
  const out: ParquetRow = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = typeof value === 'bigint' ? Number(value) : (value as ParquetRow[string]);
  }
  return out;
}

export async function parseParquet(buffer: ArrayBuffer, columns?: string[]): Promise<ParquetRow[]> {
  const rows = await parquetReadObjects({ file: buffer, compressors, columns });
  return rows.map(normalizeRow);
}
