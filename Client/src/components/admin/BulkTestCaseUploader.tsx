import { useState, useRef } from 'react'
import {
  Upload,
  FileJson,
  FileSpreadsheet,
  Files,
  Download,
  Check,
  AlertCircle,
  AlertTriangle,
  X,
} from 'lucide-react'
import { Button, Badge } from '../ui'
import {
  parseJsonTestCases,
  parseCsvTestCases,
  parsePairedTestCaseFiles,
  type ParsedTestCase,
} from '../../utils/testCaseParser'

interface BulkTestCaseUploaderProps {
  onApply: (testCases: ParsedTestCase[], mode: 'append' | 'replace') => Promise<void> | void
  onClose?: () => void
  isSaving?: boolean
  existingCount?: number
  allowDirectSave?: boolean
}

type InputTab = 'files' | 'paste'

const SAMPLE_JSON = JSON.stringify(
  [
    {
      input: '5\n1 2 3 4 5',
      expectedOutput: '15',
      isSample: true,
      explanation: 'Sum of 1..5 is 15',
    },
    {
      input: '3\n10 20 30',
      expectedOutput: '60',
      isSample: false,
    },
  ],
  null,
  2,
)

const SAMPLE_CSV = `input,expectedOutput,isSample,explanation
"5
1 2 3 4 5","15",true,"Sum of 1..5 is 15"
"3
10 20 30","60",false,""`

