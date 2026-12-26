export interface ParsedTestCase {
  input: string
  expectedOutput: string
  isSample: boolean
  explanation?: string
}

export interface ParseResult {
  testCases: ParsedTestCase[]
  warnings: string[]
}

function normalizeHeader(header: string): string {
  return header.trim().toLowerCase().replace(/[\s_-]+/g, '')
}

function parseBooleanValue(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') return raw !== 0
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase()
    if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes' || trimmed === 'sample') {
      return true
    }
    if (trimmed === 'false' || trimmed === '0' || trimmed === 'no' || trimmed === 'hidden') {
      return false
    }
  }
  return fallback
}

/**
 * Parses a JSON string containing an array of test cases or `{ testCases: [...] }`.
 */
export function parseJsonTestCases(rawText: string, defaultIsSample = false): ParseResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error('Invalid JSON syntax. Please provide a valid JSON array of test cases.')
  }

  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).testCases)
      ? ((parsed as Record<string, unknown>).testCases as unknown[])
      : null

  if (!items) {
    throw new Error('JSON must be an array of test case objects or `{ "testCases": [...] }`.')
  }

  if (items.length === 0) {
    throw new Error('JSON testCases list is empty.')
  }

  const testCases: ParsedTestCase[] = items.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Item #${idx + 1} must be an object.`)
    }
    const obj = item as Record<string, unknown>
    const inputRaw = obj.input ?? obj.stdin ?? ''
    const outputRaw = obj.expectedOutput ?? obj.expected_output ?? obj.output ?? obj.stdout

    if (typeof inputRaw !== 'string') {
      throw new Error(`Item #${idx + 1} "input" must be a string.`)
    }
    if (typeof outputRaw !== 'string') {
      throw new Error(`Item #${idx + 1} must include a string "expectedOutput" (or "output").`)
    }

    const isSample = parseBooleanValue(
      obj.isSample ?? obj.is_sample ?? obj.sample,
      defaultIsSample,
    )
    const explanation = typeof obj.explanation === 'string' && obj.explanation.trim()
      ? obj.explanation.trim()
      : undefined

    return {
      input: inputRaw,
      expectedOutput: outputRaw,
      isSample,
      ...(explanation ? { explanation } : {}),
    }
  })

  return { testCases, warnings: [] }
}

/**
 * RFC-4180 compliant CSV parser supporting multiline quoted values and escaped quotes.
 */
function parseCsvRows(text: string): string[][] {
  const rows: string[][] = []
  let currentRow: string[] = []
  let currentCell = ''
  let inQuotes = false

  const normalized = text.replace(/^\uFEFF/, '')

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]
    const next = normalized[i + 1]

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentCell += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        currentCell += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      currentRow.push(currentCell)
      currentCell = ''
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentCell)
      rows.push(currentRow)
      currentRow = []
      currentCell = ''
      i++
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentCell)
      rows.push(currentRow)
      currentRow = []
      currentCell = ''
    } else {
      currentCell += ch
    }
  }

  if (inQuotes) {
    throw new Error('Malformed CSV: unclosed quote detected.')
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell)
    rows.push(currentRow)
  }

  return rows.filter((row) => !(row.length === 1 && row[0]?.trim() === ''))
}

/**
 * Parses a CSV string with header columns (`input`, `expectedOutput`, optional `isSample`, `explanation`).
 */
