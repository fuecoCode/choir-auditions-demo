const fs = require('node:fs');
const assert = require('node:assert/strict');
const source = fs.readFileSync(__dirname + '/../public/app.js', 'utf8');
const config = { event: { name: '春季甄選（示範資料）' }, items: ['音準', '音色', '音感', '視譜', '節奏感'], max: 10 };
const number = id => String(id).padStart(2, '0');
const [report, tableReport, admissionsReport] = new Function('config', 'number', source.slice(source.indexOf('function scoresForResults('),
  source.indexOf('async function downloadReport(')) + 'return [resultsReport, tableReport, admissionsReport];')(config, number);
const judges = [1, 2].map(id => ({ id, stage: 'audition' }));
const applicants = ['小禾', '阿澄', '小川', '若晴', '立安', '海棠'].map((name, i) => ({
  name, id: i + 1, goldenCount: i === 0 ? 1 : 0, supplement: '私人補充',
  reviews: judges.slice(0, i === 5 ? 0 : i === 4 ? 1 : 2).map(({ id }) => ({
    judge: id, scores: [9 - i, 9, 8, 10 - id, 9], golden: !i && id === 1,
    notes: ['C3', 'G4', 'Tenor 2', 'Bass 1', id === 1 ? '音色溫暖，樂句收尾自然。' : '節奏穩定，可再加強換氣。', '私人備註'],
  })),
}));
const data = { applicants, judges, admissions: { 1: 'Tenor 2', 2: 'Bass 1' }, interviewNotes: ['面談私密'] };
const options = { judges: new Set(), highest: false, lowest: false };
const html = report(data, options);
assert.doesNotMatch(html, /私人|面談私密/);
assert.match(html, /43[.]50/);
assert.match(html, /尚無評分/);
assert.doesNotMatch(html, /錄取|admissions/);
const list = tableReport('最終錄取名單', ['報名編號', '稱呼', '第一順位', '第二順位'],
  [['01', '小禾', 'Tenor 2', 'Bass 1'], ['02', '阿澄', 'Bass 1', '—']]);
assert.match(list, /阿澄/);
assert.match(list, /<table class="records">/);
assert.match(html, /<table class="ranking">/);
assert.doesNotMatch(list, /音色溫暖|Golden|總評|小川/);
if (process.argv[3]) fs.writeFileSync(process.argv[3], list);
const notes = tableReport('面談紀錄', ['場次', '編號', '稱呼', '面談內容'], [['示範', '01', '甲', '<script>']]);
assert.match(notes, /私人紀錄/);
assert.match(notes, /&lt;script&gt;/);
const detailed = tableReport('考官明細', Array(13).fill('評分'), [Array(13).fill(0)]);
assert.match(detailed, /<dd>0<\/dd>/);
assert.match(html, /音色溫暖/);
if (process.argv[2]) fs.writeFileSync(process.argv[2], html);
applicants[0].reviews[0].notes[4] = '<script>alert(1)</script>';
applicants[1].reviews = applicants[0].reviews;
const filtered = report(data, { ...options, judges: new Set([2]) });
assert.doesNotMatch(filtered, /<script>|私人/);
assert.match(filtered, /&lt;script&gt;/);
assert.equal(filtered.match(/<tr><td>1<\/td>/g).length, 2);
assert.match(filtered, /44[.]00/);

