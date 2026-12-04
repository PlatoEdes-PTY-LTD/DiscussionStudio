// Tests text boxes (multiline) and pictures as shapes: toolbar, file picker, drop, paste,
// resize, API checks, unsafe sources, copy/paste, panel and exports.
// Usage: node media.test.js <url or path of discussion-studio.html>
const { chromium } = require('playwright');
const path = require('path');
const assert = (c, m) => { if (!c) { throw new Error('FAIL: ' + m); } console.log('ok  ' + m); };

(async () => {
  let browser;
  try { browser = await chromium.launch(); }
  catch (e) { browser = await chromium.launch({ channel: 'chrome' }); }
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => { errors.push('dialog: ' + d.message()); d.dismiss(); });
  await page.goto(/^https?:/.test(process.argv[2]) ? process.argv[2] : 'file://' + path.resolve(process.argv[2]));
  await page.waitForFunction(() => window.DiagramAPI);
  await page.evaluate(() => DiagramAPI.resetAll());
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  const state = () => page.evaluate(() => DiagramAPI.getState());

  // a PNG made in the page: w × h, red left half, blue right half
  const makePng = (w, h) => page.evaluate(([w, h]) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d'); x.fillStyle = '#D93A2B'; x.fillRect(0, 0, w / 2, h); x.fillStyle = '#1D6CE0'; x.fillRect(w / 2, 0, w / 2, h);
    return c.toDataURL('image/png');
  }, [w, h]);
  const pngBuffer = async (w, h) => Buffer.from((await makePng(w, h)).split(',')[1], 'base64');

  // ---- text box from the toolbar: the editor opens, Enter makes a new line, Ctrl/Cmd+Enter saves
  await page.click('.add-text');
  const area = page.locator('textarea.text-dialog-area');
  assert(await area.isVisible(), 'Text button opens a multiline editor');
  await area.type('First line');
  await page.keyboard.press('Enter');
  await area.type('Second line');
  assert(await area.isVisible(), 'Enter keeps the editor open');
  await page.keyboard.press(mod + '+Enter');
  assert(!(await area.isVisible()), 'Ctrl/Cmd+Enter saves and closes');
  let st = await state();
  const text = st.shapes.find(s => s.type === 'text');
  assert(text && text.label === 'First line\nSecond line', 'text box keeps both lines');
  assert(text.fill === 'none', 'text box has no fill by default');
  const lineCount = await page.evaluate(id => {
    const el = document.querySelector('.shape-group[data-id="' + id + '"] .text-label');
    return { ws: getComputedStyle(el).whiteSpace, h: el.scrollHeight, lh: parseFloat(getComputedStyle(el).lineHeight) };
  }, text.id);
  assert(lineCount.ws === 'pre-wrap' && lineCount.h >= lineCount.lh * 2, 'canvas shows the text on several lines');

  // panel: a textarea for the text and a "No fill" swatch
  assert(await page.locator('.panel h3', { hasText: 'Text box' }).isVisible(), 'panel title is Text box');
  await page.fill('textarea.panel-text', 'A\nB\nC');
  assert((await state()).shapes.find(s => s.id === text.id).label === 'A\nB\nC', 'panel textarea edits the text');
  await page.locator('.panel .swatch').nth(2).click();
  assert((await state()).shapes.find(s => s.id === text.id).fill !== 'none', 'a fill can be chosen');
  await page.click('.panel .swatch.no-fill');
  assert((await state()).shapes.find(s => s.id === text.id).fill === 'none', 'No fill clears it');

  // double-click opens the multiline editor again
  await page.dblclick('.shape-group[data-id="' + text.id + '"] .text-label', { force: true });
  assert(await area.isVisible() && (await area.inputValue()) === 'A\nB\nC', 'double-click edits the text box');
  await page.keyboard.press('Escape');

  // ---- picture from the file picker: the size follows the picture's proportions
  await page.setInputFiles('input[type=file][accept^="image/"]', { name: 'wide.png', mimeType: 'image/png', buffer: await pngBuffer(400, 200) });
  await page.waitForFunction(() => DiagramAPI.getState().shapes.some(s => s.type === 'image'));
  st = await state();
  const pic = st.shapes.find(s => s.type === 'image');
  assert(/^data:image\/png;base64,/.test(pic.src), 'picture is stored as a PNG data URL');
  assert(pic.label === 'wide', 'picture is named after the file');
  assert(pic.w === 320 && pic.h === 160, 'picture fits 320 wide and keeps 2:1 (' + pic.w + 'x' + pic.h + ')');
  assert(await page.locator('.shape-group[data-id="' + pic.id + '"] image').count() === 1, 'picture is drawn on the canvas');
  assert(await page.locator('.panel h3', { hasText: 'Picture' }).isVisible() && await page.locator('.replace-picture').isVisible(), 'panel shows Picture with Replace');

  // a big picture is scaled down to 1600 px when inserted
  await page.setInputFiles('input[type=file][accept^="image/"]', { name: 'big.png', mimeType: 'image/png', buffer: await pngBuffer(3200, 1000) });
  await page.waitForFunction(() => DiagramAPI.getState().shapes.filter(s => s.type === 'image').length === 2);
  const big = (await state()).shapes.filter(s => s.type === 'image')[1];
  const dims = await page.evaluate(src => new Promise(r => { const i = new Image(); i.onload = () => r([i.naturalWidth, i.naturalHeight]); i.src = src; }), big.src);
  assert(dims[0] === 1600 && dims[1] === 500, 'big picture is stored at 1600 × 500 (' + dims.join(' × ') + ')');

  // a file that is not a picture is refused with a message
  await page.setInputFiles('input[type=file][accept^="image/"]', { name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  await page.waitForSelector('.collab-toast.error');
  assert((await state()).shapes.filter(s => s.type === 'image').length === 2, 'a text file is not inserted');
  await page.click('.collab-toast button');

  // size limits: a file over 10 MB is refused before it is read, and so is a picture over 40 megapixels
  await page.setInputFiles('input[type=file][accept^="image/"]', { name: 'huge.png', mimeType: 'image/png', buffer: Buffer.alloc(11 * 1024 * 1024) });
  await page.waitForSelector('.collab-toast.error');
  assert(/limit is 10 MB/.test(await page.textContent('.collab-toast')), 'a file over 10 MB is refused with its size');
  await page.click('.collab-toast button');
  await page.setInputFiles('input[type=file][accept^="image/"]', { name: 'wide.svg', mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10000" height="5000"><rect width="10000" height="5000" fill="red"/></svg>') });
  await page.waitForSelector('.collab-toast.error');
  assert(/megapixels/.test(await page.textContent('.collab-toast')), 'a picture over 40 megapixels is refused');
  await page.click('.collab-toast button');
  assert((await state()).shapes.filter(s => s.type === 'image').length === 2, 'refused pictures are not inserted');

  // ---- drop an image file on the canvas: it lands where it was dropped
  const dropDataUrl = await makePng(100, 100);
  await page.evaluate(async (url) => {
    const blob = await (await fetch(url)).blob();
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'dropped.png', { type: 'image/png' }));
    const svg = document.querySelector('svg.board');
    svg.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 700, clientY: 600 }));
    svg.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 700, clientY: 600 }));
  }, dropDataUrl);
  await page.waitForFunction(() => DiagramAPI.getState().shapes.some(s => s.label === 'dropped'));
  const dropped = (await state()).shapes.find(s => s.label === 'dropped');
  const dropWorld = await page.evaluate(() => {
    const svg = document.querySelector('svg.board'); const m = svg.querySelector('g').getScreenCTM().inverse();
    const p = svg.createSVGPoint(); p.x = 700; p.y = 600; const q = p.matrixTransform(m); return { x: q.x, y: q.y };
  });
  assert(Math.abs(dropped.x + dropped.w / 2 - dropWorld.x) < 2 && Math.abs(dropped.y + dropped.h / 2 - dropWorld.y) < 2, 'dropped picture is centred on the drop point');

  // ---- paste a picture from the system clipboard
  await page.evaluate(async (url) => {
    DiagramAPI.clearSelection();
    const blob = await (await fetch(url)).blob();
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'pasted.png', { type: 'image/png' }));
    window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, dropDataUrl);
  await page.waitForFunction(() => DiagramAPI.getState().shapes.some(s => s.label === 'pasted'));
  assert(true, 'pasting an image inserts a picture');

  // ---- a picture resizes like a shape and keeps its proportions on a corner
  // (the later pictures sit on top of it in the middle of the view: take them away first)
  await page.evaluate(keep => DiagramAPI.getState().shapes.filter(s => s.type === 'image' && s.id !== keep).forEach(s => DiagramAPI.removeShape(s.id)), pic.id);
  await page.evaluate(id => DiagramAPI.selectShape(id), pic.id);
  const se = page.locator('.shape-group[data-id="' + pic.id + '"] .resize-handle').nth(6);
  const box = await se.boundingBox();
  await page.mouse.move(box.x + 5, box.y + 5);
  await page.mouse.down();
  await page.mouse.move(box.x + 85, box.y + 15, { steps: 4 });
  await page.mouse.up();
  const resized = (await state()).shapes.find(s => s.id === pic.id);
  assert(resized.w > pic.w && Math.abs(resized.w / resized.h - 2) < 0.05, 'corner resize keeps 2:1 (' + resized.w + 'x' + resized.h + ')');

  // ---- pictures and text boxes connect like other shapes
  const conn = await page.evaluate(([a, b]) => DiagramAPI.connect(a, b, { label: 'shows' }), [pic.id, text.id]);
  assert(/^conn_/.test(conn) && await page.locator('.conn-group[data-id="' + conn + '"] .conn-path').count() === 1, 'a picture connects to a text box');

  // ---- copy and paste keep the picture
  await page.evaluate(id => DiagramAPI.selectShape(id), pic.id);
  await page.keyboard.press(mod + '+c');
  await page.keyboard.press(mod + '+v');
  st = await state();
  const copies = st.shapes.filter(s => s.type === 'image' && s.src === pic.src);
  assert(copies.length === 2, 'pasted copy keeps the picture');

  // ---- agent API
  const apiText = await page.evaluate(() => DiagramAPI.addShape('text', { label: 'one\ntwo', x: 40, y: 500 }));
  assert((await state()).shapes.find(s => s.id === apiText).label === 'one\ntwo', 'addShape("text") keeps lines');
  const apiPic = await page.evaluate(src => DiagramAPI.addShape('image', { src, x: 300, y: 500, label: 'logo' }), dropDataUrl);
  assert((await state()).shapes.find(s => s.id === apiPic).src === dropDataUrl, 'addShape("image") with a data URL');
  const bad = await page.evaluate(() => {
    const out = [];
    for (const src of [undefined, 'data:image/png;base64,' + 'A'.repeat(2000000), 'https://example.com/a.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'javascript:alert(1)']) {
      try { DiagramAPI.addShape('image', { src }); out.push('accepted ' + src); } catch (e) { out.push(/data URL/.test(e.message) ? 'ok' : e.message); }
    }
    return out;
  });
  assert(bad.every(x => x === 'ok'), 'addShape("image") refuses missing, too large, remote, SVG and script sources: ' + bad.join(', '));
  const desc = await page.evaluate(() => DiagramAPI.describe());
  assert(desc.shapes.some(s => s.type === 'image') && !JSON.stringify(desc).includes('base64'), 'describe() lists pictures without their data');
  const tools = await page.evaluate(() => DiagramAPI.tools.find(t => t.name === 'add_shape').inputSchema);
  assert(tools.properties.type.enum.includes('text') && tools.properties.type.enum.includes('image') && tools.properties.src, 'add_shape tool offers text, image and src');

  // ---- an unsafe source in a loaded file is never drawn
  await page.evaluate(() => DiagramAPI.loadState({ shapes: [
    { id: 'shape_1', type: 'image', x: 40, y: 40, w: 100, h: 80, label: 'remote', src: 'https://example.com/track.png' },
  ], connections: [] }));
  assert(await page.locator('.shape-group[data-id="shape_1"] image').count() === 0
    && await page.locator('.shape-group[data-id="shape_1"] .image-missing').count() === 1, 'remote picture source is not loaded');

  // ---- exports include pictures and text boxes
  await page.evaluate(src => {
    DiagramAPI.resetAll();
    const a = DiagramAPI.addShape('image', { src, x: 40, y: 40, w: 120, h: 120 });
    const b = DiagramAPI.addShape('text', { label: 'Line 1\nLine 2', x: 260, y: 60 });
    DiagramAPI.connect(a, b);
  }, dropDataUrl);
  for (const fn of ['exportPNG', 'exportPPTX']) {
    const dl = page.waitForEvent('download', { timeout: 15000 });
    await page.evaluate(f => DiagramAPI[f]('media-test'), fn);
    const file = await dl;
    assert(/media-test/.test(file.suggestedFilename()), fn + ' downloads ' + file.suggestedFilename());
    if (fn === 'exportPNG') {
      const buf = require('fs').readFileSync(await file.path());
      const red = await page.evaluate(async b64 => {
        const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
        const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const x = c.getContext('2d'); x.drawImage(img, 0, 0);
        const d = x.getImageData(0, 0, c.width, c.height).data; let n = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 80 && d[i + 2] < 80) n++;
        return n;
      }, buf.toString('base64'));
      assert(red > 1000, 'PNG export draws the picture (' + red + ' red pixels)');
    } else {
      const buf = require('fs').readFileSync(await file.path()).toString('latin1');
      assert(/ppt\/media\/image/.test(buf), 'PowerPoint export embeds the picture');
    }
  }

  assert(errors.length === 0, 'no page errors ' + errors.join('; '));
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'media.png') });
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
