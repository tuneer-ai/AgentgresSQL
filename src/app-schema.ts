/**
 * The surface spec (AgentSQL Apps: a screen, or an app of pages) as JSON Schema, for agents that build
 * apps. It is published as the build-app skill's reference/surface.schema.json (a test keeps that file in
 * step with this one). The database's own checker (check_surface_spec) is what decides; this says the same
 * in a form models follow well. docs/apps.md has the prose.
 */
const str = (description?: string) => ({ type: 'string', ...(description ? { description } : {}) });
const en = (values: string[], description?: string) => ({ type: 'string', enum: values, ...(description ? { description } : {}) });
const color = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' };
const ref = (n: string) => ({ $ref: `#/$defs/${n}` });
const value = { type: ['string', 'number', 'boolean', 'null'] };

const style = {
  tone: en(['default', 'muted', 'accent', 'good', 'warn', 'bad', 'info']),
  size: en(['sm', 'md', 'lg', 'xl']),
  align: en(['start', 'center', 'end', 'stretch', 'between']),
  variant: en(['plain', 'outline', 'filled', 'elevated']),
  width: en(['auto', 'full', 'half', 'third', 'quarter', 'narrow']),
  gap: en(['none', 'sm', 'md', 'lg']),
};
const rowsProps = { rows: str('A data source of the app or of this page'), row_actions: { type: 'array', items: ref('call') }, row_open: ref('open'), empty: str('Shown when there are no rows') };
const comp = (type: string, description: string, props: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', description, required: ['type', ...required], additionalProperties: true,
  properties: { type: { const: type }, ...style, ...props },
});
const fields = { type: 'array', items: ref('field') };