export function parseCsvTestCases(rawText: string, defaultIsSample = false): ParseResult {
  const rows = parseCsvRows(rawText)
  if (rows.length < 2) {
    throw new Error(
      'CSV must include a header row (e.g. input,expectedOutput,isSample,explanation) and at least one test case row.',
    )
  }

  const headers = rows[0]!.map(normalizeHeader)
  const inputIdx = headers.findIndex((h) => h === 'input' || h === 'stdin')
  const outputIdx = headers.findIndex(
    (h) => h === 'expectedoutput' || h === 'output' || h === 'stdout',
  )
  const sampleIdx = headers.findIndex((h) => h === 'issample' || h === 'sample')
  const explanationIdx = headers.findIndex((h) => h === 'explanation' || h === 'note')

  if (inputIdx === -1 || outputIdx === -1) {
    throw new Error(
      'CSV header must contain "input" and "expectedOutput" (or "output") columns.',
    )
  }

  const testCases: ParsedTestCase[] = []
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!
    const input = row[inputIdx] ?? ''
    const expectedOutput = row[outputIdx]
    if (expectedOutput === undefined) {
      throw new Error(`CSV row #${i + 1} is missing the expectedOutput column.`)
    }

    const isSample =
      sampleIdx !== -1 ? parseBooleanValue(row[sampleIdx], defaultIsSample) : defaultIsSample
    const explanationRaw = explanationIdx !== -1 ? row[explanationIdx]?.trim() : undefined

    testCases.push({
      input,
      expectedOutput,
      isSample,
      ...(explanationRaw ? { explanation: explanationRaw } : {}),
    })
  }

  return { testCases, warnings: [] }
}

function classifyPairedFilename(
  fileName: string,
): { role: 'input' | 'output'; key: string; isSampleHint: boolean } | null {
  const baseName = fileName.split(/[/\\]/).pop() || fileName
  const lower = baseName.toLowerCase()
  const isSampleHint = lower.includes('sample')

  // Pattern 1: <stem>.in / <stem>.out / <stem>.ans
  const extMatch = baseName.match(/^(.+?)\.(in|out|ans)$/i)
  if (extMatch && extMatch[1] && extMatch[2]) {
    return {
      role: extMatch[2].toLowerCase() === 'in' ? 'input' : 'output',
      key: extMatch[1].toLowerCase(),
      isSampleHint,
    }
  }

  // Pattern 2: input<key>.txt / output<key>.txt / in_<key>.txt / out_<key>.txt
  const prefixMatch = baseName.match(/^(input|in|output|out)[_-]?([a-z0-9_-]*)\.(txt|dat)$/i)
  if (prefixMatch && prefixMatch[1]) {
    const prefix = prefixMatch[1].toLowerCase()
    const key = (prefixMatch[2] || 'default').toLowerCase()
    return {
      role: prefix === 'input' || prefix === 'in' ? 'input' : 'output',
      key: isSampleHint ? `sample:${key}` : key,
      isSampleHint,
    }
  }

  return null
}

/**
 * Pairs competitive-programming style `.in`/`.out` or `input*.txt`/`output*.txt` files.
 */
export function parsePairedTestCaseFiles(
  files: Array<{ name: string; content: string }>,
  defaultIsSample = false,
): ParseResult {
  const groups = new Map<
    string,
    { input?: string; output?: string; inputName?: string; outputName?: string; isSampleHint: boolean }
  >()
  const warnings: string[] = []

  for (const file of files) {
    const classified = classifyPairedFilename(file.name)
    if (!classified) {
      warnings.push(`Ignored unrecognized file "${file.name}". Use .in/.out or input*.txt/output*.txt.`)
      continue
    }

    const entry = groups.get(classified.key) || { isSampleHint: false }
    entry.isSampleHint = entry.isSampleHint || classified.isSampleHint
    if (classified.role === 'input') {
      entry.input = file.content
      entry.inputName = file.name
    } else {
      entry.output = file.content
      entry.outputName = file.name
    }
    groups.set(classified.key, entry)
  }

  const sortedKeys = Array.from(groups.keys()).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }),
  )

  const testCases: ParsedTestCase[] = []
  for (const key of sortedKeys) {
    const entry = groups.get(key)!
    if (entry.input !== undefined && entry.output !== undefined) {
      testCases.push({
        input: entry.input,
        expectedOutput: entry.output,
        isSample: entry.isSampleHint ? true : defaultIsSample,
      })
    } else if (entry.inputName) {
      warnings.push(`Skipped "${entry.inputName}" — missing matching output file.`)
    } else if (entry.outputName) {
      warnings.push(`Skipped "${entry.outputName}" — missing matching input file.`)
    }
  }

  if (testCases.length === 0) {
    throw new Error(
      'No matched input/output file pairs found. Pair files like 1.in & 1.out or input1.txt & output1.txt.',
    )
  }

  return { testCases, warnings }
}
