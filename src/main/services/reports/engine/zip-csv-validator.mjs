import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const GBK_DECODER = new TextDecoder("gbk");
const CRC_TABLE = new Uint32Array(256);

for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
  }
  CRC_TABLE[index] = value >>> 0;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function decodeZipName(bytes, flags) {
  if (flags & 0x0800) return UTF8_FATAL.decode(bytes);
  try { return UTF8_FATAL.decode(bytes); } catch { return GBK_DECODER.decode(bytes); }
}

function findEndOfCentralDirectory(buffer) {
  const minimum = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new Error("ZIP end-of-central-directory record was not found.");
}

function parseZipEntries(buffer, { maxEntryBytes = 250 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error("ZIP data is empty or truncated.");
  if (buffer.readUInt32LE(0) !== 0x04034b50 && buffer.readUInt32LE(0) !== 0x06054b50) {
    throw new Error("Downloaded file is not a ZIP archive.");
  }

  const eocd = findEndOfCentralDirectory(buffer);
  const diskNumber = buffer.readUInt16LE(eocd + 4);
  const centralDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
    throw new Error("Multi-disk ZIP archives are not supported.");
  }
  if (entryCount === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) {
    throw new Error("ZIP64 archives are not supported by this validator.");
  }
  if (centralOffset + centralSize > eocd || centralOffset < 0) {
    throw new Error("ZIP central directory bounds are invalid.");
  }

  const entries = [];
  let offset = centralOffset;
  let totalUncompressed = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("ZIP central directory entry is invalid.");
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const expectedCrc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const recordLength = 46 + nameLength + extraLength + commentLength;
    if (offset + recordLength > buffer.length) throw new Error("ZIP entry metadata is truncated.");

    const nameBytes = buffer.subarray(offset + 46, offset + 46 + nameLength);
    const name = decodeZipName(nameBytes, flags).replaceAll("\\", "/");
    if (name.startsWith("/") || name.split("/").some((part) => part === "..")) {
      throw new Error("ZIP archive contains an unsafe entry path.");
    }
    if (flags & 0x0001) throw new Error("Encrypted ZIP entries are not supported.");
    if (uncompressedSize > maxEntryBytes) throw new Error("ZIP entry exceeds the configured size limit.");
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxEntryBytes) throw new Error("ZIP archive exceeds the configured uncompressed size limit.");

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error("ZIP local file header is invalid.");
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataOffset + compressedSize;
    if (dataEnd > buffer.length) throw new Error("ZIP compressed data is truncated.");

    const compressed = buffer.subarray(dataOffset, dataEnd);
    let content;
    if (method === 0) content = Buffer.from(compressed);
    else if (method === 8) content = inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
    else throw new Error("ZIP compression method is not supported.");

    if (content.length !== uncompressedSize || crc32(content) !== expectedCrc) {
      throw new Error("ZIP entry size or CRC validation failed.");
    }

    entries.push({ name, content, compressedSize, uncompressedSize, method });
    offset += recordLength;
  }
  return entries;
}

function decodeCsv(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { text: buffer.subarray(3).toString("utf8"), encoding: "UTF-8 BOM" };
  }
  try {
    return { text: UTF8_FATAL.decode(buffer), encoding: "UTF-8" };
  } catch {
    return { text: GBK_DECODER.decode(buffer), encoding: "GBK" };
  }
}

function inspectCsv(text) {
  let inQuotes = false;
  let field = "";
  let firstField = "";
  let columnIndex = 0;
  let rowHasContent = false;
  let rowNumber = 0;
  let headerColumns = 0;
  let dataRows = 0;
  const dateValues = new Set();

  const finishField = () => {
    if (columnIndex === 0) firstField = field;
    field = "";
  };

  const finishRow = () => {
    finishField();
    if (rowHasContent || firstField.length > 0) {
      const columns = columnIndex + 1;
      if (rowNumber === 0) {
        headerColumns = columns;
        if (!firstField.replace(/^\ufeff/, "").trim().includes("日期")) {
          throw new Error("CSV first column is not a date field.");
        }
      } else {
        if (columns !== headerColumns) {
          throw new Error("CSV row column count does not match the header.");
        }
        dataRows += 1;
        const value = firstField.trim();
        if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(value)) dateValues.add(value);
      }
      rowNumber += 1;
    }
    field = "";
    firstField = "";
    columnIndex = 0;
    rowHasContent = false;
  };

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inQuotes) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          if (columnIndex === 0) field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else if (columnIndex === 0) {
        field += character;
      }
      rowHasContent = true;
      continue;
    }

    if (character === '"' && field.length === 0) {
      inQuotes = true;
      rowHasContent = true;
    } else if (character === ",") {
      finishField();
      columnIndex += 1;
      rowHasContent = true;
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      finishRow();
    } else {
      if (columnIndex === 0) field += character;
      if (character.trim() !== "") rowHasContent = true;
    }
  }

  if (inQuotes) throw new Error("CSV contains an unterminated quoted field.");
  if (rowHasContent || field.length > 0 || firstField.length > 0 || columnIndex > 0) finishRow();
  if (rowNumber === 0 || headerColumns < 2) throw new Error("CSV header is missing or invalid.");

  const sortedDates = [...dateValues].sort();
  return {
    columns: headerColumns,
    dataRows,
    dateValues: sortedDates,
    dateMin: sortedDates[0] ?? null,
    dateMax: sortedDates.at(-1) ?? null,
  };
}

export function validateZipCsv(buffer, options = {}) {
  const entries = parseZipEntries(buffer, options);
  const csvEntries = entries.filter((entry) => entry.name.toLowerCase().endsWith(".csv"));
  if (csvEntries.length !== 1) throw new Error("ZIP archive must contain exactly one CSV file.");
  const csvEntry = csvEntries[0];
  const decoded = decodeCsv(csvEntry.content);
  const stats = inspectCsv(decoded.text);
  if (stats.dataRows > 0 && stats.dateValues.length === 0) {
    throw new Error("CSV data rows do not contain recognizable dates in the first column.");
  }
  return {
    archiveEntries: entries.map(({ name, compressedSize, uncompressedSize, method }) => ({
      name, compressedSize, uncompressedSize, method,
    })),
    csvName: csvEntry.name,
    csvBytes: csvEntry.content.length,
    encoding: decoded.encoding,
    ...stats,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    csvBuffer: csvEntry.content,
  };
}