export const SURFACE_SPEC_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'AgentSQL surface spec',
  description: 'One screen {title, theme?, data, root}, or an app of pages {title, theme?, nav?, menu?, home?, data?, pages}. '
    + 'Save it with define_surface; check it first with check_app (kind "surface").',
  type: 'object',
  properties: {
    title: str('Shown at the top'),
    theme: ref('theme'),
    data: ref('data'),
    root: ref('component'),
    nav: en(['tabs', 'sidebar', 'bottom', 'none'], 'How pages are reached: tabs (default), sidebar (back offices), bottom (phones)'),
    menu: { type: 'array', items: str(), description: 'The pages in the navigation, in order (page keys)' },
    home: str('The page shown first (a page key)'),
    pages: { type: 'object', description: 'Pages by key (lower-case): {key: page}', additionalProperties: ref('page') },
  },
  oneOf: [{ required: ['root'], not: { required: ['pages'] } }, { required: ['pages'], not: { required: ['root'] } }],
  additionalProperties: false,
  $defs: {
    theme: {
      type: 'object', additionalProperties: false, description: 'How the app looks. Goes at the top of the spec, never in a page.',
      properties: {
        accent: color, background: color, surface: color, text: color, muted: color, border: color,
        mode: en(['light', 'dark', 'auto']), radius: en(['none', 'sm', 'md', 'lg', 'xl']),
        density: en(['compact', 'comfortable', 'spacious']), font: en(['system', 'sans', 'serif', 'mono', 'rounded']),
        width: en(['narrow', 'medium', 'wide', 'full']), header: { type: 'boolean' },
        logo: { type: 'string', maxLength: 4, description: 'An emoji or initials' }, subtitle: str(),
      },
    },
    data: {
      type: 'object', description: 'Data sources by name: each a read action (get or list, or a read connector)',
      additionalProperties: {
        type: 'object', required: ['action'], additionalProperties: false,
        properties: {
          action: str('A read action'),
          args: { type: 'object', description: 'Its parameters: values, "$param.<name>" (the page\'s) or "$input.<name>" (an input on the screen)', additionalProperties: value },
          every: { type: 'number', minimum: 2, description: 'Reload every N seconds (for connectors; entity data updates live)' },
        },
      },
    },
    page: {
      type: 'object', required: ['title', 'root'], additionalProperties: false,
      properties: {
        title: str(), icon: str('An emoji'), data: ref('data'), root: ref('component'),
        params: { type: 'array', items: str(), description: 'A detail page\'s parameters, set when it is opened (open, row_open); read as "$param.<name>"' },
        nav: { type: 'boolean', description: 'false: not in the navigation' },
      },
    },
    open: {
      description: 'Go to a page: its key, or {page, args} with args like {"id": "$row.id"}',
      oneOf: [str(), { type: 'object', required: ['page'], properties: { page: str(), args: { type: 'object', additionalProperties: value } } }],
    },
    call: {
      type: 'object', description: 'What a button, form, row action, board click or kanban move does',
      properties: {
        action: str('An action or connector (define it first)'), label: str(),
        args: { type: 'object', description: 'Values, "$row.<field>", "$here.lat" / "$here.lng" (where the person is), "$to" (kanban), "$cell" / "$value" (board cells)', additionalProperties: value },
        show_if: { type: 'object', description: 'Only on rows in these states: {field: value or [values]}' },
        confirm: str('Ask before calling'), refresh: { type: 'array', items: str() },
        then: { type: 'object', required: ['action'], properties: { action: str(), args: { type: 'object', description: 'May use "$result.<path>"' } } },
        open: str('A page to go to after it succeeds (or, without action, instead)'), open_args: { type: 'object', description: 'May use "$result.<field>"' },
        kind: en(['primary', 'secondary', 'ghost', 'danger']),
      },
      anyOf: [{ required: ['action'] }, { required: ['open'] }],
    },
    field: {
      type: 'object', required: ['field'],
      properties: {
        field: str(), label: str(),
        format: en(['currency', 'number', 'percent', 'date', 'datetime', 'time', 'relative', 'boolean']), currency: str('e.g. USD, EUR'),
        decimals: { type: 'integer' }, badge: { type: 'boolean', description: 'Show as a coloured badge' },
        colors: { type: 'object', description: '{value: tone or #rrggbb}', additionalProperties: { type: 'string' } },
      },
    },
    component: {
      description: 'One component. Several go in a column (or row, grid, card, tabs).',
      oneOf: [
        comp('column', 'Children one under another', { children: { type: 'array', items: ref('component') } }, ['children']),
        comp('row', 'Children side by side (wrapping)', { children: { type: 'array', items: ref('component') } }, ['children']),
        comp('grid', 'Children in N columns (one on phones)', { columns: { type: 'integer', minimum: 1, maximum: 6 }, children: { type: 'array', items: ref('component') } }, ['children']),
        comp('card', 'A panel', { title: str(), children: { type: 'array', items: ref('component') } }, ['children']),
        comp('tabs', 'Tabs within a page', { tabs: { type: 'array', items: { type: 'object', required: ['label', 'children'], properties: { label: str(), children: { type: 'array', items: ref('component') } } } } }, ['tabs']),
        comp('heading', 'A title', { text: str(), level: { type: 'integer', minimum: 1, maximum: 4 } }, ['text']),
        comp('text', 'A paragraph (plain text)', { text: str() }, ['text']),
        comp('badge', 'A coloured label', { text: str(), colors: { type: 'object' } }, ['text']),
        comp('divider', 'A line', {}),
        comp('image', 'A picture: src (https) or rows + field', { src: { type: 'string', pattern: '^https://' }, rows: str(), field: str(), alt: str() }),
        comp('link', 'Goes to a page', { label: str(), open: str('A page key'), args: { type: 'object' } }, ['label', 'open']),
        comp('input', 'A search box or filter: sources read it as "$input.<name>"', { name: { type: 'string', pattern: '^[a-z_][a-z0-9_]*$' },
          input: en(['text', 'search', 'number', 'date', 'select', 'checkbox']), label: str(), options: { type: 'array' }, placeholder: str(), default: value }, ['name']),
        comp('table', 'Rows in columns', { ...rowsProps, columns: { type: 'array', items: ref('field'), minItems: 1 } }, ['rows', 'columns']),
        comp('list', 'Rows as a list', { ...rowsProps, title: str('The field to show'), subtitle: str(), badge: str(), value: ref('field'), image: str('A field holding an https image') }, ['rows', 'title']),
        comp('cards', 'Rows as cards (best on phones)', { ...rowsProps, title: str('The field to show'), subtitle: str(), badge: str(), value: ref('field'), image: str(), fields,
          steps: { type: 'object', required: ['field', 'steps'], properties: { field: str(), steps: { type: 'array' } } }, columns: { type: 'integer' } }, ['rows', 'title']),
        comp('kanban', 'Rows in columns by a field\'s value; dragging calls move with "$to"', { ...rowsProps, group: str(), columns: { type: 'array', minItems: 1, maxItems: 12 },
          title: str(), fields, move: ref('call') }, ['rows', 'group', 'columns', 'title']),
        comp('detail', 'One record (the first row), field by field', { ...rowsProps, title: str(), image: str(), fields }, ['rows']),
        comp('board', 'Squares to click: one per row (label), or a row\'s fields (cells)', { ...rowsProps, label: str(), cell: str(), cells: { type: 'array', items: str() },
          columns: { type: 'integer', minimum: 1, maximum: 24 }, click: ref('call'), colors: { type: 'object' }, empty_label: str() }, ['rows']),
        comp('chart', 'Bar, line, area or pie (repeated x values are added up)', { rows: str(), x: str(), y: { oneOf: [str(), { type: 'array', items: str() }] },
          kind: en(['bar', 'line', 'area', 'pie']), agg: en(['count']), format: str(), title: str(), height: { type: 'integer' } }, ['rows', 'x', 'y']),
        comp('steps', 'A status stepper for the first row', { rows: str(), field: str(), steps: { type: 'array', minItems: 2, maxItems: 12 } }, ['rows', 'field', 'steps']),
        comp('map', 'Rows with coordinates on a map', { ...rowsProps, lat: str(), lng: str(), label: str(), color: str(), height: { type: 'integer' },
          also: { type: 'array', items: { type: 'object', required: ['rows'], properties: { rows: str(), lat: str(), lng: str(), label: str(), color: str() } } } }, ['rows']),
        comp('stat', 'A number: count, sum, avg, min or max of a field', { label: str(), rows: str(), agg: en(['count', 'sum', 'avg', 'min', 'max']), field: str(), format: str(), currency: str() }, ['label', 'rows']),
        comp('form', 'Fields for an action\'s parameters (or those listed), and a submit button', { action: str(), title: str(), submit: str(), layout: en(['row']),
          args: { type: 'object', description: 'Fixed values (not shown as fields)' }, open: str(), open_args: { type: 'object' },
          fields: { type: 'array', items: { type: 'object', required: ['name'], properties: { name: str(), label: str(), input: en(['text', 'textarea', 'number', 'checkbox', 'date', 'select']), options: { type: 'array' }, placeholder: str() } } } }, ['action']),
        comp('button', 'Calls an action, or opens a page', { label: str(), action: str(), args: { type: 'object' }, open: str(), open_args: { type: 'object' }, confirm: str(),
          kind: en(['primary', 'secondary', 'ghost', 'danger']), then: { type: 'object' } }, ['label']),
      ],
    },
  },
} as const;