const admissionHtml = admissionsReport(
  [['01', '小禾', 'xiaohe@example.com', 'Tenor 2', 'Bass 1'], ['04', '若晴', 'ruoqing@example.com', 'Soprano 1', '—']],
  [['02', '阿澄', 'acheng@example.com'], ['03', '<script>', '—']],
);
assert.match(admissionHtml, /錄取者/);
assert.match(admissionHtml, /沒錄取者/);
assert.match(admissionHtml, /xiaohe@example\.com, ruoqing@example\.com/);
assert.match(admissionHtml, /<code>acheng@example\.com<\/code>/);
assert.match(admissionHtml, /&lt;script&gt;/);
assert.doesNotMatch(admissionHtml, /<script>/);
const emptyAdmittedHtml = admissionsReport([], [['01', '小禾', 'xiaohe@example.com']]);
assert.match(emptyAdmittedHtml, /目前沒有錄取者/);
const emptyUnadmittedHtml = admissionsReport([['01', '小禾', 'xiaohe@example.com', 'Tenor 2', '—']], []);
assert.match(emptyUnadmittedHtml, /目前沒有沒錄取者/);
assert.match(source, /function saveReportPdf\(/);
assert.match(source, /\['CSV', 'HTML', 'PDF'\]/);

const personalReport = new Function('config', 'number', source.slice(source.indexOf('function personalReport('),
  source.indexOf('function showRoster(')) + 'return personalReport;')({
    ...config, notes: ['最低音', '最高音', '聲部第一順位', '聲部第二順位', '總評', '備註'],
  }, number);
const owner = { id: 1, name: '考官甲', stage: 'audition', goldenApplicant: 2 };
const roster = applicants.map(({ id, name }) => ({ id, name }));
assert.deepEqual(personalReport({ ...owner, goldenApplicant: null }, roster).rows, []);
roster[0].review = { scores: [9, 8, 9, 10, 9],
  notes: ['C3', 'G4', 'Tenor 2', 'Bass 1', '音色溫暖，樂句收尾自然。', '私人備註'], updated: '2026-12-23 01:02:03' };
const personal = personalReport(owner, roster);
assert.equal(personal.rows.length, 2);
for (const row of personal.rows) assert.equal(row.length, personal.headers.length);
assert.deepEqual(personal.rows[0], [config.event.name, '01', '小禾', '01', '考官甲',
  9, 8, 9, 10, 9, 45, '', 'C3', 'G4', 'Tenor 2', 'Bass 1', '音色溫暖，樂句收尾自然。', '私人備註', roster[0].review.updated]);
assert.equal(personal.rows[1][personal.headers.indexOf('Golden')], '是');
assert.equal(personal.rows[1][personal.headers.indexOf('合計')], '');
roster[0].review = { note: '面談內容測試', updated: '2026-12-23 01:03:00' };
assert.deepEqual(personalReport({ ...owner, stage: 'interview' }, roster).rows,
  [[config.event.name, '01', '小禾', '01', '考官甲', '面談內容測試', roster[0].review.updated]]);

const [STAFF_CLEFS, parseStaffPitch, formatStaffPitch] = new Function(
  source.slice(source.indexOf('const STAFF_LETTERS ='), source.indexOf('const voiceKey =')) +
  'return [STAFF_CLEFS, parseStaffPitch, formatStaffPitch];',
)();
assert.equal(formatStaffPitch(STAFF_CLEFS.bass.bottomLine), 'G2');
assert.equal(formatStaffPitch(STAFF_CLEFS.bass.middleLine), 'D3');
assert.equal(formatStaffPitch(STAFF_CLEFS.bass.topLine), 'A3');
assert.equal(formatStaffPitch(STAFF_CLEFS.treble.bottomLine), 'E4');
assert.equal(formatStaffPitch(STAFF_CLEFS.treble.middleLine), 'B4');
assert.equal(formatStaffPitch(STAFF_CLEFS.treble.topLine), 'F5');
assert.deepEqual(parseStaffPitch('C4'), { step: 28, accidental: '' });
assert.deepEqual(parseStaffPitch('f♯3'), { step: 24, accidental: '#' });
assert.deepEqual(parseStaffPitch('D♭5'), { step: 36, accidental: 'b' });
assert.equal(parseStaffPitch('B0'), null);
assert.equal(parseStaffPitch('C2 (氣音)'), null);
assert.equal(formatStaffPitch(24, '#', false), 'F#3');
assert.equal(formatStaffPitch(24, '#', true), 'F♯3');
assert.equal(formatStaffPitch(36, 'b', false), 'Db5');
assert.equal(formatStaffPitch(36, 'b', true), 'D♭5');
