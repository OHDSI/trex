import { useEffect, useMemo, useRef, useState } from 'react'

const MIN_HEIGHT = 40
const MAX_HEIGHT = 2000

const PREAMBLE =
  '<!doctype html><meta charset="utf-8"><base target="_blank">' +
  '<style>body{margin:0;font:14px system-ui,sans-serif}</style>' +
  '<script>addEventListener("load",function(){' +
  'var send=function(){parent.postMessage({notebookOutputHeight:document.documentElement.offsetHeight},"*")};' +
  'new ResizeObserver(send).observe(document.documentElement);send()})</script>'

/**
 * Shows interactive HTML output in a frame with its own opaque origin: its
 * scripts run, but have no access to the page, its storage or its session.
 */
export function HtmlFrame({ html }: { html: string }) {
  const ref = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(150)
  const srcDoc = useMemo(() => PREAMBLE + html, [html])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!ref.current || event.source !== ref.current.contentWindow) return
      const next = Number(event.data?.notebookOutputHeight)
      if (Number.isFinite(next)) {
        setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(next))))
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  return (
    <iframe
      ref={ref}
      title="Cell output"
      // Never add allow-same-origin: it would undo the isolation.
      sandbox="allow-scripts allow-popups"
      srcDoc={srcDoc}
      className="w-full border-0 bg-white"
      style={{ height }}
    />
  )
}
