import argparse
import base64
import binascii
import csv
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import unicodedata
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ITEMS = ['音準', '音色', '音感', '視譜', '節奏感']
NOTES = ['最低音', '最高音', '聲部', '總評', '備註']
MAX_PHOTO_BYTES = 2_000_000
QUEUE_STAGES = ('interview', 'audition')
CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
CODE_LENGTH = 6
CODE_WINDOW_SECONDS = 60
CODE_ATTEMPTS_PER_IP = 15
CODE_ATTEMPTS_TOTAL = 300
ASSETS = {'/': ('index.html', 'text/html'), '/app.js': ('app.js', 'text/javascript'),
          '/queue': ('queue.html', 'text/html'), '/queue.js': ('queue.js', 'text/javascript'),
          '/applicant': ('applicant.html', 'text/html'), '/applicant.js': ('applicant.js', 'text/javascript'),
          '/style.css': ('style.css', 'text/css')}


def normalize(label):
    return re.sub(r'\s+', '', unicodedata.normalize('NFKC', label)).strip(':').lower()


def parse_roster(source):
    rows = csv.reader(io.StringIO(source.removeprefix('\ufeff'), newline=''), strict=True)
    headers = [value.strip() for value in next(rows, [])]
    keys = [normalize(value) for value in headers]
    if not headers or any(not key for key in keys) or len(set(keys)) != len(keys):
        raise ValueError('CSV 標題有空白欄位或重複名稱。')
    id_keys = {'受試編號', '編號', '報名編號'}
    name_keys = {'稱呼(姓名/暱稱)', '稱呼', '姓名', '姓名(稱謂)', '姓名/暱稱', '暱稱'}
    number = next((i for i, key in enumerate(keys) if key in id_keys), None)
    name = next((i for i, key in enumerate(keys) if key in name_keys), None)
    if number is None or name is None:
        raise ValueError('CSV 需要「受試編號」及「稱呼（姓名/暱稱）」欄位。')
    applicants = {}
    for line, row in enumerate(rows, start=2):
        if not any(value.strip() for value in row):
            continue
        if len(row) != len(headers):
            raise ValueError(f'第 {line} 筆資料的欄位數與標題不符。')
        applicant_id, display_name = row[number].strip(), row[name].strip()
        if not re.fullmatch(r'[0-9]{1,9}', applicant_id) or not int(applicant_id) or not display_name:
            raise ValueError(f'第 {line} 筆需要正整數編號及姓名。')
        applicant_id = int(applicant_id)
        if applicant_id in applicants:
            raise ValueError(f'受試編號 {applicant_id} 重複。')
        answers = [[header, value.strip()] for i, (header, value) in enumerate(zip(headers, row))
                   if i not in (number, name)]
        applicants[applicant_id] = (applicant_id, display_name, json.dumps(answers, ensure_ascii=False))
    if not applicants:
        raise ValueError('CSV 沒有可匯入的資料。')
    return list(applicants.values())


def new_applicant_code(db):
    while True:
        code = ''.join(secrets.choice(CODE_ALPHABET) for _ in range(CODE_LENGTH))
        if db.execute('SELECT 1 FROM applicant_codes WHERE code=?', (code,)).fetchone() is None:
            return code


class CodeAttemptLimit:
    def __init__(self):
        self.lock = threading.Lock()
        self.window = 0
        self.by_ip = {}
        self.total = 0

    def allow(self, ip):
        with self.lock:
            now = time.monotonic()
            if now >= self.window + CODE_WINDOW_SECONDS:
                self.window = now
                self.by_ip.clear()
                self.total = 0
            attempts = self.by_ip.get(ip, 0)
            if attempts >= CODE_ATTEMPTS_PER_IP or self.total >= CODE_ATTEMPTS_TOTAL:
                return False
            self.by_ip[ip] = attempts + 1
            self.total += 1
            return True


