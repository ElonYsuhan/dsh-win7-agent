'use strict'

window.addEventListener('DOMContentLoaded', () => {
  const panel = document.getElementById('filePanel')
  const preview = document.getElementById('panelPreview')
  const actions = panel?.querySelector('.panel-tab-actions')
  if (!preview || !actions || !window.filePanel) return

  const button = document.createElement('button')
  button.id = 'documentPreviewTrialToggle'
  button.type = 'button'
  button.className = 'terminal-new'
  button.textContent = '文档预览试用'
  button.title = '只打开合成样本，不读取工作区文件'
  button.setAttribute('aria-pressed', 'false')
  actions.prepend(button)

  let frame, previousDisplay
  const close = () => {
    if (!frame) return
    frame.remove()
    frame = null
    preview.style.display = previousDisplay
    button.textContent = '文档预览试用'
    button.setAttribute('aria-pressed', 'false')
  }
  const open = () => {
    if (frame) return
    frame = document.createElement('iframe')
    frame.id = 'documentPreviewTrial'
    frame.title = 'Word、PPT、Excel、PDF 原件预览试用'
    frame.src = '/__document-preview-trial/frame'
    frame.referrerPolicy = 'no-referrer'
    frame.style.cssText = 'flex:1;min-height:0;width:100%;border:0;display:block'
    previousDisplay = preview.style.display
    preview.style.display = 'none'
    preview.after(frame)
    button.textContent = '关闭预览试用'
    button.setAttribute('aria-pressed', 'true')
  }
  button.addEventListener('click', () => frame ? close() : open())
  panel.addEventListener('click', event => {
    if (event.target instanceof Element && event.target.closest('#panelTabs, #panelTree')) close()
  }, true)
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape' && frame) {
      close()
      button.focus()
    }
  })
  const observer = new MutationObserver(changes => {
    if (!window.filePanel.isOpen() || changes.some(change => change.target === preview && window.filePanel.menuState().file)) close()
  })
  observer.observe(panel, { attributes: true, attributeFilter: ['aria-hidden'] })
  observer.observe(preview, { childList: true })
  window.addEventListener('pagehide', close)
}, { once: true })
