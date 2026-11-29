/**
 * filekit: a Python module, built into the code sandbox, that writes PDF and Excel files with the standard
 * library only (the sandbox has no reportlab or openpyxl). People ask for reports "in PDF" and tables "in
 * Excel"; without this an agent could only write text files.
 *
 *   import filekit
 *   filekit.save_pdf('report.pdf', markdown_text, title='Housing prices')
 *   filekit.save_xlsx('data.xlsx', {'Prices': [['Year', 'Median'], [2024, 412300]]})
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
"""
import re, io, csv, zlib, struct, zipfile, datetime
from xml.sax.saxutils import escape as _xml_escape

__all__ = ['save_pdf', 'save_xlsx', 'read_table']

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
    info = add(b'<< /Producer (AgentSQL filekit) /Title %s >>' % _pdfstr(title or ''))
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
`;
