// icebird patch: short-reads
//
// Upstream: hyparquet 1.34.3, which icebird 0.10.4 uses to read the Parquet
// data files.
// Issue: none filed. The defect depends on the network, not on the table.
//
// Defect: a range request can come back with `206` and the correct headers
// and still deliver fewer bytes than the range holds. This occurs when a
// network hop cuts a large body short. hyparquet does not check the length.
// It parses the short buffer and fails far from the cause, with a message
// such as "Invalid typed array length".
//
// Patch: compare the length of each range read with the length it asked
// for. Read the range again, up to SHORT_READ_RETRIES more times. Then fail
// with a message that names the file and the range.
//
// Removal: see README.md in this folder.

// How many more times a short range read is tried before it fails.
export const SHORT_READ_RETRIES = 2;

/**
 * Wrap an icebird resolver so a range read must return every byte it asked for.
 *
 * @param {{reader: (path: string, byteLength?: number) => any}} base
 * @returns {{reader: (path: string, byteLength?: number) => any}}
 */
export function verifiedResolver(base) {
  return {
    ...base,
    async reader(path, byteLength) {
      const source = await base.reader(path, byteLength);
      return {
        ...source,
        async slice(start, end) {
          const wanted = Math.min(end ?? source.byteLength, source.byteLength) - start;
          let received = 0;
          for (let attempt = 0; attempt <= SHORT_READ_RETRIES; attempt++) {
            // eslint-disable-next-line no-await-in-loop -- each try follows the one that came up short
            const buffer = await source.slice(start, end);
            received = buffer.byteLength;
            if (received === wanted) {return buffer;}
          }
          throw new Error(`Short read from ${path}: asked for ${wanted} bytes at ${start} and got ${received}`);
        },
      };
    },
  };
}
