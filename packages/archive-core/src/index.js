// @goldnat/archive-core - pure functions that turn text / bytes held in
// memory into derived records. No storage, no files, no network, no keys.
export { foldHebrew, rawTokens, forms, indexText, queryTerms, ftsMatch, nameKey } from './normalize.js';
export { parseNumber, currencyOf, amounts, deadline, sentences, INVOICE_RE, RECEIPT_RE } from './extract.js';
export { decodeWords, parseHeaders, parseMessage, parseAddressList, mboxMessages, htmlToText } from './mail-parse.js';
export { parseNotification } from './notify.js';
export {
  parseMail, parseMbox, parseCalendar, parseContacts, parseCsv, parseDateCell, parseStatement, parseStatementRows,
  parsePdfStatementText, parseFileContent, fileTextRecord, mainAmount, TEXT_EXT, FILE_EXT,
} from './import.js';
export { PROFILES } from './profiles.js';
export { makeRecord, dedupeRecords, snippetOf, decodeText } from './records.js';
export { linkRecords, EntityIndex, nameSimilarity, ownText } from './link.js';
export {
  E5Embedder, HashEmbedder, E5_MODEL, FUSION, passageText, normalise, quantise, dequantise, cosine, rankVectors, fuseRankings,
} from './embed.js';
export { docxText, xlsxText } from './zip.js';
export { toIngestItem } from './ingest.js';
export { PROTOCOL_VERSION } from './protocol.js';