def store_roster(db, source):
    roster = parse_roster(source)
    with db:
        db.execute('BEGIN IMMEDIATE')
        for number, name, answers in roster:
            previous = db.execute('SELECT name, answers FROM applicants WHERE id=?', (number,)).fetchone()
            scored = db.execute('SELECT 1 FROM reviews WHERE applicant=? LIMIT 1', (number,)).fetchone()
            photographed = db.execute('SELECT 1 FROM applicant_photos WHERE applicant=?', (number,)).fetchone()
            code = db.execute('SELECT code FROM applicant_codes WHERE applicant=?', (number,)).fetchone()
            if previous and previous[0] != name and (scored or photographed or code):
                raise ValueError(f'編號 {number} 已有評分、照片或驗證碼，匯入資料的姓名與原資料不同。')
            db.execute('INSERT INTO applicants VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET '
                       'name=excluded.name, answers=excluded.answers', (number, name, answers))
            if code is None:
                db.execute('INSERT INTO applicant_codes VALUES (?, ?)', (number, new_applicant_code(db)))
            elif code['code'] is not None and previous['answers'] != answers:
                db.execute('UPDATE applicant_codes SET code=? WHERE applicant=?', (new_applicant_code(db), number))
    return len(roster)


def connect(path):
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    return db


def initialize(db):
    db.executescript("""
    CREATE TABLE IF NOT EXISTS applicants(id INTEGER PRIMARY KEY, name TEXT NOT NULL, answers TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS judges(id INTEGER PRIMARY KEY, name TEXT NOT NULL, token TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS judge_invites(judge INTEGER PRIMARY KEY, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS applicant_photos(
        applicant INTEGER PRIMARY KEY REFERENCES applicants(id), jpeg BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS applicant_codes(
        applicant INTEGER PRIMARY KEY REFERENCES applicants(id), code TEXT UNIQUE
    );
    CREATE TABLE IF NOT EXISTS stage_queues(
        stage TEXT PRIMARY KEY CHECK(stage IN ('interview', 'audition')),
        current INTEGER REFERENCES applicants(id),
        next INTEGER REFERENCES applicants(id)
    );
    CREATE TABLE IF NOT EXISTS reviews(
        applicant INTEGER REFERENCES applicants(id), judge INTEGER REFERENCES judges(id),
        scores TEXT NOT NULL, notes TEXT NOT NULL, updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(applicant, judge)
    );
    """)


def queue_status(db):
    queues = {stage: {'current': None, 'next': None} for stage in QUEUE_STAGES}
    for row in db.execute('SELECT stage, current, next FROM stage_queues'):
        queues[row['stage']] = {'current': row['current'], 'next': row['next']}
    return queues


def judge_count(db):
    return db.execute('SELECT judges FROM settings').fetchone()['judges']


class RequestError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


