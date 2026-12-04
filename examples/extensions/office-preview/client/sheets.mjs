import { XlsxWorkbook, XlsxSheetViewer } from '@silurus/ooxml/xlsx'
import { mountDirectory } from './directory.mjs'

export async function mount(root, { bytes, outline, worker, wasm }, { resource, signal, report, registerDirectory }) {
  return mountDirectory(root, { worker, wasm }, { resource, signal, report }, {
    kind: 'xlsx', title: '工作表', contentLabel: '工作表原件内容', workerGlobal: 'officeXlsxWorkerUrl', registerDirectory,
  }, async (frame, wasmUrl, scope, own, onError) => {
    const book = await XlsxWorkbook.load(bytes, { mode: 'worker', wasmUrl, maxZipEntryBytes: 32 * 1024 * 1024 })
    own(() => book.destroy())
    if (scope.aborted) return
    if (book.mode !== 'worker') throw Error('XLSX_WORKER_REQUIRED')
    const entries = book.sheetNames.flatMap((label, index) =>
      book.sheetVisibility(index) === 'visible' ? [{ label, index }] : [])
    if (!entries.length) throw Error('没有可预览的工作表')

    const canvas = root.ownerDocument.createElement('canvas')
    // The pinned viewer copies inline dimensions to its wrapper when mounting.
    canvas.style.width = canvas.style.height = '100%'
    canvas.setAttribute('data-preview-sheet-canvas', '')
    canvas.setAttribute('aria-label', '工作表单元格')
    frame.content.append(canvas)
    // This viewer has no cell editing or formula recalculation API. Render from the
    // original workbook model (including cached formula results and sheet layout).
    const viewer = XlsxSheetViewer.fromWorkbook(canvas, book, {
      enableHyperlinks: false,
      enableElementSelection: false,
      comments: false,
      resizable: false,
      showScrollbars: true,
      hiddenSheetMode: 'skip',
      onError,
      onSheetChange: index => { if (!scope.aborted) frame.setCurrent(index) },
    })
    own(() => viewer.destroy())

    let wanted, switching = false
    async function navigate(index) {
      wanted = index
      if (switching) return
      switching = true
      try {
        while (!scope.aborted && wanted !== undefined) {
          const next = wanted
          wanted = undefined
          await viewer.goToSheet(next)
          if (!scope.aborted) frame.setCurrent(viewer.sheetIndex)
        }
      } finally { switching = false }
    }
    frame.setEntries(entries, navigate)
    await navigate(entries[0].index)
  })
}
