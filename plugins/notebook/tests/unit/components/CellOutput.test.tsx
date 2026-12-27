/**
 * Unit tests for CellOutput component
 */

import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { CellOutput } from '@/components/notebook/CellOutput'
import type { CellOutput as CellOutputType } from '@/types/notebook'

describe('CellOutput', () => {
  it('renders nothing when outputs is empty', () => {
    const { container } = render(<CellOutput outputs={[]} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders stream output', () => {
    const outputs: CellOutputType[] = [
      { type: 'stream', name: 'stdout', text: 'Hello World' },
    ]
    render(<CellOutput outputs={outputs} />)
    expect(screen.getByText('Hello World')).toBeInTheDocument()
  })

  it('renders stderr with destructive styling', () => {
    const outputs: CellOutputType[] = [
      { type: 'stream', name: 'stderr', text: 'Error message' },
    ]
    render(<CellOutput outputs={outputs} />)
    const element = screen.getByText('Error message')
    expect(element).toHaveClass('text-destructive')
  })

  it('renders error output with traceback', () => {
    const outputs: CellOutputType[] = [
      {
        type: 'error',
        ename: 'ValueError',
        evalue: 'Invalid value',
        traceback: ['Line 1', 'Line 2'],
      },
    ]
    render(<CellOutput outputs={outputs} />)
    expect(screen.getByText(/ValueError/)).toBeInTheDocument()
    expect(screen.getByText(/Invalid value/)).toBeInTheDocument()
  })

  it('renders execute result with text/plain', () => {
    const outputs: CellOutputType[] = [
      {
        type: 'execute_result',
        executionCount: 1,
        data: { 'text/plain': '42' },
      },
    ]
    render(<CellOutput outputs={outputs} />)
    expect(screen.getByText('42')).toBeInTheDocument()
  })

  it('renders display_data with image', () => {
    const outputs: CellOutputType[] = [
      {
        type: 'display_data',
        data: { 'image/png': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' },
      },
    ]
    render(<CellOutput outputs={outputs} />)
    const img = document.querySelector('img')
    expect(img).toBeInTheDocument()
    expect(img?.src).toContain('data:image/png')
  })

  it('renders multiple outputs', () => {
    const outputs: CellOutputType[] = [
      { type: 'stream', name: 'stdout', text: 'First' },
      { type: 'stream', name: 'stdout', text: 'Second' },
    ]
    render(<CellOutput outputs={outputs} />)
    expect(screen.getByText('First')).toBeInTheDocument()
    expect(screen.getByText('Second')).toBeInTheDocument()
  })

  function renderData(data: Record<string, string>) {
    return render(<CellOutput outputs={[{ type: 'display_data', data }]} />).container
  }

  it('renders HTML output without inline handlers or javascript links', () => {
    const container = renderData({
      'text/html': '<b>ok</b><img src="x" onerror="void 0"><a href="javascript:void 0">a</a>',
    })
    expect(container.querySelector('b')).toHaveTextContent('ok')
    expect(container.querySelector('img')).not.toHaveAttribute('onerror')
    expect(container.querySelector('a')).not.toHaveAttribute('href')
  })

  it('keeps styled pandas tables intact', () => {
    const container = renderData({
      'text/html':
        '<style type="text/css">#T_a_row0_col0 { color: red; }</style>' +
        '<table id="T_a" class="dataframe" border="1"><thead><tr><th colspan="2">x</th></tr></thead>' +
        '<tbody><tr><td id="T_a_row0_col0" class="data" style="width: 10px">1</td>' +
        '<td><a href="https://example.org" target="_blank">l</a></td></tr></tbody></table>',
    })
    expect(container.querySelector('style')?.textContent).toContain('#T_a_row0_col0')
    expect(container.querySelector('th')).toHaveAttribute('colspan', '2')
    expect(container.querySelector('#T_a_row0_col0')).toHaveStyle({ width: '10px' })
    expect(container.querySelector('a')).toHaveAttribute('target', '_blank')
    expect(container.querySelector('a')).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('keeps SVG charts, including glyph and marker references', () => {
    const container = renderData({
      'image/svg+xml':
        '<?xml version="1.0" encoding="utf-8" standalone="no"?>' +
        '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">' +
        '<svg xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg" onload="void 0">' +
        '<defs><style type="text/css">*{stroke-linejoin: round}</style><path id="g1" d="M 0 0 L 1 1"/>' +
        '<clipPath id="c1"><rect width="5" height="5"/></clipPath></defs>' +
        '<g clip-path="url(#c1)"><use xlink:href="#g1" x="1" y="2" style="stroke: #000"/>' +
        '<use id="ext" href="/other.svg#a"/></g><text x="1">label</text></svg>',
    })
    const svg = container.querySelector('svg')
    expect(svg).toHaveAttribute('viewBox', '0 0 10 10')
    expect(svg).not.toHaveAttribute('onload')
    expect(container.querySelector('style')).toBeInTheDocument()
    expect(container.querySelector('clipPath')).toHaveAttribute('id', 'c1')
    expect(container.querySelector('use')).toHaveAttribute('xlink:href', '#g1')
    expect(container.querySelector('#ext')).not.toHaveAttribute('href')
    expect(container.querySelector('text')).toHaveTextContent('label')
  })

  it.each([
    ['a script', '<div id="p"></div><script>Plotly.newPlot("p", [])</script>'],
    ['a frame', '<iframe srcdoc="&lt;p&gt;map&lt;/p&gt;"></iframe>'],
  ])('shows HTML output with %s in an isolated frame', (_, html) => {
    const container = renderData({ 'text/html': html })
    const frame = container.querySelector('iframe')
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-popups')
    expect(frame?.getAttribute('srcdoc')).toContain(html)
    expect(container.querySelector('script')).toBeNull()
  })
})
