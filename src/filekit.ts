/**
 * filekit: a Python module, built into the code sandbox, with one call for each kind of output people ask for:
 * documents (PDF, Word, a web page), spreadsheets (Excel, with formulas), slides (PowerPoint, with native charts),
 * data (charts and dashboards), designed pages, and whiteboards (flowcharts and sticky-note boards). A weak model
 * gets a good file by filling in a few arguments, instead of writing a file format by hand.
 *
 *   import filekit
 *   filekit.save_pdf('report.pdf', markdown_text, title='Housing prices')
 *   filekit.save_xlsx('data.xlsx', {'Prices': [['Year', 'Median'], [2024, 412300]]})
 *   filekit.save_pptx('deck.pptx', [{'title': 'Why now', 'bullets': [...]}, ...], title='Board update')
 *
 * Everything is standard library except Word and PowerPoint, which use python-docx and python-pptx (fetched the
 * first time they're needed; see pypackages.ts).
 *
 * Kept as a TypeScript string so it travels inside the sandbox's runner script (that process can read only
 * Pyodide's own files). No backticks or template placeholders in it.
 */
export const FILEKIT_PY = String.raw`
"""Write PDF and Excel files with the standard library.

save_pdf(path, content, title=None)
    content is Markdown-like text:
      # Heading / ## Heading / ### Heading
      paragraphs (blank line between), **bold** text,
      - bullet / * bullet / 1. numbered item,
      | a | b |  table rows (a |---| line after the header is skipped),
      ![caption](chart.png)  a PNG or JPEG file from the workspace,
      ---  a page break.
save_xlsx(path, sheets)
    sheets: {'Sheet name': rows} where rows is a list of lists (first row = header), or a pandas
    DataFrame; or just rows / a DataFrame for one sheet. Numbers stay numbers.
read_table(path, sheet=None)
    A CSV, TSV or Excel (.xlsx) file as a list of dicts keyed by its header row (Excel: the first sheet,
    or the one named). CSV values are text; Excel numbers come back as numbers.

One call for each kind of output:
  Docs        save_docx(path, markdown, title=None)        Word, from the same Markdown as save_pdf
              save_html(path, markdown, title=None)         a web page to read
  Sheets      save_xlsx(path, sheets)                       cells starting with = are formulas ('=SUM(B2:B9)')
  Slides      save_pptx(path, slides, title=None, subtitle=None)
              slides: a list of dicts {title, bullets: [...], text, image: 'chart.png', table: rows,
              chart: {type: 'bar'|'line'|'pie', labels: [...], series: {'name': [numbers]}}, notes},
              or Markdown with one '# Title' per slide (and '---' between slides) and '- bullets'.
  Data        save_dashboard(path, title, cards=None, charts=None, tables=None, text=None)
              cards: [{label, value, note}]; charts: [{type, title, labels, series}]; tables: [{title, rows}]
              save_chart(path, type, labels, series, title=None)   an SVG chart (.svg, or .html)
              a path ending in .json saves the spec instead, for a chart or dashboard drawn in the chat
  Design      save_html(path, markdown, title=None, subtitle=None, style='page')   a designed page:
              a hero header and each ## section as a card (style='document' for plain reading)
  Whiteboard  save_diagram(path, edges, title=None, direction='LR', nodes=None)
              edges: ['Order placed -> Paid', 'Paid -> Shipped: courier', ...] or (a, b[, label]) tuples;
              nodes: optional {id: label}. An SVG flowchart, laid out for you.
              save_board(path, columns, title=None)   sticky notes in columns: {'Went well': [...], ...}
"""
import re, io, csv, zlib, struct, zipfile, datetime
from xml.sax.saxutils import escape as _xml_escape

__all__ = ['save_pdf', 'save_xlsx', 'read_table', 'save_docx', 'save_pptx', 'save_html', 'save_chart', 'save_dashboard', 'save_diagram', 'save_board']

# ---------------------------------------------------------------- PDF
_W, _H, _M = 612.0, 792.0, 56.0          # US Letter, margins
_CW = _W - 2 * _M

# approximate Helvetica advance widths (1/1000 em), enough to wrap lines well
_NARROW = set("iIjl.,:;!|'")
_SEMI = set("frt()[]{}-/\\\" ")
_WIDE = set("mwMW@%")
_UPPER = set('ABCDEFGHKNOPQRUVXYZ&#')
def _cw(ch, bold):
    if ch in _NARROW: w = 250
    elif ch in _SEMI: w = 330
    elif ch in _WIDE: w = 860
    elif ch in _UPPER or ch.isupper(): w = 690
    elif ch.isdigit(): w = 556
    else: w = 540
    return w * (1.05 if bold else 1.0)
def _tw(text, size, bold=False):
    return sum(_cw(c, bold) for c in text) * size / 1000.0

def _enc(s):
    return s.encode('cp1252', errors='replace')
def _pdfstr(s):
    b = _enc(s)
    return b'(' + b.replace(b'\\', b'\\\\').replace(b'(', b'\\(').replace(b')', b'\\)') + b')'

def _wrap(text, size, width, bold=False):
    words = text.split(' ')
    lines, cur = [], ''
    for w in words:
        t = (cur + ' ' + w) if cur else w
        if _tw(t, size, bold) <= width or not cur:
            cur = t
            while _tw(cur, size, bold) > width and len(cur) > 1:   # one word longer than the line
                cut = len(cur)
                while cut > 1 and _tw(cur[:cut], size, bold) > width: cut -= 1
                lines.append(cur[:cut]); cur = cur[cut:]
        else:
            lines.append(cur); cur = w
    if cur or not lines: lines.append(cur)
    return lines

def _png(data):
    if data[:8] != b'\x89PNG\r\n\x1a\n': raise ValueError('not a PNG')
    pos, idat, ihdr = 8, b'', None
    while pos < len(data):
        n, typ = struct.unpack('>I4s', data[pos:pos + 8]); body = data[pos + 8:pos + 8 + n]; pos += 12 + n
        if typ == b'IHDR': ihdr = struct.unpack('>IIBBBBB', body)
        elif typ == b'IDAT': idat += body
        elif typ == b'IEND': break
    w, h, depth, ctype, _, _, interlace = ihdr
    if depth != 8 or interlace or ctype not in (0, 2, 4, 6):
        raise ValueError('only 8-bit, non-interlaced grey/RGB(A) PNGs can be placed')
    ch = {0: 1, 2: 3, 4: 2, 6: 4}[ctype]
    if ctype in (0, 2):   # no alpha: the compressed data goes in as it is, with PNG's predictors
        return dict(w=w, h=h, cs='/DeviceGray' if ch == 1 else '/DeviceRGB', data=idat,
                    parms=b'/DecodeParms << /Predictor 15 /Colors %d /BitsPerComponent 8 /Columns %d >>' % (ch, w))
    raw = zlib.decompress(idat); stride = w * ch; out = bytearray(); prev = bytearray(stride); i = 0
    for _ in range(h):
        f = raw[i]; line = bytearray(raw[i + 1:i + 1 + stride]); i += 1 + stride
        for x in range(stride):
            a = line[x - ch] if x >= ch else 0; b = prev[x]; c = prev[x - ch] if x >= ch else 0
            if f == 1: line[x] = (line[x] + a) & 255
            elif f == 2: line[x] = (line[x] + b) & 255
            elif f == 3: line[x] = (line[x] + ((a + b) >> 1)) & 255
            elif f == 4:
                p = a + b - c; pa = abs(p - a); pb = abs(p - b); pc = abs(p - c)
                line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        prev = line
        for x in range(0, stride, ch):   # over white
            al = line[x + ch - 1]
            for k in range(ch - 1):
                out.append((line[x + k] * al + 255 * (255 - al)) // 255)
    cs = '/DeviceGray' if ch == 2 else '/DeviceRGB'
    return dict(w=w, h=h, cs=cs, data=zlib.compress(bytes(out)), parms=b'')

def _jpeg(data):
    i = 2
    while i < len(data):
        if data[i] != 0xFF: i += 1; continue
        m = data[i + 1]
        if m in (0xC0, 0xC1, 0xC2):
            h, w = struct.unpack('>HH', data[i + 5:i + 9]); comps = data[i + 9]
            return dict(w=w, h=h, cs='/DeviceGray' if comps == 1 else '/DeviceCMYK' if comps == 4 else '/DeviceRGB',
                        data=data, parms=b'', filt=b'/DCTDecode')
        i += 2 + struct.unpack('>H', data[i + 2:i + 4])[0]
    raise ValueError('not a JPEG')

class _Doc:
    def __init__(self):
        self.pages, self.images, self.ops, self.y = [], [], [], _H - _M
        self._page()
    def _page(self):
        self.ops = []; self.pages.append(self.ops); self.y = _H - _M
    def need(self, h):
        if self.y - h < _M + 14: self._page()
    def text(self, x, y, s, size, bold=False, gray=0.0):
        self.ops.append(b'BT /%s %.2f Tf %.3f g %.2f %.2f Td %s Tj ET' % (b'F2' if bold else b'F1', size, gray, x, y, _pdfstr(s)))
    def runs(self, x, y, parts, size):
        # one text object: the reader advances by the font's real widths, so spacing stays even
        body = b' '.join(b'/%s %.2f Tf %s Tj' % (b'F2' if bold else b'F1', size, _pdfstr(t)) for t, bold in parts)
        self.ops.append(b'BT 0 g %.2f %.2f Td %s ET' % (x, y, body))
    def rect(self, x, y, w, h, fill=None, stroke=0.8):
        if fill is not None: self.ops.append(b'%.3f g %.2f %.2f %.2f %.2f re f' % (fill, x, y, w, h))
        if stroke is not None: self.ops.append(b'%.3f G 0.5 w %.2f %.2f %.2f %.2f re S' % (stroke, x, y, w, h))
    def line(self, x1, y1, x2, y2, gray=0.8):
        self.ops.append(b'%.3f G 0.6 w %.2f %.2f m %.2f %.2f l S' % (gray, x1, y1, x2, y2))

def _inline(text):
    parts = []
    for i, seg in enumerate(re.split(r'\*\*', text)):
        if seg: parts.append((seg, i % 2 == 1))
    return parts or [('', False)]

def _para(doc, text, size=10.5, indent=0.0, bullet=None):
    lead = size * 1.4
    words = []   # (word, bold, space before it)
    gap = False
    for seg, bold in _inline(text):
        for k, w in enumerate(seg.split(' ')):
            if w: words.append((w, bold, gap or k > 0)); gap = False
            elif k > 0 or seg.startswith(' '): gap = True
        gap = gap or seg.endswith(' ')
    width = _CW - indent; lines, cur, curw = [], [], 0.0
    for w, bold, spaced in words:
        ww = _tw(w, size, bold); sp = _tw(' ', size) if spaced else 0.0
        if cur and curw + sp + ww > width:
            lines.append(cur); cur, curw = [], 0.0
        if ww > width:   # a very long word: hard-wrap it
            for piece in _wrap(w, size, width, bold):
                if cur: lines.append(cur); cur, curw = [], 0.0
                cur, curw = [(piece, bold, False)], _tw(piece, size, bold)
            continue
        cur.append((w, bold, spaced and bool(cur))); curw += (sp if len(cur) > 1 else 0) + ww
    if cur or not lines: lines.append(cur)
    for n, ln in enumerate(lines):
        doc.need(lead)
        doc.y -= lead
        if bullet and n == 0: doc.text(_M + indent - 12, doc.y, bullet, size)
        parts = []
        for w, bold, spaced in ln:
            parts.append(((' ' if spaced else '') + w, bold))
        doc.runs(_M + indent, doc.y, parts, size)

def _table(doc, rows):
    if not rows: return
    doc.y -= 6
    n = max(len(r) for r in rows); rows = [r + [''] * (n - len(r)) for r in rows]
    size, pad = 9.0, 4.0
    want = [max(_tw(str(r[i]), size, j == 0) for j, r in enumerate(rows)) + 2 * pad for i in range(n)]
    total = sum(want)
    widths = want if total <= _CW else [max(36.0, _CW * w / total) for w in want]
    if sum(widths) > _CW: widths = [w * _CW / sum(widths) for w in widths]
    for j, r in enumerate(rows):
        cells = [_wrap(str(r[i]), size, widths[i] - 2 * pad, j == 0) for i in range(n)]
        h = max(len(c) for c in cells) * size * 1.3 + 2 * pad
        doc.need(h)
        x = _M; top = doc.y
        for i in range(n):
            doc.rect(x, top - h, widths[i], h, fill=0.93 if j == 0 else None)
            yy = top - pad - size
            for ln in cells[i]:
                num = j > 0 and re.fullmatch(r'[-+$]?[\d,]+(\.\d+)?%?', ln.strip() or 'x')
                tx = x + widths[i] - pad - _tw(ln, size) if num else x + pad
                doc.text(tx, yy, ln, size, j == 0); yy -= size * 1.3
            x += widths[i]
        doc.y = top - h
    doc.y -= 8

def _image(doc, path, caption):
    data = open(path, 'rb').read()
    im = _jpeg(data) if data[:2] == b'\xff\xd8' else _png(data)
    scale = min(_CW / im['w'], (_H - 2 * _M) * 0.6 / im['h'], 1.0 if im['w'] > 400 else 2.0)
    w, h = im['w'] * scale, im['h'] * scale
    doc.need(h + (16 if caption else 6))
    doc.y -= h + 4
    doc.images.append(im); name = b'Im%d' % len(doc.images)
    doc.ops.append(b'q %.2f 0 0 %.2f %.2f %.2f cm /%s Do Q' % (w, h, _M + (_CW - w) / 2, doc.y, name))
    if caption:
        doc.y -= 13; doc.text(_M + (_CW - _tw(caption, 9)) / 2, doc.y, caption, 9, gray=0.35)
    doc.y -= 8

def save_pdf(path, content, title=None):
    """Write a PDF from Markdown-like text (see the module's help). Returns the path."""
    doc = _Doc()
    if title:
        for ln in _wrap(title, 22, _CW, True):
            doc.y -= 28; doc.text(_M, doc.y, ln, 22, True)
        doc.y -= 6; doc.line(_M, doc.y, _W - _M, doc.y); doc.y -= 6
    lines = str(content).replace('\r\n', '\n').split('\n'); i = 0; para = []
    def flush():
        if para: _para(doc, ' '.join(s.strip() for s in para)); para.clear(); doc.y -= 4
    while i < len(lines):
        s = lines[i].rstrip(); t = s.strip()
        m_h = re.match(r'^(#{1,3})\s+(.*)', t)
        m_img = re.match(r'^!\[([^\]]*)\]\(([^)]+)\)$', t)
        if not t: flush()
        elif t in ('---', '***', '___'): flush(); doc._page()
        elif m_h:
            flush(); lvl = len(m_h.group(1)); size = {1: 17, 2: 13.5, 3: 11.5}[lvl]
            doc.need(size * 3); doc.y -= size * 0.9
            for ln in _wrap(m_h.group(2).replace('**', ''), size, _CW, True):
                doc.y -= size * 1.25; doc.text(_M, doc.y, ln, size, True)
            if lvl == 1: doc.y -= 4; doc.line(_M, doc.y, _W - _M, doc.y, 0.85)
            doc.y -= 4
        elif m_img:
            flush()
            try: _image(doc, m_img.group(2), m_img.group(1))
            except Exception as e: _para(doc, '[image %s could not be placed: %s]' % (m_img.group(2), e), 9)
        elif t.startswith('|'):
            flush(); rows = []
            while i < len(lines) and lines[i].strip().startswith('|'):
                cells = [c.strip().replace('**', '') for c in lines[i].strip().strip('|').split('|')]
                if not all(re.fullmatch(r':?-{2,}:?', c) for c in cells if c): rows.append(cells)
                i += 1
            _table(doc, rows); continue
        elif re.match(r'^([-*+])\s+', t):
            flush(); _para(doc, re.sub(r'^[-*+]\s+', '', t), indent=16, bullet='\u2022')
        elif re.match(r'^\d+[.)]\s+', t):
            flush(); num = re.match(r'^(\d+)', t).group(1)
            _para(doc, re.sub(r'^\d+[.)]\s+', '', t), indent=18, bullet=num + '.')
        else: para.append(t)
        i += 1
    flush()
    # assemble
    objs = []
    def add(b): objs.append(b); return len(objs)
    f1 = add(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
    f2 = add(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')
    ims = []
    for im in doc.images:
        filt = im.get('filt', b'/FlateDecode')
        ims.append(add(b'<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace %s /BitsPerComponent 8 /Filter %s %s /Length %d >>\nstream\n'
                       % (im['w'], im['h'], im['cs'].encode(), filt, im['parms'], len(im['data'])) + im['data'] + b'\nendstream'))
    xo = b' '.join(b'/Im%d %d 0 R' % (k + 1, n) for k, n in enumerate(ims))
    res = add(b'<< /Font << /F1 %d 0 R /F2 %d 0 R >> /XObject << %s >> >>' % (f1, f2, xo))
    pages_id = len(objs) + 1 + 2 * len(doc.pages)
    kids = []
    for k, ops in enumerate(doc.pages):
        foot = b'BT /F1 8 Tf 0.5 g %.2f %.2f Td %s Tj ET' % (_W - _M - 30, _M - 24, _pdfstr('%d / %d' % (k + 1, len(doc.pages))))
        body = zlib.compress(b'\n'.join(ops + [foot]))
        c = add(b'<< /Length %d /Filter /FlateDecode >>\nstream\n' % len(body) + body + b'\nendstream')
        kids.append(add(b'<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %d %d] /Resources %d 0 R /Contents %d 0 R >>' % (pages_id, _W, _H, res, c)))
    add(b'<< /Type /Pages /Kids [%s] /Count %d >>' % (b' '.join(b'%d 0 R' % k for k in kids), len(kids)))
    info = add(b'<< /Producer (Agentgres filekit) /Title %s >>' % _pdfstr(title or ''))
    cat = add(b'<< /Type /Catalog /Pages %d 0 R >>' % pages_id)
    out = bytearray(b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'); offs = []
    for n, b in enumerate(objs, 1):
        offs.append(len(out)); out += b'%d 0 obj\n' % n + b + b'\nendobj\n'
    x = len(out)
    out += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objs) + 1) + b''.join(b'%010d 00000 n \n' % o for o in offs)
    out += b'trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, cat, info, x)
    with open(path, 'wb') as f: f.write(bytes(out))
    return path

# ---------------------------------------------------------------- reading tables
def _xlsx_rows(path, sheet=None):
    import xml.etree.ElementTree as ET
    ns = {'m': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
          'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'}
    z = zipfile.ZipFile(path)
    names = set(z.namelist())
    shared = []
    if 'xl/sharedStrings.xml' in names:
        for si in ET.fromstring(z.read('xl/sharedStrings.xml')).findall('m:si', ns):
            shared.append(''.join(t.text or '' for t in si.iter('{%s}t' % ns['m'])))
    wb = ET.fromstring(z.read('xl/workbook.xml'))
    rels = {r.get('Id'): r.get('Target') for r in ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))}
    sheets = wb.findall('m:sheets/m:sheet', ns)
    if not sheets: return []
    pick = next((x for x in sheets if sheet is None or x.get('name') == sheet), None)
    if pick is None: raise ValueError('no sheet %r (sheets: %s)' % (sheet, ', '.join(x.get('name') for x in sheets)))
    target = rels[pick.get('{%s}id' % ns['r'])].lstrip('/')
    target = target if target.startswith('xl/') else 'xl/' + target
    out = []
    for row in ET.fromstring(z.read(target)).iter('{%s}row' % ns['m']):
        vals = {}
        for c in row.findall('m:c', ns):
            ref = re.match(r'([A-Z]+)', c.get('r', 'A')).group(1)
            col = 0
            for ch in ref: col = col * 26 + ord(ch) - 64
            t = c.get('t'); v = c.find('m:v', ns)
            if t == 's' and v is not None: val = shared[int(v.text)]
            elif t == 'inlineStr': val = ''.join(x.text or '' for x in c.iter('{%s}t' % ns['m']))
            elif t == 'b' and v is not None: val = v.text == '1'
            elif v is not None and v.text is not None:
                try: f = float(v.text); val = int(f) if f.is_integer() and 'E' not in v.text.upper() else f
                except ValueError: val = v.text
            else: val = None
            vals[col - 1] = val
        if vals: out.append([vals.get(i) for i in range(max(vals) + 1)])
    return out

def read_table(path, sheet=None):
    """A CSV, TSV or .xlsx file as a list of dicts keyed by its header row."""
    if path.lower().endswith(('.xlsx', '.xlsm')):
        rows = _xlsx_rows(path, sheet)
        if not rows: return []
        head = [str(h) if h is not None else 'column_%d' % (i + 1) for i, h in enumerate(rows[0])]
        return [dict(zip(head, r + [None] * (len(head) - len(r)))) for r in rows[1:]]
    with open(path, newline='', encoding='utf-8-sig') as f:
        text = f.read()
    if path.lower().endswith(('.tsv', '.tab')): delim = '\t'
    else:
        try: delim = csv.Sniffer().sniff(text[:5000], delimiters=',;\t|').delimiter
        except csv.Error: delim = ','
    return list(csv.DictReader(io.StringIO(text), delimiter=delim))

# ---------------------------------------------------------------- Excel
def _rows(v):
    if hasattr(v, 'columns') and hasattr(v, 'values'):   # a pandas DataFrame
        return [list(map(str, v.columns))] + [list(r) for r in v.values.tolist()]
    return [list(r) if isinstance(r, (list, tuple)) else [r] for r in v]

def _col(n):
    s = ''
    while n: n, r = divmod(n - 1, 26); s = chr(65 + r) + s
    return s

def save_xlsx(path, sheets):
    """Write an .xlsx workbook: {'Sheet name': rows or DataFrame}, or rows / a DataFrame for one sheet.
    The first row of each sheet is the header (bold, frozen). Returns the path."""
    if not isinstance(sheets, dict): sheets = {'Sheet1': sheets}
    names, xml_sheets = [], []
    for name, data in sheets.items():
        nm = re.sub(r'[\[\]:*?/\\]', ' ', str(name))[:31] or 'Sheet'
        while nm in names: nm = nm[:28] + '_%d' % len(names)
        names.append(nm); rows = _rows(data)
        widths = {}
        out = []
        for r, row in enumerate(rows, 1):
            cells = []
            for c, v in enumerate(row, 1):
                ref = '%s%d' % (_col(c), r); st = ' s="1"' if r == 1 else ''
                if v is None or v == '': continue
                if isinstance(v, str) and v.startswith('=') and len(v) > 1:   # a formula, computed when the file opens
                    cells.append('<c r="%s"%s><f>%s</f></c>' % (ref, st, _xml_escape(v[1:]))); widths[c] = max(widths.get(c, 8), 12); continue
                if isinstance(v, bool):
                    cells.append('<c r="%s" t="b"%s><v>%d</v></c>' % (ref, st, v)); txt = str(v)
                elif isinstance(v, (int, float)) and v == v and abs(v) != float('inf'):
                    cells.append('<c r="%s"%s><v>%s</v></c>' % (ref, st, repr(v))); txt = repr(v)
                elif isinstance(v, (datetime.date, datetime.datetime)):
                    txt = v.isoformat(); cells.append('<c r="%s" t="inlineStr"%s><is><t>%s</t></is></c>' % (ref, st, txt))
                else:
                    txt = str(v); cells.append('<c r="%s" t="inlineStr"%s><is><t xml:space="preserve">%s</t></is></c>' % (ref, st, _xml_escape(txt)))
                widths[c] = max(widths.get(c, 8), min(60, len(txt) + 2))
            out.append('<row r="%d">%s</row>' % (r, ''.join(cells)))
        cols = ''.join('<col min="%d" max="%d" width="%d" customWidth="1"/>' % (c, c, w) for c, w in sorted(widths.items()))
        xml_sheets.append('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
            + ('<cols>%s</cols>' % cols if cols else '') + '<sheetData>%s</sheetData></worksheet>' % ''.join(out))
    ct = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
          '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
          + ''.join('<Override PartName="/xl/worksheets/sheet%d.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' % (k + 1) for k in range(len(names)))
          + '</Types>')
    rels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
    wb = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
          'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
          + ''.join('<sheet name="%s" sheetId="%d" r:id="rId%d"/>' % (_xml_escape(n, {'"': '&quot;'}), k + 1, k + 1) for k, n in enumerate(names))
          + '</sheets></workbook>')
    wbrels = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
              + ''.join('<Relationship Id="rId%d" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet%d.xml"/>' % (k + 1, k + 1) for k in range(len(names)))
              + '<Relationship Id="rId%d" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' % (len(names) + 1))
    styles = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
              '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
              '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
              '<borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs>'
              '<cellXfs count="2"><xf fontId="0"/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>')
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', ct); z.writestr('_rels/.rels', rels); z.writestr('xl/workbook.xml', wb)
        z.writestr('xl/_rels/workbook.xml.rels', wbrels); z.writestr('xl/styles.xml', styles)
        for k, x in enumerate(xml_sheets): z.writestr('xl/worksheets/sheet%d.xml' % (k + 1), x)
    return path


# ---------------------------------------------------------------- shared: Markdown blocks
import os as _os, base64 as _b64, html as _html, math as _math, json as _json

def _jsonable(v):
    # numpy and pandas values, dates: as plain JSON
    if hasattr(v, 'item'):
        try: return v.item()
        except Exception: pass
    if hasattr(v, 'tolist'): return v.tolist()
    if hasattr(v, 'isoformat'): return v.isoformat()
    return str(v)

def _out(path):
    d = _os.path.dirname(str(path))
    if d: _os.makedirs(d, exist_ok=True)
    return path

def _blocks(content):
    """Markdown-like text as blocks: ('h', level, text) ('p', text) ('ul', text) ('ol', n, text) ('table', rows)
    ('img', caption, path) ('break',)."""
    out = []; lines = str(content or '').replace('\r\n', '\n').split('\n'); i = 0; para = []
    def flush():
        if para: out.append(('p', ' '.join(x.strip() for x in para))); para.clear()
    while i < len(lines):
        t = lines[i].strip()
        m_h = re.match(r'^(#{1,4})\s+(.*)', t); m_img = re.match(r'^!\[([^\]]*)\]\(([^)]+)\)$', t)
        if not t: flush()
        elif t in ('---', '***', '___'): flush(); out.append(('break',))
        elif m_h: flush(); out.append(('h', min(len(m_h.group(1)), 3), m_h.group(2).strip()))
        elif m_img: flush(); out.append(('img', m_img.group(1), m_img.group(2)))
        elif t.startswith('|'):
            flush(); rows = []
            while i < len(lines) and lines[i].strip().startswith('|'):
                cells = [c.strip() for c in lines[i].strip().strip('|').split('|')]
                if not all(re.fullmatch(r':?-{2,}:?', c) for c in cells if c): rows.append(cells)
                i += 1
            out.append(('table', rows)); continue
        elif re.match(r'^[-*+]\s+', t): flush(); out.append(('ul', re.sub(r'^[-*+]\s+', '', t)))
        elif re.match(r'^\d+[.)]\s+', t): flush(); out.append(('ol', re.match(r'^(\d+)', t).group(1), re.sub(r'^\d+[.)]\s+', '', t)))
        else: para.append(t)
        i += 1
    flush(); return out

def _bold_parts(text):
    """[(text, bold)] from **bold** markers."""
    parts = str(text).split('**')
    return [(x, k % 2 == 1) for k, x in enumerate(parts) if x]

# ---------------------------------------------------------------- Docs: Word
def save_docx(path, content, title=None):
    """Write a Word document from Markdown-like text (as save_pdf: headings, paragraphs, **bold**, lists,
    | tables |, ![caption](image.png), --- page breaks). Returns the path."""
    import docx
    from docx.shared import Inches
    d = docx.Document()
    if title: d.add_heading(str(title), 0)
    def runs(par, text):
        for t, b in _bold_parts(text): par.add_run(t).bold = b or None
        return par
    for b in _blocks(content):
        k = b[0]
        if k == 'h': d.add_heading(b[2].replace('**', ''), b[1])
        elif k == 'p': runs(d.add_paragraph(), b[1])
        elif k == 'ul': runs(d.add_paragraph(style='List Bullet'), b[1])
        elif k == 'ol': runs(d.add_paragraph(style='List Number'), b[2])
        elif k == 'break': d.add_page_break()
        elif k == 'table' and b[1]:
            rows = b[1]; n = max(len(r) for r in rows)
            t = d.add_table(rows=len(rows), cols=n); t.style = 'Table Grid'
            for r, row in enumerate(rows):
                for c in range(n):
                    cell = t.cell(r, c); cell.text = ''
                    runs(cell.paragraphs[0], (row[c] if c < len(row) else '').replace('**', '') if r == 0 else (row[c] if c < len(row) else ''))
                    if r == 0:
                        for run in cell.paragraphs[0].runs: run.bold = True
            d.add_paragraph()
        elif k == 'img':
            try:
                d.add_picture(b[2], width=Inches(6))
                if b[1]: d.add_paragraph(b[1], style='Caption')
            except Exception as e: d.add_paragraph('[image %s could not be placed: %s]' % (b[2], e))
    d.save(_out(path)); return path

# ---------------------------------------------------------------- Slides: PowerPoint
_PALETTE = ['#2F6FDE', '#E8743B', '#19A979', '#945ECF', '#ED4A7B', '#13A4B4', '#BF399E', '#6C8893']

def _md_slides(text):
    slides = []; cur = None
    for raw in str(text).replace('\r\n', '\n').split('\n'):
        t = raw.strip()
        if t in ('---', '***'): cur = None; continue
        m = re.match(r'^#{1,2}\s+(.*)', t)
        if m: cur = {'title': m.group(1), 'bullets': []}; slides.append(cur); continue
        if not t: continue
        if cur is None: cur = {'title': '', 'bullets': []}; slides.append(cur)
        mi = re.match(r'^!\[([^\]]*)\]\(([^)]+)\)$', t)
        if mi: cur['image'] = mi.group(2); continue
        mb = re.match(r'^(\s*)[-*+]\s+(.*)', raw)
        if mb: cur['bullets'].append((mb.group(2), 1 if len(mb.group(1)) >= 2 else 0))
        else: cur['bullets'].append((t, 0))
    return slides

def save_pptx(path, slides, title=None, subtitle=None):
    """Write a 16:9 PowerPoint deck. slides: a list of dicts {title, bullets, text, image, table, chart, notes}
    (any of them), or Markdown ('# Title' per slide, '- bullet', '  - sub-bullet', ![](image.png)).
    title/subtitle add a title slide first. Charts are native (editable in PowerPoint). Returns the path."""
    import pptx
    from pptx.util import Inches, Pt, Emu
    from pptx.dml.color import RGBColor
    from pptx.chart.data import CategoryChartData
    from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION
    if isinstance(slides, str): slides = _md_slides(slides)
    prs = pptx.Presentation(); prs.slide_width = Inches(13.333); prs.slide_height = Inches(7.5)
    blank = prs.slide_layouts[6]
    rgb = lambda h: RGBColor.from_string(h.lstrip('#'))
    def box(slide, x, y, w, h, text, size, bold=False, color='#1F2937', align=None):
        tb = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h)); tf = tb.text_frame; tf.word_wrap = True
        p = tf.paragraphs[0]; r = p.add_run(); r.text = str(text); r.font.size = Pt(size); r.font.bold = bold; r.font.color.rgb = rgb(color)
        if align is not None: p.alignment = align
        return tb
    def bar(slide):
        s = slide.shapes.add_shape(1, 0, 0, prs.slide_width, Inches(0.12)); s.fill.solid(); s.fill.fore_color.rgb = rgb(_PALETTE[0]); s.line.fill.background()
    if title:
        sl = prs.slides.add_slide(blank); bar(sl)
        box(sl, 0.9, 2.6, 11.5, 1.4, title, 40, True)
        if subtitle: box(sl, 0.9, 3.9, 11.5, 1.0, subtitle, 20, False, '#4B5563')
    for spec in slides or []:
        if isinstance(spec, str): spec = {'title': spec}
        sl = prs.slides.add_slide(blank); bar(sl)
        box(sl, 0.6, 0.35, 12.1, 0.9, spec.get('title', ''), 32, True)
        bullets = [(x, 0) if isinstance(x, str) else (str(x[0]), int(x[1]) if len(x) > 1 else 0) for x in (spec.get('bullets') or [])]
        if spec.get('text'): bullets = [(spec['text'], 0)] + bullets
        visual = spec.get('image') or spec.get('chart') or spec.get('table')
        bx, by, bw, bh = 0.7, 1.45, (5.6 if visual else 11.9), 5.6
        if bullets:
            tb = sl.shapes.add_textbox(Inches(bx), Inches(by), Inches(bw), Inches(bh)); tf = tb.text_frame; tf.word_wrap = True
            for k, (t, lvl) in enumerate(bullets):
                p = tf.paragraphs[0] if k == 0 else tf.add_paragraph()
                p.level = min(lvl, 4); p.space_after = Pt(10)
                for t2, b in _bold_parts(('• ' if lvl == 0 else '– ') + t):
                    r = p.add_run(); r.text = t2; r.font.bold = b; r.font.size = Pt(24 if lvl == 0 else 18); r.font.color.rgb = rgb('#1F2937' if lvl == 0 else '#4B5563')
        vx, vy, vw, vh = (6.7, 1.5, 6.0, 5.5) if bullets else (0.9, 1.5, 11.5, 5.6)
        if spec.get('image'):
            try:
                pic = sl.shapes.add_picture(spec['image'], Inches(vx), Inches(vy))
                sc = min(Inches(vw) / pic.width, Inches(vh) / pic.height)
                pic.width, pic.height = int(pic.width * sc), int(pic.height * sc)
            except Exception as e: box(sl, vx, vy, vw, 1, '[image %s could not be placed: %s]' % (spec['image'], e), 12)
        elif spec.get('chart'):
            ch = spec['chart']; cd = CategoryChartData(); cd.categories = [str(x) for x in ch.get('labels', [])]
            series = ch.get('series') or {}
            if not isinstance(series, dict): series = {ch.get('title') or 'Series': series}
            for name, vals in series.items(): cd.add_series(str(name), [float(v) if v is not None else None for v in vals])
            kind = {'bar': XL_CHART_TYPE.COLUMN_CLUSTERED, 'column': XL_CHART_TYPE.COLUMN_CLUSTERED, 'hbar': XL_CHART_TYPE.BAR_CLUSTERED,
                    'line': XL_CHART_TYPE.LINE_MARKERS, 'pie': XL_CHART_TYPE.PIE, 'donut': XL_CHART_TYPE.DOUGHNUT}.get(str(ch.get('type', 'bar')).lower(), XL_CHART_TYPE.COLUMN_CLUSTERED)
            chart = sl.shapes.add_chart(kind, Inches(vx), Inches(vy), Inches(vw), Inches(vh), cd).chart
            chart.has_legend = len(series) > 1 or kind in (XL_CHART_TYPE.PIE, XL_CHART_TYPE.DOUGHNUT)
            if chart.has_legend: chart.legend.position = XL_LEGEND_POSITION.BOTTOM; chart.legend.include_in_layout = False
            if ch.get('title'): chart.has_title = True; chart.chart_title.text_frame.text = str(ch['title'])
            else: chart.has_title = False
            try:   # the deck's palette, not Office's default
                if kind in (XL_CHART_TYPE.PIE, XL_CHART_TYPE.DOUGHNUT):
                    for i, pt in enumerate(chart.plots[0].series[0].points): pt.format.fill.solid(); pt.format.fill.fore_color.rgb = rgb(_PALETTE[i % 8])
                else:
                    for i, sr in enumerate(chart.plots[0].series):
                        if kind == XL_CHART_TYPE.LINE_MARKERS: sr.format.line.color.rgb = rgb(_PALETTE[i % 8]); sr.format.line.width = Pt(2.5); sr.smooth = False
                        else: sr.format.fill.solid(); sr.format.fill.fore_color.rgb = rgb(_PALETTE[i % 8])
                chart.font.size = Pt(14)
            except Exception: pass
        elif spec.get('table'):
            rows = _rows(spec['table']); n = max(len(r) for r in rows) if rows else 0
            if n:
                tbl = sl.shapes.add_table(len(rows), n, Inches(vx), Inches(vy), Inches(vw), Inches(min(vh, 0.45 * len(rows)))).table
                for r, row in enumerate(rows):
                    for c in range(n):
                        cell = tbl.cell(r, c); cell.text = str(row[c]) if c < len(row) and row[c] is not None else ''
                        for p in cell.text_frame.paragraphs:
                            for run in p.runs: run.font.size = Pt(14 if len(rows) < 8 else 11); run.font.bold = r == 0
        if spec.get('notes'): sl.notes_slide.notes_text_frame.text = str(spec['notes'])
    prs.save(_out(path)); return path

# ---------------------------------------------------------------- Data: charts and dashboards (SVG, no libraries)
def _num(v):
    try: return float(v)
    except (TypeError, ValueError): return 0.0

def _fmt(v):
    v = float(v)
    for d, s in ((1e9, 'B'), (1e6, 'M'), (1e3, 'k')):
        if abs(v) >= d: return ('%.1f' % (v / d)).rstrip('0').rstrip('.') + s
    return ('%.2f' % v).rstrip('0').rstrip('.') if v != int(v) else str(int(v))

def _nice(hi):
    if hi <= 0: return 1.0
    e = 10 ** _math.floor(_math.log10(hi)); f = hi / e
    return (1 if f <= 1 else 2 if f <= 2 else 2.5 if f <= 2.5 else 5 if f <= 5 else 10) * e

def _esc(s): return _html.escape(str(s), quote=True)

def _svg_chart(type, labels, series, title=None, w=640, h=360):
    type = str(type or 'bar').lower(); labels = [str(x) for x in (labels or [])]
    if not isinstance(series, dict): series = {'': list(series or [])}
    names = list(series.keys()); vals = {n: [_num(v) for v in series[n]] for n in names}
    o = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" width="%d" height="%d" font-family="Helvetica, Arial, sans-serif">' % (w, h, w, h),
         '<rect width="100%%" height="100%%" fill="#ffffff"/>']
    top = 36 if title else 14
    if title: o.append('<text x="16" y="24" font-size="17" font-weight="600" fill="#111827">%s</text>' % _esc(title))
    legend = len(names) > 1 or type in ('pie', 'donut')
    if type in ('pie', 'donut'):
        v = vals[names[0]]; tot = sum(x for x in v if x > 0) or 1.0
        cx, cy, r = w * 0.36, top + (h - top) / 2, min(w * 0.3, (h - top) / 2 - 14); a0 = -_math.pi / 2
        for k, x in enumerate(v):
            if x <= 0: continue
            a1 = a0 + 2 * _math.pi * x / tot; big = 1 if a1 - a0 > _math.pi else 0
            if x >= tot: o.append('<circle cx="%.1f" cy="%.1f" r="%.1f" fill="%s"/>' % (cx, cy, r, _PALETTE[k % 8]))
            else: o.append('<path d="M%.1f,%.1f L%.1f,%.1f A%.1f,%.1f 0 %d 1 %.1f,%.1f Z" fill="%s" stroke="#fff" stroke-width="1.5"/>' % (
                cx, cy, cx + r * _math.cos(a0), cy + r * _math.sin(a0), r, r, big, cx + r * _math.cos(a1), cy + r * _math.sin(a1), _PALETTE[k % 8]))
            a0 = a1
        if type == 'donut': o.append('<circle cx="%.1f" cy="%.1f" r="%.1f" fill="#fff"/>' % (cx, cy, r * 0.58))
        for k, lab in enumerate(labels):
            y = top + 20 + k * 22
            o.append('<rect x="%.1f" y="%d" width="12" height="12" rx="2" fill="%s"/><text x="%.1f" y="%d" font-size="14" fill="#374151">%s (%s, %.0f%%)</text>' % (
                w * 0.7, y - 10, _PALETTE[k % 8], w * 0.7 + 18, y, _esc(lab), _fmt(v[k] if k < len(v) else 0), 100 * (v[k] if k < len(v) else 0) / tot))
        o.append('</svg>'); return '\n'.join(o)
    allv = [x for n in names for x in vals[n]] or [0]
    hi = _nice(max(max(allv), 0)); lo = 0.0 if min(allv) >= 0 else -_nice(-min(allv))
    L, R, B = 56, 16, 44 + (22 if legend else 0); T = top + 6
    pw, ph = w - L - R, h - T - B
    Y = lambda v: T + ph * (hi - v) / ((hi - lo) or 1)
    for k in range(5):
        v = lo + (hi - lo) * k / 4; y = Y(v)
        o.append('<line x1="%d" x2="%d" y1="%.1f" y2="%.1f" stroke="#E5E7EB"/><text x="%d" y="%.1f" font-size="12.5" fill="#6B7280" text-anchor="end">%s</text>' % (L, w - R, y, y, L - 6, y + 4, _fmt(v)))
    n = max(len(labels), max(len(vals[x]) for x in names)); step = pw / max(n, 1)
    every = max(1, int(_math.ceil(n * 48 / pw)))
    for i, lab in enumerate(labels):
        if i % every == 0: o.append('<text x="%.1f" y="%d" font-size="12.5" fill="#6B7280" text-anchor="middle">%s</text>' % (L + step * (i + 0.5), T + ph + 18, _esc(lab[:14])))
    if type == 'line':
        for k, nme in enumerate(names):
            pts = ' '.join('%.1f,%.1f' % (L + step * (i + 0.5), Y(x)) for i, x in enumerate(vals[nme]))
            o.append('<polyline points="%s" fill="none" stroke="%s" stroke-width="2.5"/>' % (pts, _PALETTE[k % 8]))
            for i, x in enumerate(vals[nme]):
                o.append('<circle cx="%.1f" cy="%.1f" r="3" fill="%s"><title>%s %s: %s</title></circle>' % (L + step * (i + 0.5), Y(x), _PALETTE[k % 8], _esc(nme), _esc(labels[i] if i < len(labels) else i), _fmt(x)))
    else:
        gw = step * 0.72; bw = gw / len(names)
        for k, nme in enumerate(names):
            for i, x in enumerate(vals[nme]):
                x0 = L + step * i + (step - gw) / 2 + k * bw; y0, y1 = Y(max(x, 0)), Y(min(x, 0))
                o.append('<rect x="%.1f" y="%.1f" width="%.1f" height="%.1f" rx="2" fill="%s"><title>%s %s: %s</title></rect>' % (x0, y0, max(bw - 2, 1), max(y1 - y0, 0.5), _PALETTE[k % 8], _esc(nme), _esc(labels[i] if i < len(labels) else i), _fmt(x)))
    o.append('<line x1="%d" x2="%d" y1="%.1f" y2="%.1f" stroke="#9CA3AF"/>' % (L, w - R, Y(0), Y(0)))
    if legend:
        x = L
        for k, nme in enumerate(names):
            o.append('<rect x="%d" y="%d" width="12" height="12" rx="2" fill="%s"/><text x="%d" y="%d" font-size="13.5" fill="#374151">%s</text>' % (x, h - 18, _PALETTE[k % 8], x + 17, h - 8, _esc(nme)))
            x += 30 + 7 * len(str(nme))
    o.append('</svg>'); return '\n'.join(o)

def save_chart(path, type, labels, series, title=None):
    """An SVG chart: type 'bar', 'line', 'pie' or 'donut'; labels on the x axis; series {'name': [numbers]}
    (or one list). Saved as .svg, or wrapped in a page if the path ends in .html; a path ending in .json saves the
    spec the chat draws (any chat chart type: also stacked, hbar, area, scatter): put {"src": path} in a chart block. Returns the path."""
    if str(path).lower().endswith('.json'):   # a spec the chat draws: put {"src": path} in a chart block
        spec = {'type': type, 'labels': [str(l) for l in (labels or [])], 'series': series if isinstance(series, dict) else {'value': list(series or [])}}
        if title: spec['title'] = title
        with open(_out(path), 'w', encoding='utf-8') as f: _json.dump(spec, f, default=_jsonable)
        return path
    svg = _svg_chart(type, labels, series, title)
    if str(path).lower().endswith(('.html', '.htm')): svg = _page(title or 'Chart', '<div class="card">%s</div>' % svg)
    with open(_out(path), 'w', encoding='utf-8') as f: f.write(svg)
    return path

_CSS = """*{box-sizing:border-box}body{margin:0;font:15px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1F2937;background:#F5F6F8}
main{max-width:1120px;margin:0 auto;padding:32px 24px 56px}h1{font-size:30px;margin:0 0 6px;letter-spacing:-.01em}h2{font-size:20px;margin:28px 0 10px}h3{font-size:16px;margin:20px 0 8px}
.sub{color:#6B7280;margin:0 0 24px;font-size:16px}.grid{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr))}.charts{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(460px,1fr))}
.card{background:#fff;border:1px solid #E5E7EB;border-radius:12px;padding:18px 20px;box-shadow:0 1px 2px rgba(0,0,0,.04);overflow:auto}.card svg{width:100%;height:auto}.card>h2:first-child,.card>h3:first-child{margin-top:0}.hero h1,.hero .sub{padding:0 24px}
.kpi .label{color:#6B7280;font-size:13px;text-transform:uppercase;letter-spacing:.04em}.kpi .value{font-size:30px;font-weight:650;margin-top:4px}.kpi .note{color:#6B7280;font-size:13px;margin-top:2px}
.up{color:#15803D}.down{color:#B91C1C}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #E5E7EB}th{background:#F9FAFB;font-weight:600}
td.n{text-align:right;font-variant-numeric:tabular-nums}img{max-width:100%;border-radius:8px}figure{margin:16px 0}figcaption{color:#6B7280;font-size:13px}
.hero{background:linear-gradient(135deg,#1E3A8A,#2F6FDE);color:#fff;padding:72px 24px 64px}.hero h1{font-size:44px;max-width:1120px;margin:0 auto}.hero .sub{color:#DBEAFE;max-width:1120px;margin:12px auto 0;font-size:19px}
.doc main{max-width:760px;background:#fff;margin:32px auto;border-radius:12px;border:1px solid #E5E7EB;padding:40px 48px}"""

def _page(title, body, cls=''):
    return ('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            '<title>%s</title><style>%s</style></head><body class="%s">%s</body></html>' % (_esc(title), _CSS, cls, body))

def _inline_html(text):
    return ''.join('<strong>%s</strong>' % _esc(t) if b else _esc(t) for t, b in _bold_parts(text))

def _img_src(p):
    try:
        with open(p, 'rb') as f: data = f.read()
    except OSError: return _esc(p)
    ext = str(p).rsplit('.', 1)[-1].lower(); mime = {'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 'svg': 'image/svg+xml', 'gif': 'image/gif', 'webp': 'image/webp'}.get(ext, 'image/png')
    return 'data:%s;base64,%s' % (mime, _b64.b64encode(data).decode())

def _table_html(rows):
    rows = _rows(rows)
    if not rows: return ''
    isnum = lambda v: isinstance(v, (int, float)) or bool(re.fullmatch(r'[-+$€£]?[\d,]+(\.\d+)?%?', str(v).strip()))
    h = '<tr>%s</tr>' % ''.join('<th>%s</th>' % _inline_html('' if v is None else v) for v in rows[0])
    b = ''.join('<tr>%s</tr>' % ''.join('<td%s>%s</td>' % (' class="n"' if isnum(v) else '', _inline_html('' if v is None else v)) for v in r) for r in rows[1:])
    return '<table>%s%s</table>' % (h, b)

def _md_html(content):
    o = []; lst = None
    for b in _blocks(content):
        k = b[0]
        if k in ('ul', 'ol'):
            if lst != k:
                if lst: o.append('</%s>' % lst)
                o.append('<%s>' % k); lst = k
            o.append('<li>%s</li>' % _inline_html(b[-1])); continue
        if lst: o.append('</%s>' % lst); lst = None
        if k == 'h': o.append('<h%d>%s</h%d>' % (b[1] + 1, _inline_html(b[2]), b[1] + 1))
        elif k == 'p': o.append('<p>%s</p>' % _inline_html(b[1]))
        elif k == 'table': o.append(_table_html(b[1]))
        elif k == 'img': o.append('<figure><img src="%s" alt="%s">%s</figure>' % (_img_src(b[2]), _esc(b[1]), '<figcaption>%s</figcaption>' % _esc(b[1]) if b[1] else ''))
        elif k == 'break': o.append('<hr>')
    if lst: o.append('</%s>' % lst)
    return '\n'.join(o)

def save_html(path, content, title=None, subtitle=None, style='document'):
    """A self-contained web page from Markdown-like text (images are embedded). style='document' for reading;
    style='page' for a designed page: a hero header, and each ## section as a card. Returns the path."""
    if style == 'page':
        secs = re.split(r'(?m)^##\s+', str(content or ''))
        intro, rest = secs[0], secs[1:]
        cards = ''.join('<section class="card"><h2>%s</h2>%s</section>' % (_inline_html(s.split('\n', 1)[0].strip()), _md_html(s.split('\n', 1)[1] if '\n' in s else '')) for s in rest)
        body = ('<header class="hero"><h1>%s</h1>%s</header><main>%s<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(300px,1fr))">%s</div></main>'
                % (_esc(title or ''), '<p class="sub">%s</p>' % _esc(subtitle) if subtitle else '', _md_html(intro), cards))
        html_ = _page(title or 'Page', body)
    else:
        body = '<main>%s%s%s</main>' % ('<h1>%s</h1>' % _esc(title) if title else '', '<p class="sub">%s</p>' % _esc(subtitle) if subtitle else '', _md_html(content))
        html_ = _page(title or 'Document', body, 'doc')
    with open(_out(path), 'w', encoding='utf-8') as f: f.write(html_)
    return path

def save_dashboard(path, title, cards=None, charts=None, tables=None, text=None, subtitle=None):
    """A self-contained dashboard page (no scripts): cards [{label, value, note}] (a note starting with + or -
    is colored), charts [{type, title, labels, series}] (as save_chart), tables [{title, rows}], and text
    (Markdown, shown first). A path ending in .json saves the spec the chat draws instead: put {"src": path} in a
    dashboard block. Returns the path."""
    if str(path).lower().endswith('.json'):
        spec = {k: v for k, v in (('title', title), ('subtitle', subtitle), ('text', text), ('cards', cards), ('charts', charts), ('tables', tables)) if v}
        with open(_out(path), 'w', encoding='utf-8') as f: _json.dump(spec, f, default=_jsonable)
        return path
    o = ['<main><h1>%s</h1>' % _esc(title), '<p class="sub">%s</p>' % _esc(subtitle) if subtitle else '']
    if text: o.append('<div class="card" style="margin-bottom:16px">%s</div>' % _md_html(text))
    if cards:
        o.append('<div class="grid" style="margin-bottom:16px">')
        for c in cards:
            if not isinstance(c, dict): c = {'label': c[0], 'value': c[1], 'note': c[2] if len(c) > 2 else ''}
            note = str(c.get('note') or ''); cls = ' up' if note.startswith('+') else ' down' if note.startswith('-') or note.startswith('−') else ''
            v = c.get('value'); v = _fmt(v) if isinstance(v, (int, float)) and abs(v) >= 10000 else v
            o.append('<div class="card kpi"><div class="label">%s</div><div class="value">%s</div>%s</div>' % (_esc(c.get('label', '')), _esc(v), '<div class="note%s">%s</div>' % (cls, _esc(note)) if note else ''))
        o.append('</div>')
    if charts:
        o.append('<div class="charts" style="margin-bottom:16px">')
        for ch in charts: o.append('<div class="card">%s</div>' % _svg_chart(ch.get('type', 'bar'), ch.get('labels'), ch.get('series', {}), ch.get('title')))
        o.append('</div>')
    for t in tables or []:
        if not isinstance(t, dict): t = {'rows': t}
        o.append('<div class="card" style="margin-bottom:16px">%s%s</div>' % ('<h3 style="margin-top:0">%s</h3>' % _esc(t['title']) if t.get('title') else '', _table_html(t.get('rows', []))))
    o.append('</main>')
    with open(_out(path), 'w', encoding='utf-8') as f: f.write(_page(title, ''.join(o)))
    return path

# ---------------------------------------------------------------- Whiteboard: diagrams and boards
def _wrap_px(text, width, size=13):
    words = str(text).split(); lines = []; cur = ''
    for wd in words:
        t = (cur + ' ' + wd).strip()
        if len(t) * size * 0.55 > width and cur: lines.append(cur); cur = wd
        else: cur = t
    if cur: lines.append(cur)
    return lines or ['']

def save_diagram(path, edges, title=None, direction='LR', nodes=None):
    """An SVG flowchart, laid out for you. edges: ['A -> B', 'B -> C: label', ...] or (a, b[, label]) tuples;
    nodes: optional {id: label} (or a list of ids, for nodes with no edges). direction 'LR' or 'TB'.
    Saved as .svg, or wrapped in a page if the path ends in .html. Returns the path."""
    E = []
    for e in edges or []:
        if isinstance(e, str):
            m = re.match(r'^\s*(.+?)\s*-+>\s*(.+?)\s*(?::\s*(.+))?$', e)
            if m: E.append((m.group(1), m.group(2), m.group(3) or ''))
        elif len(e) >= 2: E.append((str(e[0]), str(e[1]), str(e[2]) if len(e) > 2 and e[2] else ''))
    labels = dict(nodes) if isinstance(nodes, dict) else {}
    order = []
    for n in (list(nodes) if isinstance(nodes, (list, tuple)) else list(labels)) + [x for a, b, _ in E for x in (a, b)]:
        if n not in order: order.append(n)
    succ = {n: [] for n in order}; pred = {n: [] for n in order}
    for a, b, _ in E: succ[a].append(b); pred[b].append(a)
    # layers: longest path from the sources, ignoring edges that close a cycle
    layer = {}; state = {}; back = set()
    def visit(n):
        state[n] = 1
        for m in succ[n]:
            if state.get(m) == 1: back.add((n, m)); continue
            if state.get(m) != 2: visit(m)
        state[n] = 2
    for n in order:
        if not state.get(n): visit(n)
    for n in order: layer[n] = 0
    for _ in range(len(order)):
        changed = False
        for a, b, _l in E:
            if (a, b) not in back and layer[b] < layer[a] + 1: layer[b] = layer[a] + 1; changed = True
        if not changed: break
    cols = {}
    for n in order: cols.setdefault(layer[n], []).append(n)
    for k in sorted(cols):   # order each layer by where its predecessors sit
        if k == 0: continue
        prev = {n: i for i, n in enumerate(cols.get(k - 1, []))}
        cols[k].sort(key=lambda n: sum(prev.get(p, 0) for p in pred[n]) / max(1, len([p for p in pred[n] if p in prev])) if any(p in prev for p in pred[n]) else 1e9)
    BW = 170; size = {}
    for n in order: size[n] = (BW, 20 + 18 * len(_wrap_px(labels.get(n, n), BW - 20)))
    lr = str(direction).upper() != 'TB'; G1, G2 = 90, 30; top = 50 if title else 20
    pos = {}; spans = []
    for k in sorted(cols):
        spans.append(sum((size[n][1] if lr else size[n][0]) + G2 for n in cols[k]) - G2)
    span = max(spans or [0])
    for k in sorted(cols):
        tot = sum((size[n][1] if lr else size[n][0]) + G2 for n in cols[k]) - G2; off = (span - tot) / 2
        for n in cols[k]:
            if lr: pos[n] = (20 + k * (BW + G1), top + off); off += size[n][1] + G2
            else: pos[n] = (20 + off, top + k * (max(s[1] for s in size.values()) + G1)); off += size[n][0] + G2
    W0 = max([x + size[n][0] for n, (x, y) in pos.items()] + [300]); H0 = max([y + size[n][1] for n, (x, y) in pos.items()] + [80])
    back_lane = {e: k for k, e in enumerate(sorted(back))}
    W = int(W0 + 20 + (0 if lr else 16 * len(back) + 40)); H = int(H0 + 20 + (16 * len(back) + 24 if lr and back else 0))
    o = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" width="%d" height="%d" font-family="Helvetica, Arial, sans-serif">' % (W, H, W, H),
         '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#6B7280"/></marker></defs>',
         '<rect width="100%" height="100%" fill="#FAFAF9"/>']
    if title: o.append('<text x="20" y="30" font-size="17" font-weight="600" fill="#111827">%s</text>' % _esc(title))
    ctr = lambda n: (pos[n][0] + size[n][0] / 2, pos[n][1] + size[n][1] / 2)
    def edge_pt(n, tx, ty):   # where the line from the box's center towards (tx, ty) leaves the box
        cx, cy = ctr(n); w, h = size[n][0] / 2, size[n][1] / 2; dx, dy = tx - cx, ty - cy
        if dx == 0 and dy == 0: return cx, cy
        s = min(w / abs(dx) if dx else 1e9, h / abs(dy) if dy else 1e9); return cx + dx * s, cy + dy * s
    for a, b, lab in E:
        (ax, ay), (bx, by) = ctr(a), ctr(b)
        if a == b:
            x, y = pos[a]; o.append('<path d="M%.1f,%.1f c40,-50 80,-10 40,20" fill="none" stroke="#6B7280" stroke-width="1.6" marker-end="url(#arrow)"/>' % (x + size[a][0] - 20, y)); continue
        x1, y1 = edge_pt(a, bx, by); x2, y2 = edge_pt(b, ax, ay)
        if (a, b) in back:   # a loop back: around the outside (below, or to the right), clear of the boxes
            k = back_lane[(a, b)]
            if lr:
                sx, sy, tx, ty = ax, pos[a][1] + size[a][1], bx, pos[b][1] + size[b][1]; ly = H0 + 18 + 16 * k
                o.append('<path d="M%.1f,%.1f L%.1f,%.1f L%.1f,%.1f L%.1f,%.1f" fill="none" stroke="#6B7280" stroke-width="1.6" stroke-dasharray="5 4" stroke-linejoin="round" marker-end="url(#arrow)"/>' % (sx, sy, sx, ly, tx, ly, tx, ty))
                mx, my = (sx + tx) / 2, ly
            else:
                sx, sy, tx, ty = pos[a][0] + size[a][0], ay, pos[b][0] + size[b][0], by; lx = W0 + 18 + 16 * k
                o.append('<path d="M%.1f,%.1f L%.1f,%.1f L%.1f,%.1f L%.1f,%.1f" fill="none" stroke="#6B7280" stroke-width="1.6" stroke-dasharray="5 4" stroke-linejoin="round" marker-end="url(#arrow)"/>' % (sx, sy, lx, sy, lx, ty, tx, ty))
                mx, my = lx, (sy + ty) / 2
        else:
            mx, my = (x1 + x2) / 2, (y1 + y2) / 2
            o.append('<line x1="%.1f" y1="%.1f" x2="%.1f" y2="%.1f" stroke="#6B7280" stroke-width="1.6" marker-end="url(#arrow)"/>' % (x1, y1, x2, y2))
        if lab:
            tw = len(lab) * 6.2 + 10
            o.append('<rect x="%.1f" y="%.1f" width="%.1f" height="18" rx="4" fill="#FAFAF9"/><text x="%.1f" y="%.1f" font-size="11.5" fill="#4B5563" text-anchor="middle">%s</text>' % (mx - tw / 2, my - 10, tw, mx, my + 3, _esc(lab)))
    for k, n in enumerate(order):
        x, y = pos[n]; w, h = size[n]; color = _PALETTE[layer[n] % 8]
        o.append('<rect x="%.1f" y="%.1f" width="%d" height="%d" rx="10" fill="#FFFFFF" stroke="%s" stroke-width="2"/>' % (x, y, w, h, color))
        for i, ln in enumerate(_wrap_px(labels.get(n, n), w - 20)):
            o.append('<text x="%.1f" y="%.1f" font-size="13" fill="#111827" text-anchor="middle">%s</text>' % (x + w / 2, y + 24 + 18 * i, _esc(ln)))
    o.append('</svg>'); svg = '\n'.join(o)
    if str(path).lower().endswith(('.html', '.htm')): svg = _page(title or 'Diagram', '<main><div class="card" style="max-width:%dpx">%s</div></main>' % (W + 42, svg))
    with open(_out(path), 'w', encoding='utf-8') as f: f.write(svg)
    return path

_STICKY = ['#FEF3C7', '#DBEAFE', '#DCFCE7', '#FCE7F3', '#EDE9FE', '#FFEDD5']
def save_board(path, columns, title=None):
    """A whiteboard of sticky notes in columns (a retro, a brainstorm, a kanban): {'Column': ['note', ...]}.
    Saved as .html (or .svg). Returns the path."""
    cols = list((columns or {}).items()) if isinstance(columns, dict) else [('', list(columns or []))]
    if str(path).lower().endswith('.svg'):
        CW, NH = 220, 86; heights = [len(v) for _, v in cols] or [0]
        W = 20 + len(cols) * (CW + 20); H = (60 if title else 20) + 40 + max(heights) * (NH + 12) + 20; y0 = 60 if title else 20
        o = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" width="%d" height="%d" font-family="Helvetica, Arial, sans-serif"><rect width="100%%" height="100%%" fill="#FAFAF9"/>' % (W, H, W, H)]
        if title: o.append('<text x="20" y="34" font-size="18" font-weight="600" fill="#111827">%s</text>' % _esc(title))
        for c, (name, notes) in enumerate(cols):
            x = 20 + c * (CW + 20); o.append('<text x="%d" y="%d" font-size="14" font-weight="600" fill="#374151">%s</text>' % (x, y0 + 16, _esc(name)))
            for i, nt in enumerate(notes):
                y = y0 + 34 + i * (NH + 12); o.append('<rect x="%d" y="%d" width="%d" height="%d" rx="6" fill="%s" stroke="#E5E7EB"/>' % (x, y, CW, NH, _STICKY[c % 6]))
                for j, ln in enumerate(_wrap_px(nt, CW - 20)[:4]): o.append('<text x="%d" y="%d" font-size="13" fill="#1F2937">%s</text>' % (x + 10, y + 22 + 17 * j, _esc(ln)))
        o.append('</svg>'); out = '\n'.join(o)
    else:
        body = '<main>%s<div style="display:grid;gap:18px;grid-template-columns:repeat(%d,minmax(200px,1fr))">%s</div></main>' % (
            '<h1>%s</h1>' % _esc(title) if title else '', max(1, len(cols)),
            ''.join('<div><h3>%s <span style="color:#9CA3AF;font-weight:400">%d</span></h3>%s</div>' % (_esc(name), len(notes), ''.join(
                '<div style="background:%s;border-radius:8px;padding:12px 14px;margin-bottom:10px;box-shadow:0 1px 3px rgba(0,0,0,.08);transform:rotate(%.1fdeg)">%s</div>' % (_STICKY[c % 6], ((i * 7 + c * 3) % 5 - 2) * 0.4, _inline_html(nt))
                for i, nt in enumerate(notes))) for c, (name, notes) in enumerate(cols)))
        out = _page(title or 'Board', body)
    with open(_out(path), 'w', encoding='utf-8') as f: f.write(out)
    return path
`;