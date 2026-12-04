export function profileFolderName(value: string): string {
  const cleaned = value
    .trim()
    // eslint-disable-next-line no-control-regex -- Windows directory names disallow these characters.
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .slice(0, 48)
    .replace(/[. ]+$/g, '')
  const name = cleaned || 'shop'
  return /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name) ? '_' + name : name
}
