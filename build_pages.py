"""Generate the fake-data GitHub Pages preview under docs/."""
import json
from hashlib import sha256
from pathlib import Path

from server import ITEMS, NOTES, parse_roster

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
seed = {'items': ITEMS, 'notes': NOTES, 'applicants': applicants, 'state': {
    'judges': {}, 'reviews': reviews, 'photos': {},
    'queues': {'interview': {'current': 1, 'next': 2}, 'audition': {'current': 3, 'next': 4}},
}}
adapter = (root / 'pages/demo-api.js').read_text(encoding='utf-8')
(docs / 'demo-api.js').write_text(
    'window.choirDemo = ' + json.dumps(seed, ensure_ascii=False) + ';\n' + adapter, encoding='utf-8')

for filename in ('index.html', 'staff.html', 'queue.html', 'applicant.html', 'app.js', 'queue.js', 'applicant.js', 'style.css'):
    content = (public / filename).read_text(encoding='utf-8')
    if filename.endswith('.html'):
        for path, target in {'/': 'index.html', '/staff': 'staff.html', '/queue': 'queue.html',
                             '/applicant/': 'applicant/', '/applicant/queue/': 'applicant/queue/',
                             '/style.css': 'style.css'}.items():
            content = content.replace(f'href="{path}"', f'href="{target}"')
        content = content.replace('  <script src="/', '  <script src="demo-api.js" defer></script>\n  <script src="')
        demo_note = '公開展示 · 僅限假資料'
        if filename == 'staff.html':
            demo_note += ' · 工作人員與面試官密碼 demo · 操作記錄儲存在此瀏覽器'
        content = content.replace('</header>', f'</header>\n  <div class="bar muted">{demo_note}</div>')
    if filename == 'applicant.html':
        example = applicants[0]
        content = content.replace('<h2>我的問卷回覆</h2>',
                                  f'<h2>我的問卷回覆</h2>\n        <p>假資料範例 <strong>{example["id"]:02d} · {example["name"]}</strong></p>')
    if filename.endswith('.js'):
        content = content.replace("fetch('/api/", "demoFetch('/api/")
    if filename == 'app.js':
        content = content.replace("href: '/queue'", "href: 'queue.html'")
        content = content.replace("new URL('/queue', location.origin)", "new URL('queue.html', location.href)")
    (docs / filename).write_text(content, encoding='utf-8')

assets = {name: sha256((docs / name).read_bytes()).hexdigest()[:12]
          for name in ('demo-api.js', 'app.js', 'queue.js', 'applicant.js', 'style.css')}
for page in ('index.html', 'staff.html', 'queue.html', 'applicant.html'):
    path = docs / page
    html = path.read_text(encoding='utf-8')
    for name, revision in assets.items():
        html = html.replace(f'"{name}"', f'"{name}?v={revision}"')
    path.write_text(html, encoding='utf-8')

applicant_page = docs / 'applicant'
applicant_page.mkdir(exist_ok=True)
applicant_html = (docs / 'applicant.html').read_text(encoding='utf-8')
(applicant_page / 'index.html').write_text(
    applicant_html.replace('<head>', '<head>\n  <base href="../">', 1), encoding='utf-8')
applicant_queue = applicant_page / 'queue'
applicant_queue.mkdir(exist_ok=True)
queue_html = (docs / 'queue.html').read_text(encoding='utf-8')
(applicant_queue / 'index.html').write_text(
    queue_html.replace('<head>', '<head>\n  <base href="../../">', 1), encoding='utf-8')
