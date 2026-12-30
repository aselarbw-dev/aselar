import React, { useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  AlignmentType, Document, Footer, HeadingLevel, ImageRun, Packer, PageNumber,
  PageOrientation, Paragraph, Table, TableCell, TableRow, TextRun, WidthType,
} from 'docx';
import styles from './StockValuation.module.css';

interface Row {
  no: number; barcode: string; customCode: string; categoryCode: string;
  category: string; item: string; unit: string; price: number; cost: number;
  openingQty: number; stockIn: number; sold: number; adjusted: number; closingQty: number;
  openingValue: number; closingValue: number; closingCostValue: number;
}

const COLUMNS: [keyof Row, string][] = [
  ['no', '#'], ['item', 'Item'], ['category', 'Category'], ['barcode', 'Barcode'],
  ['customCode', 'Custom code'], ['unit', 'Unit'],
  ['price', 'Selling price'], ['cost', 'Cost price'],
  ['openingQty', 'Opening qty'], ['stockIn', 'Stock in'], ['sold', 'Sold'],
  ['adjusted', 'Adjusted'], ['closingQty', 'Closing qty'],
  ['openingValue', 'Opening value'], ['closingValue', 'Closing value'],
  ['closingCostValue', 'Closing value at cost'],
];

const TABLE_COLUMNS = COLUMNS.filter(([key]) => key !== 'category');