class Handler(BaseHTTPRequestHandler):
    def send_content(self, status, content, mime):
        self.send_response(status)
        self.send_header('Content-Type', mime if mime.startswith('image/') else mime + '; charset=utf-8')
        self.send_header('Content-Length', str(len(content)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Security-Policy',
                         "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(content)

    def get_body(self):
        if self.headers.get_content_type() != 'application/json':
            raise RequestError('請使用 JSON 傳送資料。', 415)
        size = int(self.headers.get('Content-Length', 0))
        if not 0 < size <= 5_000_000:
            raise RequestError('資料為空或超過 5 MB。', 413)
        body = json.loads(self.rfile.read(size))
        if not isinstance(body, dict):
            raise RequestError('資料格式有誤。')
        return body

    def do_GET(self):
        self.handle_request()

    def do_POST(self):
        self.handle_request()

    def handle_request(self):
        asset_path = self.path.partition('?')[0]
        if self.command == 'GET' and asset_path in ASSETS:
            filename, mime = ASSETS[asset_path]
            self.send_content(200, (ROOT / 'public' / filename).read_bytes(), mime)
            return
        try:
            body = self.get_body() if self.command == 'POST' else {}
            with closing(connect(self.server.db_path)) as db:
                result = self.route(db, body)
            status = 200
        except RequestError as exc:
            status, result = exc.status, {'error': str(exc)}
        except (ValueError, csv.Error) as exc:
            status, result = 400, {'error': str(exc)}
        except sqlite3.Error:
            status, result = 500, {'error': '資料庫暫時無法完成操作，請重試。'}
        if isinstance(result, bytes):
            self.send_content(status, result, 'image/jpeg')
        else:
            self.send_content(status, json.dumps(result, ensure_ascii=False).encode(), 'application/json')

    def route(self, db, body):
        route = self.command, self.path
        token = self.headers.get('Authorization', '').removeprefix('Bearer ')
        if route == ('GET', '/api/config'):
            db.execute('BEGIN')
            taken = {r['id'] for r in db.execute("SELECT id FROM judges WHERE token NOT LIKE 'released:%'")}
            return {'slots': [{'id': i, 'taken': i in taken} for i in range(1, judge_count(db) + 1)],
                    'items': ITEMS, 'notes': NOTES, 'max': self.server.score_max, 'demo': self.server.demo}
        if route == ('GET', '/api/queue'):
            return queue_status(db)
        if route == ('POST', '/api/applicant'):
            if not self.server.code_limit.allow(self.client_address[0]):
                raise RequestError('驗證次數過多，請稍等一分鐘再試。', 429)
            return self.applicant_answers(db, body.get('code'))
        if route == ('POST', '/api/join'):
            number, name = body.get('id'), body.get('name')
            if type(number) is not int or not 1 <= number <= 99:
                raise RequestError('請選擇有效的考官編號。')
            if not isinstance(name, str) or not 1 <= len(name.strip()) <= 40:
                raise RequestError('請填寫 1 至 40 字的考官姓名。')
            judge_token = secrets.token_urlsafe(32)
            try:
                with db:
                    db.execute('BEGIN IMMEDIATE')
                    if number > judge_count(db):
                        raise RequestError('請選擇有效的考官編號。')
                    if not self.server.demo:
                        invite = body.get('invite')
                        registered = db.execute('SELECT digest FROM judge_invites WHERE judge=?', (number,)).fetchone()
                        if not isinstance(invite, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', invite) or (
                            registered is None or not hmac.compare_digest(
                                registered['digest'], hashlib.sha256(invite.encode('ascii')).hexdigest())
                        ):
                            raise RequestError('請使用管理端提供的考官邀請連結。', 403)
                    cursor = db.execute(
                        "INSERT INTO judges VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET "
                        "token=excluded.token WHERE judges.token LIKE 'released:%' AND judges.name=excluded.name",
                        (number, name.strip(), judge_token))
                    if not cursor.rowcount:
                        raise RequestError('此編號已使用，或姓名與原登記不符。', 409)
                    db.execute('DELETE FROM judge_invites WHERE judge=?', (number,))
            except sqlite3.IntegrityError:
                raise RequestError('此編號已由另一台裝置使用。請使用原裝置或聯絡管理端。', 409)
            return {'token': judge_token}
        if self.path in ('/api/results', '/api/import', '/api/release', '/api/queue',
                         '/api/applicant-code', '/api/judge-invite', '/api/judge-slots'):
            if not token or not hmac.compare_digest(token.encode(), self.server.admin_key.encode()):
                raise RequestError('管理密碼有誤。', 401)
            if route == ('POST', '/api/import') and isinstance(body.get('csv'), str):
                return {'count': store_roster(db, body['csv'])}
            if route == ('POST', '/api/release'):
                number = body.get('id')
                if type(number) is not int or number < 1:
                    raise RequestError('考官編號有誤。')
                with db:
                    existing = db.execute('SELECT 1 FROM judges WHERE id=?', (number,)).fetchone()
                    if not existing:
                        raise RequestError('這個考官編號尚未使用。', 404)
                    db.execute('UPDATE judges SET token=? WHERE id=?', ('released:' + secrets.token_urlsafe(32), number))
                return {'ok': True}
            if route == ('GET', '/api/results'):
                return self.results(db)
            if route == ('POST', '/api/queue'):
                return self.update_queue(db, body)
            if route == ('POST', '/api/applicant-code'):
                return self.manage_applicant_code(db, body)
            if route == ('POST', '/api/judge-slots'):
                return self.update_judge_slots(db, body.get('count'))
            if route == ('POST', '/api/judge-invite'):
                number = body.get('judge')
                if type(number) is not int or not 1 <= number <= 99:
                    raise RequestError('請選擇有效的考官編號。')
                invite = secrets.token_urlsafe(32)
                with db:
                    db.execute('BEGIN IMMEDIATE')
                    if number > judge_count(db):
                        raise RequestError('請選擇有效的考官編號。')
                    db.execute('INSERT INTO judge_invites VALUES (?, ?) '
                               'ON CONFLICT(judge) DO UPDATE SET digest=excluded.digest',
                               (number, hashlib.sha256(invite.encode('ascii')).hexdigest()))
                return {'token': invite}
            raise RequestError('操作有誤。', 400)
        photo_path = re.fullmatch(r'/api/photos/([1-9][0-9]{0,8})', self.path)
        if not photo_path and route not in (('GET', '/api/roster'), ('POST', '/api/review')):
            raise RequestError('找不到頁面。', 404)
        judge = db.execute('SELECT id, name FROM judges WHERE token=?', (token,)).fetchone()
        if not judge or token.startswith('released:'):
            raise RequestError('請先選擇考官編號及填寫姓名。', 401)
        if photo_path:
            return self.photo(db, int(photo_path[1]), token, body)
        if route == ('GET', '/api/roster'):
            roster = [dict(row) for row in db.execute('SELECT * FROM applicants ORDER BY id')]
            reviews = {row['applicant']: {'scores': json.loads(row['scores']), 'notes': json.loads(row['notes'])}
                       for row in db.execute('SELECT * FROM reviews WHERE judge=?', (judge['id'],))}
            for applicant in roster:
                applicant['answers'] = json.loads(applicant['answers'])
                applicant['review'] = reviews.get(applicant['id'])
            return {'judge': dict(judge), 'applicants': roster}
        applicant, scores, notes = (body.get(key) for key in ('applicant', 'scores', 'notes'))
        if type(applicant) is not int or not db.execute('SELECT 1 FROM applicants WHERE id=?', (applicant,)).fetchone():
            raise RequestError('找不到應試者。', 404)
        if not isinstance(scores, list) or len(scores) != len(ITEMS) or any(
            type(score) is not int or not 1 <= score <= self.server.score_max for score in scores
        ):
            raise RequestError(f'五項分數都必須填寫 1 至 {self.server.score_max} 的整數。')
        if not isinstance(notes, list) or len(notes) != len(NOTES) or any(
            not isinstance(note, str) or len(note) > 1000 for note in notes
        ):
            raise RequestError('每個評語欄位最多 1000 字。')
        with db:
            cursor = db.execute('INSERT INTO reviews(applicant, judge, scores, notes) '
                       'SELECT ?, id, ?, ? FROM judges WHERE token=? '
                       'ON CONFLICT(applicant, judge) DO UPDATE SET scores=excluded.scores, '
                       'notes=excluded.notes, updated=CURRENT_TIMESTAMP',
                       (applicant, json.dumps(scores), json.dumps(notes, ensure_ascii=False), token))
            if not cursor.rowcount:
                raise RequestError('考官裝置已變更，請重新進入。', 401)
        return {'ok': True}

    def update_judge_slots(self, db, count):
        if type(count) is not int or not 1 <= count <= 99:
            raise RequestError('考官名額須為 1 至 99 位。')
        with db:
            db.execute('BEGIN IMMEDIATE')
            used = db.execute('SELECT MAX(id) FROM judges').fetchone()[0]
            if used is not None and used > count:
                raise RequestError(f'{used} 號考官已登記，名額至少須保留到 {used} 位。', 409)
            db.execute('UPDATE settings SET judges=?', (count,))
            db.execute('DELETE FROM judge_invites WHERE judge>?', (count,))
        return {'count': count}

    def applicant_answers(self, db, entered):
        error = '驗證碼無效。請確認輸入內容，或向招生工作人員查詢。'
        if not isinstance(entered, str) or len(entered) > 30:
            raise RequestError(error, 401)
        code = entered.strip().upper()
        if len(code) != CODE_LENGTH or any(char not in CODE_ALPHABET for char in code):
            raise RequestError(error, 401)
        record = db.execute(
            'SELECT a.id, a.name, a.answers FROM applicant_codes c JOIN applicants a ON a.id=c.applicant '
            'WHERE c.code=?', (code,)).fetchone()
        if record is None or not self.server.applicant_fields:
            raise RequestError(error, 401)
        answers = [[label, value] for label, value in json.loads(record['answers'])
                   if label in self.server.applicant_fields]
        return {'id': record['id'], 'name': record['name'], 'answers': answers}

    def manage_applicant_code(self, db, body):
        applicant, action = body.get('applicant'), body.get('action')
        if type(applicant) is not int or not 1 <= applicant <= 999_999_999 or action not in ('lookup', 'issue', 'revoke'):
            raise RequestError('請選擇應試者和操作。')
        if action != 'revoke' and not self.server.applicant_fields:
            raise RequestError('請先在伺服器設定應試者可查閱的問卷欄位。')
        with db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute(
                'SELECT a.name, c.code FROM applicants a LEFT JOIN applicant_codes c ON a.id=c.applicant WHERE a.id=?',
                (applicant,)).fetchone()
            if row is None:
                raise RequestError('名單中找不到這位應試者。', 404)
            code = row['code']
            if action != 'lookup':
                code = new_applicant_code(db) if action == 'issue' else None
                db.execute('INSERT INTO applicant_codes VALUES (?, ?) ON CONFLICT(applicant) DO UPDATE SET '
                           'code=excluded.code', (applicant, code))
        return {'id': applicant, 'name': row['name'], 'code': code}

    def photo(self, db, applicant, token, body):
        if self.command == 'GET':
            record = db.execute('SELECT jpeg FROM applicant_photos WHERE applicant=?', (applicant,)).fetchone()
            if record is None:
                raise RequestError('尚未上傳大頭照。', 404)
            return record['jpeg']

        encoded = body.get('jpeg')
        if not isinstance(encoded, str):
            raise RequestError('請選擇一張照片。')
        if len(encoded) > 4 * ((MAX_PHOTO_BYTES + 2) // 3):
            raise RequestError('照片不可超過 2 MB。', 413)
        try:
            jpeg = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            raise RequestError('照片格式有誤。') from None
        if len(jpeg) > MAX_PHOTO_BYTES:
            raise RequestError('照片不可超過 2 MB。', 413)
        if not jpeg.startswith(b'\xff\xd8\xff') or not jpeg.endswith(b'\xff\xd9'):
            raise RequestError('請上傳 JPEG 照片。')
        with db:
            cursor = db.execute(
                'INSERT INTO applicant_photos(applicant, jpeg) '
                'SELECT id, ? FROM applicants WHERE id=? AND EXISTS (SELECT 1 FROM judges WHERE token=?) '
                'ON CONFLICT(applicant) DO UPDATE SET jpeg=excluded.jpeg', (jpeg, applicant, token))
            if not cursor.rowcount:
                raise RequestError('應試者不存在或考官裝置已變更，請更新名單。', 404)
        return {'ok': True}

    def update_queue(self, db, body):
        stage = body.get('stage')
        if stage not in QUEUE_STAGES:
            raise RequestError('請選擇面試或試唱。')
        if 'current' not in body or 'next' not in body:
            raise RequestError('請提供目前與下一個號碼。')
        current, upcoming = body['current'], body['next']
        numbers = [value for value in (current, upcoming) if value is not None]
        if any(type(value) is not int or not 1 <= value <= 999_999_999 for value in numbers):
            raise RequestError('請選擇有效的應試編號。')
        if current is not None and current == upcoming:
            raise RequestError('目前與下一個號碼須不同。')
        with db:
            db.execute('BEGIN IMMEDIATE')
            for value in numbers:
                if not db.execute('SELECT 1 FROM applicants WHERE id=?', (value,)).fetchone():
                    raise RequestError('名單中找不到這位應試者。', 404)
            db.execute('INSERT INTO stage_queues VALUES (?, ?, ?) '
                       'ON CONFLICT(stage) DO UPDATE SET current=excluded.current, next=excluded.next',
                       (stage, current, upcoming))
        return {'current': current, 'next': upcoming}

    def results(self, db):
        db.execute('BEGIN')
        judges = [dict(row) for row in db.execute(
            "SELECT id, name, token LIKE 'released:%' AS released FROM judges ORDER BY id")]
        reviews = {}
        for row in db.execute('SELECT applicant, judge, scores, notes, updated FROM reviews ORDER BY judge'):
            review = dict(row)
            review['scores'] = json.loads(review['scores'])
            review['notes'] = json.loads(review['notes'])
            reviews.setdefault(row['applicant'], []).append(review)
        applicants = []
        for row in db.execute('SELECT id, name FROM applicants ORDER BY id'):
            entries = reviews.get(row['id'], [])
            means = [sum(entry['scores'][i] for entry in entries) / len(entries)
                     for i in range(len(ITEMS))] if entries else None
            total = sum(sum(entry['scores']) for entry in entries) / len(entries) if entries else None
            applicants.append(dict(row) | {'reviews': entries, 'means': means, 'total': total})
        return {'judges': judges, 'applicants': applicants, 'queues': queue_status(db), 'judgeCount': judge_count(db)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', default=8000, type=int)
    parser.add_argument('--judges', type=int, help='新場次初始名額，可在招生管理中調整')
    parser.add_argument('--score-max', default=10, type=int)
    parser.add_argument('--db', type=Path)
    parser.add_argument('--applicant-fields', type=Path, help='應試者可查閱的問卷欄位標題 JSON 陣列')
    parser.add_argument('--demo', action='store_true')
    args = parser.parse_args()
    if (args.judges is not None and not 1 <= args.judges <= 99) or not 2 <= args.score_max <= 100:
        parser.error('考官人數須為 1–99，單項滿分須為 2–100。')
    applicant_fields = []
    if args.applicant_fields:
        try:
            applicant_fields = json.loads(args.applicant_fields.read_text(encoding='utf-8'))
        except (OSError, ValueError) as exc:
            parser.error(f'無法讀取問卷欄位設定：{exc}')
        if not isinstance(applicant_fields, list) or any(
            not isinstance(field, str) or not field.strip() for field in applicant_fields
        ):
            parser.error('問卷欄位設定須為非空白標題的 JSON 字串陣列。')
    elif args.demo:
        first_demo = parse_roster((ROOT / 'demo.csv').read_text(encoding='utf-8'))[0]
        applicant_fields = [label for label, _ in json.loads(first_demo[2])]
    args.db = args.db or ROOT / ('data/demo.sqlite3' if args.demo else 'data/auditions.sqlite3')
    args.db.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect(args.db)) as db:
        initialize(db)
        with db:
            db.execute('BEGIN IMMEDIATE')
            missing_codes = db.execute('SELECT id FROM applicants WHERE id NOT IN '
                                       '(SELECT applicant FROM applicant_codes)').fetchall()
            for row in missing_codes:
                db.execute('INSERT INTO applicant_codes VALUES (?, ?)', (row['id'], new_applicant_code(db)))
            old_codes = db.execute('SELECT applicant FROM applicant_codes WHERE length(code) != ?',
                                   (CODE_LENGTH,)).fetchall()
            for row in old_codes:
                db.execute('UPDATE applicant_codes SET code=? WHERE applicant=?',
                           (new_applicant_code(db), row['applicant']))
            db.execute('CREATE TABLE IF NOT EXISTS settings(score_max INTEGER NOT NULL, judges INTEGER NOT NULL)')
            config = db.execute('SELECT score_max FROM settings').fetchone()
            if config and config['score_max'] != args.score_max:
                parser.error('此資料庫已固定評分尺度。請使用原設定或另開資料庫。')
            if not config:
                db.execute('INSERT INTO settings VALUES (?, ?)', (args.score_max, args.judges or (3 if args.demo else 0)))
        if not config and args.demo:
            store_roster(db, (ROOT / 'demo.csv').read_text(encoding='utf-8'))
    with ThreadingHTTPServer((args.host, args.port), Handler) as server:
        server.db_path, server.score_max = args.db, args.score_max
        server.demo = args.demo
        server.applicant_fields = frozenset(applicant_fields)
        server.code_limit = CodeAttemptLimit()
        server.admin_key = os.environ.get('CHOIR_ADMIN_KEY') or ('demo' if args.demo else secrets.token_urlsafe(18))
        print(f'招生評分系統 http://{args.host}:{server.server_port}', flush=True)
        if args.demo or not os.environ.get('CHOIR_ADMIN_KEY'):
            print(f'管理密碼：{server.admin_key}', flush=True)
        server.serve_forever()


if __name__ == '__main__':
    main()