function downloadTemplate(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

export function BulkTestCaseUploader({
  onApply,
  onClose,
  isSaving = false,
  existingCount = 0,
  allowDirectSave = false,
}: BulkTestCaseUploaderProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const [activeTab, setActiveTab] = useState<InputTab>('files')
  const [pasteFormat, setPasteFormat] = useState<'json' | 'csv'>('json')
  const [pasteText, setPasteText] = useState<string>('')
  const [mode, setMode] = useState<'append' | 'replace'>(
    existingCount > 0 ? 'append' : 'replace',
  )
  const [defaultIsSample, setDefaultIsSample] = useState<boolean>(false)

  const [parsedCases, setParsedCases] = useState<ParsedTestCase[]>([])
  const [warnings, setWarnings] = useState<string[]>([])
  const [error, setError] = useState<string>('')
  const [sourceLabel, setSourceLabel] = useState<string>('')

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return

    setError('')
    setWarnings([])
    setParsedCases([])

    const files = Array.from(fileList)
    try {
      if (files.length === 1) {
        const single = files[0]!
        const lower = single.name.toLowerCase()
        const text = await single.text()

        if (lower.endsWith('.json')) {
          const result = parseJsonTestCases(text, defaultIsSample)
          setParsedCases(result.testCases)
          setWarnings(result.warnings)
          setSourceLabel(single.name)
          return
        }

        if (lower.endsWith('.csv')) {
          const result = parseCsvTestCases(text, defaultIsSample)
          setParsedCases(result.testCases)
          setWarnings(result.warnings)
          setSourceLabel(single.name)
          return
        }
      }

      // Multiple files or .in/.out/.txt pair mode
      const fileEntries = await Promise.all(
        files.map(async (f) => ({ name: f.name, content: await f.text() })),
      )
      const result = parsePairedTestCaseFiles(fileEntries, defaultIsSample)
      setParsedCases(result.testCases)
      setWarnings(result.warnings)
      setSourceLabel(`${files.length} files paired`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse selected file(s).')
    }
  }

  const handleParsePasted = () => {
    setError('')
    setWarnings([])
    setParsedCases([])

    if (!pasteText.trim()) {
      setError(`Please paste ${pasteFormat.toUpperCase()} test case data first.`)
      return
    }

    try {
      const result =
        pasteFormat === 'json'
          ? parseJsonTestCases(pasteText, defaultIsSample)
          : parseCsvTestCases(pasteText, defaultIsSample)
      setParsedCases(result.testCases)
      setWarnings(result.warnings)
      setSourceLabel(`Pasted ${pasteFormat.toUpperCase()}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse pasted content.')
    }
  }

  const handleApply = async () => {
    if (parsedCases.length === 0) return
    await onApply(parsedCases, mode)
    setParsedCases([])
    setWarnings([])
    setSourceLabel('')
    setPasteText('')
  }

  return (
    <div className="rounded-ctl border border-cyan/30 bg-surface/90 p-4 space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
        <div>
          <h4 className="font-display text-sm font-semibold text-ink flex items-center gap-2">
            <Upload className="size-4 text-cyan" />
            Bulk Upload Test Cases
          </h4>
          <p className="font-sans text-[11px] text-muted mt-0.5">
            Import via JSON, CSV, or paired <code className="text-cyan">.in</code> /{' '}
            <code className="text-cyan">.out</code> files (e.g. <code>1.in</code> +{' '}
            <code>1.out</code>).
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => downloadTemplate('testcases-template.json', SAMPLE_JSON, 'application/json')}
            className="inline-flex items-center gap-1 rounded-full border border-line bg-surface-soft px-2.5 py-1 text-[11px] text-muted hover:text-ink transition-colors"
          >
            <Download className="size-3" /> JSON Template
          </button>
          <button
            type="button"
            onClick={() => downloadTemplate('testcases-template.csv', SAMPLE_CSV, 'text/csv')}
            className="inline-flex items-center gap-1 rounded-full border border-line bg-surface-soft px-2.5 py-1 text-[11px] text-muted hover:text-ink transition-colors"
          >
            <Download className="size-3" /> CSV Template
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="p-1 text-muted hover:text-ink transition-colors"
              aria-label="Close bulk uploader"
            >
              <X className="size-4" />
            </button>
          )}
        </div>
      </div>

      {/* Mode & Default Visibility Options */}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setActiveTab('files')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-medium border transition-colors ${
              activeTab === 'files'
                ? 'border-cyan/40 bg-cyan/15 text-cyan'
                : 'border-line bg-surface-soft text-muted hover:text-ink'
            }`}
          >
            <Files className="size-3.5" />
            Upload Files
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('paste')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-medium border transition-colors ${
              activeTab === 'paste'
                ? 'border-cyan/40 bg-cyan/15 text-cyan'
                : 'border-line bg-surface-soft text-muted hover:text-ink'
            }`}
          >
            <FileJson className="size-3.5" />
            Paste JSON / CSV
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex items-center gap-1.5 text-muted cursor-pointer">
            <input
              type="checkbox"
              checked={defaultIsSample}
              onChange={(e) => setDefaultIsSample(e.target.checked)}
              className="size-3.5 rounded border-line bg-surface text-cyan"
            />
            <span>Mark imported as Sample by default</span>
          </label>

          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as 'append' | 'replace')}
            aria-label="Import mode"
            className="rounded-lg border border-line bg-surface-soft px-2.5 py-1 text-xs text-ink focus:border-cyan focus:outline-none"
          >
            <option value="append">Append to existing ({existingCount})</option>
            <option value="replace">Replace existing test cases</option>
          </select>
        </div>
      </div>

      {/* Upload Files Tab */}
      {activeTab === 'files' && (
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault()
            void handleFilesSelected(e.dataTransfer.files)
          }}
          onClick={() => fileInputRef.current?.click()}
          className="cursor-pointer rounded-ctl border border-dashed border-cyan/40 bg-surface-soft/60 p-6 text-center hover:bg-cyan/5 transition-colors"
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".json,.csv,.in,.out,.ans,.txt"
            onChange={(e) => {
              void handleFilesSelected(e.target.files)
              e.target.value = ''
            }}
            className="hidden"
          />
          <Upload className="size-6 text-cyan mx-auto mb-2" />
          <p className="text-xs font-medium text-ink">
            Drop or click to select <span className="text-cyan">.json</span>,{' '}
            <span className="text-cyan">.csv</span>, or multiple{' '}
            <span className="text-cyan">.in / .out</span> files
          </p>
          <p className="text-[11px] text-muted mt-1">
            Supports multi-file competitive programming test suites (e.g. 1.in + 1.out, input01.txt + output01.txt)
          </p>
        </div>
      )}

      {/* Paste Tab */}
      {activeTab === 'paste' && (
        <div className="space-y-2.5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPasteFormat('json')}
              className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-mono ${
                pasteFormat === 'json'
                  ? 'bg-cyan/20 text-cyan border border-cyan/40'
                  : 'bg-surface-soft text-muted border border-line'
              }`}
            >
              <FileJson className="size-3" /> JSON
            </button>
            <button
              type="button"
              onClick={() => setPasteFormat('csv')}
              className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-mono ${
                pasteFormat === 'csv'
                  ? 'bg-cyan/20 text-cyan border border-cyan/40'
                  : 'bg-surface-soft text-muted border border-line'
              }`}
            >
              <FileSpreadsheet className="size-3" /> CSV
            </button>
          </div>

          <textarea
            rows={5}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={pasteFormat === 'json' ? SAMPLE_JSON : SAMPLE_CSV}
            className="w-full rounded-ctl border border-line bg-surface p-3 font-mono text-xs text-ink placeholder:text-muted/40 focus:border-cyan focus:outline-none"
          />

          <div className="flex justify-end">
            <Button type="button" variant="secondary" size="sm" onClick={handleParsePasted}>
              Parse & Preview
            </Button>
          </div>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="rounded-ctl border border-bad/30 bg-bad/10 p-3 flex items-start gap-2 text-xs text-bad">
          <AlertCircle className="size-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Warnings */}
      {warnings.length > 0 && (
        <div className="rounded-ctl border border-warn/30 bg-warn/10 p-3 space-y-1 text-xs text-warn">
          <div className="flex items-center gap-1.5 font-semibold">
            <AlertTriangle className="size-3.5" />
            <span>Warnings ({warnings.length})</span>
          </div>
          <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
            {warnings.slice(0, 5).map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
            {warnings.length > 5 && <li>...and {warnings.length - 5} more</li>}
          </ul>
        </div>
      )}

      {/* Parsed Preview */}
      {parsedCases.length > 0 && (
        <div className="space-y-3 rounded-ctl border border-ok/30 bg-ok/5 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-ok">
              Ready to import {parsedCases.length} test case{parsedCases.length === 1 ? '' : 's'}
              {sourceLabel ? ` (${sourceLabel})` : ''}
            </div>
            <Badge tone={mode === 'replace' ? 'warn' : 'ok'}>
              {mode === 'replace' ? 'Replace Mode' : 'Append Mode'}
            </Badge>
          </div>

          <div className="max-h-40 overflow-y-auto rounded border border-line bg-surface">
            <table className="w-full text-left text-[11px] font-mono">
              <thead className="border-b border-line bg-surface-soft text-muted">
                <tr>
                  <th className="px-2.5 py-1.5">#</th>
                  <th className="px-2.5 py-1.5">Type</th>
                  <th className="px-2.5 py-1.5">Input</th>
                  <th className="px-2.5 py-1.5">Expected Output</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {parsedCases.slice(0, 20).map((tc, i) => (
                  <tr key={i}>
                    <td className="px-2.5 py-1.5 text-muted">{i + 1}</td>
                    <td className="px-2.5 py-1.5">
                      <Badge tone={tc.isSample ? 'ok' : 'neutral'}>
                        {tc.isSample ? 'Sample' : 'Hidden'}
                      </Badge>
                    </td>
                    <td className="px-2.5 py-1.5 max-w-[180px] truncate text-ink">
                      {tc.input === '' ? '(empty)' : tc.input}
                    </td>
                    <td className="px-2.5 py-1.5 max-w-[180px] truncate text-ink">
                      {tc.expectedOutput === '' ? '(empty)' : tc.expectedOutput}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {parsedCases.length > 20 && (
              <div className="px-2.5 py-1.5 text-[11px] text-muted border-t border-line">
                Showing first 20 of {parsedCases.length} parsed cases...
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setParsedCases([])
                setWarnings([])
                setSourceLabel('')
              }}
            >
              Clear
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={isSaving}
              leftIcon={<Check className="size-3.5" />}
              onClick={() => void handleApply()}
            >
              {allowDirectSave
                ? `Upload & Save ${parsedCases.length} Cases`
                : `Import ${parsedCases.length} Cases into Editor`}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
