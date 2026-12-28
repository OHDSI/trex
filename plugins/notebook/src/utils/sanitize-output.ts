import DOMPurify from 'dompurify'

// Own instance, so these hooks do not apply to Markdown cells.
const purifier = DOMPurify(window)

purifier.addHook('afterSanitizeAttributes', (node) => {
  // Matplotlib and svglite draw glyphs and markers with <use>; only references
  // within the same drawing are kept.
  if (node.nodeName.toLowerCase() === 'use') {
    for (const name of ['href', 'xlink:href']) {
      if (node.hasAttribute(name) && !node.getAttribute(name)!.trim().startsWith('#')) {
        node.removeAttribute(name)
      }
    }
  }
  if (node.hasAttribute('target')) {
    node.setAttribute('rel', 'noopener noreferrer')
  }
})

/** Sanitizes HTML or SVG cell output for inline display. */
export function sanitizeOutput(markup: string): string {
  return purifier.sanitize(markup, {
    ADD_TAGS: ['use'],
    ADD_ATTR: ['target'],
    // Keeps a leading <style>, which styled pandas tables start with.
    FORCE_BODY: true,
  })
}

/** True for output that needs its own document: scripts (plotly) or frames (folium). */
export function isInteractiveHtml(html: string): boolean {
  return /<(script|iframe)\b/i.test(html)
}
