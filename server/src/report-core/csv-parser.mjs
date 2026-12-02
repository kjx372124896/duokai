const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true })
const GBK_DECODER = new TextDecoder('gbk')

export function decodeCsvBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('CSV input must be a Buffer.')
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { text: buffer.subarray(3).toString('utf8'), encoding: 'UTF-8 BOM' }
  }
  try {
    return { text: UTF8_FATAL.decode(buffer), encoding: 'UTF-8' }
  } catch {
    return { text: GBK_DECODER.decode(buffer), encoding: 'GBK' }
  }
}

export function parseCsvText(text) {
  if (typeof text !== 'string') throw new TypeError('CSV text must be a string.')
  const records = []
  let record = []
  let field = ''
  let inQuotes = false
  let touched = false

  const finishRecord = () => {
    record.push(field)
    if (!(record.length === 1 && record[0] === '')) records.push(record)
    record = []
    field = ''
    touched = false
  }

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (inQuotes) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          inQuotes = false
        }
      } else {
        field += character
      }
      touched = true
      continue
    }

    if (character === '"' && field.length === 0) {
      inQuotes = true
      touched = true
    } else if (character === ',') {
      record.push(field)
      field = ''
      touched = true
    } else if (character === '\n' || character === '\r') {
      if (character === '\r' && text[index + 1] === '\n') index += 1
      finishRecord()
    } else {
      field += character
      if (character !== ' ') touched = true
    }
  }

  if (inQuotes) throw new Error('CSV contains an unterminated quoted field.')
  if (touched || field.length > 0 || record.length > 0) finishRecord()
  return records
}

export function parseCsvBuffer(buffer) {
  const decoded = decodeCsvBuffer(buffer)
  const records = parseCsvText(decoded.text)
  if (records.length === 0) throw new Error('CSV file is empty.')

  const headers = records
    .shift()
    .map((value, index) => (index === 0 ? value.replace(/^\ufeff/, '').trim() : value.trim()))
  if (headers.length < 2 || !headers[0]?.includes('日期')) {
    throw new Error('CSV first column must be a date field and contain at least two columns.')
  }

  const rows = records.filter((row) => !(row.length === 1 && row[0] === ''))
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index].length !== headers.length) {
      throw new Error(
        'CSV row ' +
          (index + 2) +
          ' has ' +
          rows[index].length +
          ' columns; expected ' +
          headers.length +
          '.'
      )
    }
  }

  return { headers, rows, encoding: decoded.encoding }
}
