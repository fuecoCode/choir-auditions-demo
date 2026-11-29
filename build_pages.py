"""Generate the fake-data GitHub Pages preview under docs/."""
import json
from hashlib import sha256
from pathlib import Path

from server import CODE_ALPHABET, ITEMS, NOTES, parse_roster

root = Path(__file__).resolve().parent
public = root / 'public'
docs = root / 'docs'
docs.mkdir(exist_ok=True)
(docs / '.nojekyll').touch()

applicants = [
    {'id': number, 'name': name, 'answers': json.loads(answers)}
    for number, name, answers in parse_roster((root / 'demo.csv').read_text(encoding='utf-8'))
]
reviews = {
    f'{applicant}:{judge}': {'scores': scores, 'notes': ['C3', 'G4', 'Tenor 1', '展示評語', ''],
                            'updated': '2026-11-27 12:00:00'}
    for applicant, entries in [
        (1, [[6, 8, 6, 9, 8], [7, 8, 6, 9, 8], [8, 8, 6, 9, 8]]),
        (2, [[9, 6, 6, 7, 6]] * 3),
        (3, [[8, 9, 9, 7, 8]]),
    ]
    for judge, scores in enumerate(entries, start=1)
}
codes = {person['id']: 'ABCDEFGHJKLMNPQ' + CODE_ALPHABET[i]
         for i, person in enumerate(applicants)}
seed = {'items': ITEMS, 'notes': NOTES, 'applicants': applicants, 'state': {
    'codes': codes,
    'judges': {}, 'reviews': reviews, 'photos': {},
    'queues': {'interview': {'current': 1, 'next': 2}, 'audition': {'current': 3, 'next': 4}},
}}
adapter = (root / 'pages/demo-api.js').read_text(encoding='utf-8')
(docs / 'demo-api.js').write_text(
    'window.choirDemo = ' + json.dumps(seed, ensure_ascii=False) + ';\n' + adapter, encoding='utf-8')

for filename in ('index.html', 'queue.html', 'applicant.html', 'app.js', 'queue.js', 'applicant.js', 'style.css'):
    content = (public / filename).read_text(encoding='utf-8')
    if filename.endswith('.html'):
        content = content.replace('href="/style.css"', 'href="style.css"')
        content = content.replace('  <script src="/', '  <script src="demo-api.js" defer></script>\n  <script src="')
        content = content.replace('</header>', '''</header>
  <div class="bar muted">
    <span>公開展示 · 僅限假資料 · 管理密碼 demo · 操作記錄儲存在此瀏覽器</span>
    <a href="applicant.html">應試者問卷查閱</a>
  </div>''')
    if filename == 'applicant.html':
        example = codes[applicants[0]['id']]
        example = '-'.join(example[i:i+4] for i in range(0, len(example), 4))
        content = content.replace('<h1>我的問卷回覆</h1>',
                                  f'<h1>我的問卷回覆</h1>\n    <p>測試驗證碼 <strong>{example}</strong></p>')
    if filename.endswith('.js'):
        content = content.replace("fetch('/api/", "demoFetch('/api/")
    if filename == 'app.js':
        content = content.replace("href: '/queue'", "href: 'queue.html'")
        content = content.replace("href: '/applicant'", "href: 'applicant.html'")
        content = content.replace('config.staticDemo ? null : applicantCodeControls(applicants)',
                                  'applicantCodeControls(applicants)')
        content = content.replace("new URL('/queue', location.origin)", "new URL('queue.html', location.href)")
        content = content.replace("panel(importer),", "config.staticDemo ? null : panel(importer),")
        content = content.replace("panel(devices)", "config.staticDemo ? null : panel(devices)")
    (docs / filename).write_text(content, encoding='utf-8')

assets = {name: sha256((docs / name).read_bytes()).hexdigest()[:12]
          for name in ('demo-api.js', 'app.js', 'queue.js', 'applicant.js', 'style.css')}
for page in ('index.html', 'queue.html', 'applicant.html'):
    path = docs / page
    html = path.read_text(encoding='utf-8')
    for name, revision in assets.items():
        html = html.replace(f'"{name}"', f'"{name}?v={revision}"')
    path.write_text(html, encoding='utf-8')