const COLORS = ['#0b5577', '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#64748b'];
const pula = (n: number) => `P${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const today = () => new Date(Date.now() + 2 * 3600 * 1000).toISOString().slice(0, 10);

const sum = (rows: Row[], key: keyof Row) =>
  Math.round(rows.reduce((t, r) => t + Number(r[key]), 0) * 100) / 100;

const totalsOf = (rows: Row[]) => ({
  openingValue: sum(rows, 'openingValue'),
  closingValue: sum(rows, 'closingValue'),
  closingCostValue: sum(rows, 'closingCostValue'),
});

// keep the top 6 and group the rest, so the donut stays readable
const slicesOf = (data: { name: string; value: number }[]) => {
  const sorted = data.filter((d) => d.value > 0).sort((a, b) => b.value - a.value);
  const rest = sorted.slice(6).reduce((t, d) => t + d.value, 0);
  return rest > 0 ? [...sorted.slice(0, 6), { name: 'Other', value: rest }] : sorted;
};

const Donut = ({ title, data }: { title: string; data: { name: string; value: number }[] }) => {
  const total = data.reduce((t, d) => t + d.value, 0);
  let offset = 0;
  return (
    <figure className={styles.chart}>
      <figcaption>{title}</figcaption>
      {total === 0 ? <p>No stock value to chart.</p> : (
        <div className={styles.chartBody}>
          <svg viewBox="0 0 42 42" role="img" aria-label={title}>
            {data.map((d, i) => {
              const pct = (d.value / total) * 100;
              const el = (
                <circle key={i} cx="21" cy="21" r="15.915" fill="none" strokeWidth="7"
                  stroke={COLORS[i]} strokeDasharray={`${pct} ${100 - pct}`} strokeDashoffset={25 - offset} />
              );
              offset += pct;
              return el;
            })}
          </svg>
          <ul>
            {data.map((d, i) => (
              <li key={i}><i style={{ background: COLORS[i] }} />{d.name}<b>{pula(d.value)}</b></li>
            ))}
          </ul>
        </div>
      )}
    </figure>
  );
};

const save = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
};

// quotes every cell and stops spreadsheet programs treating item names as formulas
const csvCell = (v: unknown) => {
  let s = String(v ?? '');
  if (typeof v === 'string' && /^[=+\-@]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

// ───────── Word stock-take document ─────────
// Word charts are drawn on a canvas and placed in the document as pictures.
const chartImage = (height: number, draw: (g: CanvasRenderingContext2D) => void) => {
  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = height;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, 1200, height);
  g.font = '24px Arial';
  g.textBaseline = 'middle';
  draw(g);
  const data = Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]), (c) => c.charCodeAt(0));
  return new Paragraph({
    children: [new ImageRun({ type: 'png', data, transformation: { width: 600, height: height / 2 } })],
  });
};

type Group = { name: string; items: Row[]; openingValue: number; closingValue: number; closingCostValue: number };

const barChart = (groups: Group[]) => {
  const top = [...groups].sort((a, b) => b.closingValue - a.closingValue).slice(0, 8);
  const max = Math.max(1, ...top.flatMap((x) => [x.openingValue, x.closingValue]));
  return chartImage(60 + top.length * 70, (g) => {
    ['Opening', 'Closing'].forEach((label, i) => {
      g.fillStyle = COLORS[i];
      g.fillRect(300 + i * 180, 12, 22, 22);
      g.fillStyle = '#000';
      g.fillText(label, 330 + i * 180, 24);
    });
    top.forEach((x, i) => {
      const y = 55 + i * 70;
      g.fillStyle = '#000';
      g.fillText(x.name.slice(0, 20), 10, y + 30);
      [x.openingValue, x.closingValue].forEach((v, j) => {
        const width = (Math.max(v, 0) / max) * 650;
        g.fillStyle = COLORS[j];
        g.fillRect(300, y + j * 30, width, 26);
        g.fillStyle = '#000';
        g.fillText(pula(v), 310 + width, y + j * 30 + 14);
      });
    });
  });
};

const donutChart = (groups: Group[]) => {
  const data = slicesOf(groups.map((x) => ({ name: x.name, value: x.closingValue })));
  const total = data.reduce((t, d) => t + d.value, 0);
  return chartImage(380, (g) => {
    let angle = -Math.PI / 2;
    data.forEach((d, i) => {
      const next = angle + (d.value / total) * Math.PI * 2;
      g.strokeStyle = COLORS[i];
      g.lineWidth = 70;
      g.beginPath();
      g.arc(200, 190, 130, angle, next);
      g.stroke();
      angle = next;
      g.fillStyle = COLORS[i];
      g.fillRect(420, 60 + i * 42, 24, 24);
      g.fillStyle = '#000';
      g.fillText(`${d.name}: ${pula(d.value)} (${((d.value / total) * 100).toFixed(1)}%)`, 460, 72 + i * 42);
    });
  });
};

const wordTable = (widths: number[], header: string[], body: (string | number)[][]) => {
  const row = (cells: (string | number)[], isHeader = false) =>
    new TableRow({
      tableHeader: isHeader,
      cantSplit: true,
      children: cells.map((value, i) => new TableCell({
        width: { size: widths[i], type: WidthType.DXA },
        margins: { top: 60, bottom: 60, left: 60, right: 60 },
        children: [new Paragraph({ children: [new TextRun({ text: String(value), bold: isHeader, size: 16 })] })],
      })),
    });
  return new Table({
    columnWidths: widths,
    width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA },
    rows: [row(header, true), ...body.map((r) => row(r))],
  });
};

const heading = (text: string, newPage = false) =>
  new Paragraph({ text, heading: HeadingLevel.HEADING_1, pageBreakBefore: newPage });
const line = (text: string) => new Paragraph({ spacing: { before: 120, after: 120 }, children: [new TextRun(text)] });

const buildStockTakeDoc = (date: string, groups: Group[], isFiltered: boolean) => {
  const all = totalsOf(groups.flatMap((x) => x.items));
  const hasValue = all.closingValue > 0;

  return new Document({
    styles: {
      default: {
        document: { run: { font: 'Arial', size: 20 } },
        heading1: {
          run: { font: 'Arial', size: 28, bold: true, color: '0B5577' },
          paragraph: { spacing: { before: 240, after: 120 }, keepNext: true },
        },
      },
    },
    sections: [{
      properties: {
        page: {
          size: { width: 11906, height: 16838, orientation: PageOrientation.LANDSCAPE },
          margin: { top: 720, bottom: 720, left: 720, right: 720 },
        },
      },
      footers: {
        default: new Footer({
          children: [new Paragraph({
            alignment: AlignmentType.RIGHT,
            children: [new TextRun({ children: ['Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES] })],
          })],
        }),
      },
      children: [
        heading(`Stock take and valuation: ${date}${isFiltered ? ' (filtered items only)' : ''}`),
        line(`Printed ${new Date().toLocaleString('en-GB')}. Count date and time: ____________________`),
        wordTable(
          [5400, 3300, 3300, 3398],
          ['Category', 'Opening value', 'Closing value', 'Closing at cost'],
          [
            ...groups.map((x) => [x.name, pula(x.openingValue), pula(x.closingValue), pula(x.closingCostValue)]),
            ['TOTAL', pula(all.openingValue), pula(all.closingValue), pula(all.closingCostValue)],
          ],
        ),
        ...(hasValue
          ? [heading('Opening and closing value (top 8 categories)', true), barChart(groups),
             heading('Share of closing value', true), donutChart(groups)]
          : []),
        heading('Count sheets', true),
        line('Variance = Counted - System. Variance value = Variance x Cost. A minus figure means stock is missing.'),
        ...groups.flatMap((x) => [
          heading(x.name),
          wordTable(
            [500, 2400, 1400, 800, 900, 900, 800, 700, 700, 700, 900, 1100, 1100, 1000, 1498],
            ['#', 'Item', 'Code', 'Unit', 'Price', 'Cost', 'Opening', 'In', 'Sold', 'Adj', 'System', 'Written record', 'Counted', 'Variance', 'Remarks'],
            x.items.map((r) => [
              r.no, r.item, r.customCode || r.barcode, r.unit, r.price.toFixed(2), r.cost.toFixed(2),
              r.openingQty, r.stockIn, r.sold, r.adjusted, r.closingQty, '', '', '', '',
            ]),
          ),
        ]),
        heading('Reconciliation summary', true),
        wordTable(
          [9000, 6398],
          ['Check', 'Result'],
          [
            'Items counted', 'Items with a variance', 'Total shortage value at cost (BWP)',
            'Total surplus value at cost (BWP)', 'Sales in written book not entered in the system',
            'Deliveries received but not entered', 'Damaged or expired stock', 'Unexplained difference',
          ].map((label) => [label, '']),
        ),
        ...['Counted by', 'Checked by', 'Approved by (owner)'].map((who) =>
          line(`${who}: ______________________   Signature: ______________________   Date: ____________`)),
      ],
    }],
  });
};

// Blind count: no system quantities, movements, prices or values, so staff must count.
const buildBlindCountDoc = (date: string, groups: Group[]) =>
  new Document({
    styles: {
      default: {
        document: { run: { font: 'Arial', size: 20 } },
        heading1: {
          run: { font: 'Arial', size: 28, bold: true, color: '0B5577' },
          paragraph: { spacing: { before: 240, after: 120 }, keepNext: true },
        },
      },
    },
    sections: [{
      properties: {
        page: {
          size: { width: 11906, height: 16838, orientation: PageOrientation.LANDSCAPE },
          margin: { top: 720, bottom: 720, left: 720, right: 720 },
        },
      },
      footers: {
        default: new Footer({
          children: [new Paragraph({
            alignment: AlignmentType.RIGHT,
            children: [new TextRun({ children: ['Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES] })],
          })],
        }),
      },
      children: [
        heading(`Stock count sheet: ${date}`),
        line('Count what is physically there and write it in. Write 0 if there is none. Do not leave blanks.'),
        line('Count date and time: ____________________   Area or shelf: ____________________'),
        ...groups.flatMap((x) => {
          const items = x.items.filter((r) => !r.item.endsWith(' (deleted)'));
          if (!items.length) return [];
          return [
            heading(x.name),
            wordTable(
              [600, 4200, 2200, 1200, 1800, 1800, 3598],
              ['#', 'Item', 'Code', 'Unit', 'First count', 'Recount', 'Remarks'],
              items.map((r) => [r.no, r.item, r.customCode || r.barcode, r.unit, '', '', '']),
            ),
          ];
        }),
        ...['Counted by', 'Received by'].map((who) =>
          line(`${who}: ______________________   Signature: ______________________   Date: ____________`)),
      ],
    }],
  });

const StockValuation: React.FC = () => {
  const [date, setDate] = useState(today());
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [minPrice, setMinPrice] = useState('');
  const [maxPrice, setMaxPrice] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setRows([]);
    fetch(`${import.meta.env.VITE_CATEGORIES_SERVICE_URL}api/stock-valuation?date=${date}`, {
      signal: controller.signal,
      headers: { authorization: `Bearer ${localStorage.getItem('token')}` },
    })
      .then((res) => {
        if (!res.ok) throw new Error();
        return res.json();
      })
      .then((data) => { setRows(data.rows.map((r: Row, i: number) => ({ ...r, no: i + 1 }))); setLoading(false); })
      .catch((err) => {
        if (err.name === 'AbortError') return;
        setError('The report could not load. Check your connection and pick the date again.');
        setLoading(false);
      });
    return () => controller.abort();
  }, [date]);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rows.filter((r) =>
      (!term || [r.item, r.category, r.barcode, r.customCode, r.categoryCode]
        .some((v) => String(v || '').toLowerCase().includes(term))) &&
      (minPrice === '' || r.price >= Number(minPrice)) &&
      (maxPrice === '' || r.price <= Number(maxPrice)));
  }, [rows, search, minPrice, maxPrice]);
  const isFiltered = Boolean(search.trim() || minPrice || maxPrice);

  useEffect(() => { setPage(1); }, [date, search, minPrice, maxPrice, pageSize]);

  const groupBy = (list: Row[]) => {
    const map = new Map<string, Row[]>();
    list.forEach((r) => map.set(r.category, [...(map.get(r.category) || []), r]));
    return Array.from(map, ([name, items]) => ({ name, items, ...totalsOf(items) }));
  };
  const allGroups = groupBy(rows);
  const groups = groupBy(filtered);
  const grand = totalsOf(rows);
  const shown = totalsOf(filtered);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, totalPages);
  const start = (current - 1) * pageSize;
  const pageGroups = groupBy(filtered.slice(start, start + pageSize));

  const summary = () => [
    ['Category', 'Opening value', 'Closing value', 'Closing value at cost'],
    ...groups.map((g) => [g.name, g.openingValue, g.closingValue, g.closingCostValue]),
    [isFiltered ? 'Total of filtered items' : 'Total of all stock', shown.openingValue, shown.closingValue, shown.closingCostValue],
  ];
  const detail = () => [
    COLUMNS.map(([, label]) => label),
    ...filtered.map((r) => COLUMNS.map(([key]) => r[key])),
  ];

  const downloadCsv = () => {
    const lines = [[`Stock valuation for ${date}${isFiltered ? ' (filtered)' : ''}`], [], ...detail(), [], ...summary()];
    const text = lines.map((line) => line.map(csvCell).join(',')).join('\r\n');
    save(new Blob(['\uFEFF' + text], { type: 'text/csv;charset=utf-8' }), `stock-valuation-${date}${isFiltered ? '-filtered' : ''}.csv`);
  };

  const downloadExcel = () => {
    const book = XLSX.utils.book_new();
    const sheet1 = XLSX.utils.aoa_to_sheet(summary());
    sheet1['!cols'] = [{ wch: 28 }, { wch: 18 }, { wch: 18 }, { wch: 22 }];
    const sheet2 = XLSX.utils.aoa_to_sheet(detail());
    sheet2['!cols'] = COLUMNS.map((_, i) => ({ wch: i === 0 ? 6 : i < 3 ? 26 : 16 }));
    XLSX.utils.book_append_sheet(book, sheet1, 'Summary');
    XLSX.utils.book_append_sheet(book, sheet2, 'Items');
    XLSX.writeFile(book, `stock-valuation-${date}${isFiltered ? '-filtered' : ''}.xlsx`);
  };

  const downloadWord = async (blind = false) => {
    try {
      const doc = blind ? buildBlindCountDoc(date, groups) : buildStockTakeDoc(date, groups, isFiltered);
      const blob = await Packer.toBlob(doc);
      save(blob, `${blind ? 'blind-count' : 'stock-take'}-${date}${isFiltered ? '-filtered' : ''}.docx`);
    } catch (err) {
      console.error('Word export failed:', err);
      setError('The Word document could not be created. Please try again.');
    }
  };

  const disabled = loading || filtered.length === 0;

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1>Stock valuation</h1>
        <div className={styles.controls}>
          <input type="date" aria-label="Report date" value={date} max={today()}
            onChange={(e) => e.target.value && setDate(e.target.value)} />
          <button onClick={downloadCsv} disabled={disabled}>Download CSV</button>
          <button onClick={downloadExcel} disabled={disabled}>Download Excel</button>
          <button onClick={() => downloadWord()} disabled={disabled}>Download Word</button>
          <button onClick={() => downloadWord(true)} disabled={disabled}>Blind count sheet</button>
        </div>
      </header>

      {loading && <p>Loading stock…</p>}
      {error && <p className={styles.error}>{error}</p>}
      {!loading && !error && rows.length === 0 && <p>No stock for this date.</p>}

      {rows.length > 0 && (
        <>
          <dl className={styles.totals}>
            <div><dt>Opening stock</dt><dd>{pula(grand.openingValue)}</dd></div>
            <div><dt>{date === today() ? 'Stock now' : 'End of day'}</dt><dd>{pula(grand.closingValue)}</dd></div>
            <div><dt>At cost</dt><dd>{pula(grand.closingCostValue)}</dd></div>
          </dl>

          <div className={styles.charts}>
            <Donut title="Value by category" data={slicesOf(allGroups.map((g) => ({ name: g.name, value: g.closingValue })))} />
            <Donut title="Most valuable items" data={slicesOf(rows.map((r) => ({ name: r.item, value: r.closingValue })))} />
          </div>

          <div className={styles.filters}>
            <input type="search" className={styles.search} placeholder="Search name, category, barcode or code"
              aria-label="Search items" value={search} onChange={(e) => setSearch(e.target.value)} />
            <input type="number" min="0" step="0.01" placeholder="Min price" aria-label="Minimum selling price"
              value={minPrice} onChange={(e) => setMinPrice(e.target.value)} />
            <input type="number" min="0" step="0.01" placeholder="Max price" aria-label="Maximum selling price"
              value={maxPrice} onChange={(e) => setMaxPrice(e.target.value)} />
            {isFiltered && (
              <button onClick={() => { setSearch(''); setMinPrice(''); setMaxPrice(''); }}>Clear filters</button>
            )}
          </div>
          <p>
            {filtered.length} of {rows.length} items
            {isFiltered && `, ${pula(shown.openingValue)} opening, ${pula(shown.closingValue)} closing`}
          </p>

          {pageGroups.map((g) => {
            const whole = groups.find((x) => x.name === g.name)!;
            return (
            <section key={g.name}>
              <h2>{g.name}<span>{pula(whole.openingValue)} opening, {pula(whole.closingValue)} closing</span></h2>
              <div className={styles.scroll}>
                <table>
                  <thead>
                    <tr>{TABLE_COLUMNS.map(([key, label]) => <th key={key}>{label}</th>)}</tr>
                  </thead>
                  <tbody>
                    {g.items.map((r) => (
                      <tr key={r.no}>
                        {TABLE_COLUMNS.map(([key]) => (
                          <td key={key}>
                            {/price|cost|Value/.test(key) ? pula(Number(r[key])) : r[key]}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
            );
          })}

          <nav className={styles.pager} aria-label="Pages">
            <button onClick={() => setPage(1)} disabled={current === 1}>First</button>
            <button onClick={() => setPage(current - 1)} disabled={current === 1}>Previous</button>
            <span>Page {current} of {totalPages}</span>
            <button onClick={() => setPage(current + 1)} disabled={current === totalPages}>Next</button>
            <button onClick={() => setPage(totalPages)} disabled={current === totalPages}>Last</button>
            <label>
              Rows per page{' '}
              <select value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
                {[10, 25, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
          </nav>
        </>
      )}
    </div>
  );
};

export default StockValuation;