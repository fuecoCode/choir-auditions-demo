import argparse
import base64
import binascii
import csv
import hashlib
import hmac
import io
import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
import unicodedata
from collections import deque
from contextlib import closing, contextmanager, nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
ITEMS = ['音準', '音色', '音感', '視譜', '節奏感']
ADMISSION_VOICES = ('Tenor 1', 'Tenor 2', 'Bass 1', 'Bass 2')
SHARED_NOTES = ['最低音', '最高音', '聲部第一順位', '聲部第二順位', '總評']
NOTES = SHARED_NOTES + ['備註']

MAX_PHOTO_BYTES = 2_000_000
MAX_SUPPLEMENT_LENGTH = 500
QUEUE_STAGES = ('interview', 'audition')
QUEUE_PREVIEW_LIMIT = 5
DEFAULT_TIMER_SECONDS = 5 * 60
MAX_TIMER_SECONDS = 99 * 60 + 59
REVIEW_LOG_PAGE_SIZE = 50
LOGIN_WINDOW_SECONDS = 60
LOGIN_ATTEMPTS_PER_IP = 15
LOGIN_ATTEMPTS_TOTAL = 300
APPLICANT_SESSION_SECONDS = 8 * 60 * 60
ADMIN_SESSION_SECONDS = 8 * 60 * 60
LEADER_SESSION_SECONDS = 8 * 60 * 60
PASSWORD_OPERATIONS = (
    ('results_unlock', '解鎖結果（評分總表、錄取結果、評分紀錄）'),
    ('import', '匯入應試名單（預覽與套用 CSV）'),
    ('completion_message', '修改面試結束訊息'),
    ('event_activate', '切換場次'),
    ('event_create', '新增場次'),
    ('event_edit', '重新命名與封存場次'),
    ('judge_name', '修改考官姓名'),
    ('judge_remove', '移除考官（含成績與紀錄）'),
)
PASSWORD_OPERATION_KEYS = tuple(key for key, _ in PASSWORD_OPERATIONS)
EVENT_ACTION_OPERATIONS = {
    'activate': 'event_activate',
    'create': 'event_create',
    'rename': 'event_edit',
    'archive': 'event_edit',
    'restore': 'event_edit',
}
PASSWORD_ROLES = {
    'leader': ('password_hash', '團長密碼'),
    'admin': ('admin_password_hash', '工作人員密碼'),
    'judge': ('judge_password_hash', '考官密碼'),
}
FIRST_EVENT = 'default'
FIRST_EVENT_NAME = '預設場次'
BASE_SCHEMA = 'choir_auditions'
ASSETS = {'/': ('recruitment.html', 'text/html'),
          '/audition-2027.png': ('audition-2027.png', 'image/png'),
          '/home': ('index.html', 'text/html'), '/home/': ('index.html', 'text/html'),
          '/staff': ('staff.html', 'text/html'),
          '/leader': ('leader.html', 'text/html'), '/leader/': ('leader.html', 'text/html'),
          '/leader.js': ('leader.js', 'text/javascript'),
          '/judge': ('judge.html', 'text/html'),
          '/app.js': ('app.js', 'text/javascript'),
          '/queue': ('queue.html', 'text/html'), '/queue.js': ('queue.js', 'text/javascript'),
          '/applicant/queue': ('queue.html', 'text/html'), '/applicant/queue/': ('queue.html', 'text/html'),
          '/applicant': ('applicant.html', 'text/html'), '/applicant/': ('applicant.html', 'text/html'),
          '/applicant/questionnaire/': ('applicant-questionnaire.html', 'text/html'),
          '/applicant-logo.js': ('applicant-logo.js', 'text/javascript'),
          '/applicant.js': ('applicant.js', 'text/javascript'),
          '/questionnaire.js': ('questionnaire.js', 'text/javascript'),
          '/photo.js': ('photo.js', 'text/javascript'),
          '/style.css': ('style.css', 'text/css')}



def ranked_notes(notes):
    return notes[:3] + [''] + notes[3:] if len(notes) == len(NOTES) - 1 else notes


def shared_notes(raw):
    return ranked_notes(json.loads(raw))[:len(SHARED_NOTES)]



def normalize(label):
    return re.sub(r'\s+', '', unicodedata.normalize('NFKC', label)).strip(':').lower()


NAME_FIELD = '請問怎麼稱呼？（本名或暱稱皆可）'
NAME_KEYS = {'稱呼(姓名/暱稱)', '稱呼', '姓名', '姓名(稱謂)', '姓名/暱稱', '暱稱', normalize(NAME_FIELD)}
PHOTO_FIELD_PREFIX = '可辨識的個人臉照'


def default_field_visibility(key):
    return key != '時間戳記' and not key.startswith(PHOTO_FIELD_PREFIX)


def questionnaire_entries(record):
    answers = json.loads(record['answers'])
    if not any(normalize(label) in NAME_KEYS for label, _ in answers):
        answers.insert(0, [NAME_FIELD, record['name']])
    return answers


def questionnaire_visibility(db):
    return {row['field']: bool(row['visible']) for row in db.execute('SELECT * FROM questionnaire_visibility')}


def questionnaire_fields(db, visibility):
    fields = {}
    for record in db.execute('SELECT name, answers FROM applicants ORDER BY id'):
        for label, _ in questionnaire_entries(record):
            key = normalize(label)
            fields.setdefault(key, {'key': key, 'label': label,
                                    'visible': visibility.get(key, default_field_visibility(key))})
    return list(fields.values())


def visible_questionnaire(record, visibility, allowed=None):
    answers = []
    for label, value in questionnaire_entries(record):
        key = normalize(label)
        if visibility.get(key, default_field_visibility(key)) and (allowed is None or key in allowed):
            answers.append([label, value])
    return {'id': record['id'], 'name': record['name'], 'answers': answers}


def normalize_phone(value):
    if not isinstance(value, str) or len(value) > 40:
        return None
    phone = re.sub(r'[\s()-]', '', unicodedata.normalize('NFKC', value))
    if phone.startswith('+886'):
        phone = '0' + phone[4:].removeprefix('0')
    elif re.fullmatch(r'8860?9[0-9]{8}', phone):
        phone = '0' + phone[3:].removeprefix('0')
    elif re.fullmatch(r'9[0-9]{8}', phone):
        phone = '0' + phone
    return phone if re.fullmatch(r'[0-9]{10}', phone) else None


def applicant_phone(answers):
    return next((normalize_phone(value) for label, value in json.loads(answers)
                 if normalize(label) in ('聯絡電話', '手機號碼', '手機')), None)


def normalize_email(value):
    if not isinstance(value, str) or len(value) > 254:
        return None
    email = unicodedata.normalize('NFKC', value).strip().casefold()
    return email if re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+', email) else None


def applicant_email(answers):
    return next((normalize_email(value) for label, value in json.loads(answers)
                 if normalize(label) in ('電子郵件地址', '電子郵件', '信箱', 'email', 'e-mail')), None)


def applicant_credential(answers):
    return applicant_email(answers), applicant_phone(answers)


def index_applicant_credential(db, number, answers):
    email, phone = applicant_credential(answers)
    db.execute('INSERT INTO applicant_credentials VALUES (?, ?, ?) ON CONFLICT(applicant) DO UPDATE SET '
               'email=excluded.email, phone=excluded.phone', (number, email or '', phone or ''))


def secret_digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def hash_leader_password(password):
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), 200_000).hex()
    return f'pbkdf2_sha256${salt}${digest}'


def verify_hashed_password(password, stored_hash):
    if not isinstance(password, str) or not isinstance(stored_hash, str):
        return False
    parts = stored_hash.split('$')
    if len(parts) != 3 or parts[0] != 'pbkdf2_sha256':
        return False
    _, salt, expected = parts
    try:
        digest = hashlib.pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), 200_000).hex()
    except ValueError:
        return False
    return hmac.compare_digest(digest, expected)


def load_leader_settings(db):
    row = db.execute(
        'SELECT password_hash, admin_password_hash, judge_password_hash, requirements '
        'FROM leader_settings WHERE singleton=1'
    ).fetchone()
    saved = json.loads(row['requirements']) if row and row['requirements'] else {}
    requirements = {key: bool(saved.get(key, True)) for key in PASSWORD_OPERATION_KEYS}
    return {
        'password_hash': row['password_hash'] if row else None,
        'admin_password_hash': row['admin_password_hash'] if row else None,
        'judge_password_hash': row['judge_password_hash'] if row else None,
        'requirements': requirements,
    }


def parse_roster(source, existing=(), removed=()):
    rows = csv.reader(io.StringIO(source.removeprefix('\ufeff'), newline=''), strict=True)
    headers = [value.strip() for value in next(rows, [])]
    keys = [normalize(value) for value in headers]
    if not headers or any(not key for key in keys) or len(set(keys)) != len(keys):
        raise ValueError('CSV 標題有空白欄位或重複名稱。')
    id_keys = {'受試編號', '編號', '報名編號'}
    number = next((i for i, key in enumerate(keys) if key in id_keys), None)
    name = next((i for i, key in enumerate(keys) if key in NAME_KEYS), None)
    if name is None:
        raise ValueError('CSV 缺少姓名或稱呼欄位。')
    response_numbers = {}
    removed = set(removed)
    highest = 0
    if number is None:
        if '時間戳記' not in keys or '電子郵件地址' not in keys:
            raise ValueError('CSV 需要「受試編號」，或「時間戳記」與「電子郵件地址」以自動配號。')
        timestamp, email = keys.index('時間戳記'), keys.index('電子郵件地址')
        for record in existing:
            highest = max(highest, record['id'])
            saved = {normalize(label): value for label, value in json.loads(record['answers'])}
            source_key = (saved.get('時間戳記', ''), saved.get('電子郵件地址', '').casefold())
            if all(source_key):
                if source_key in response_numbers:
                    raise ValueError('已有重複的時間戳記與電子郵件，請改用受試編號匯入。')
                response_numbers[source_key] = record['id']
    applicants = {}
    for line, row in enumerate(rows, start=2):
        if not any(value.strip() for value in row):
            continue
        if len(row) != len(headers):
            raise ValueError(f'第 {line} 筆資料的欄位數與標題不符。')
        display_name = row[name].strip()
        if not display_name:
            raise ValueError(f'第 {line} 筆缺少姓名。')
        if number is not None:
            entered = row[number].strip()
            if not re.fullmatch(r'[0-9]{1,9}', entered) or not int(entered):
                raise ValueError(f'第 {line} 筆需要正整數編號。')
            applicant_id = int(entered)
            if applicant_id in removed:
                raise ValueError(f'編號 {applicant_id} 已移除，請為這筆資料指定新編號。')
        else:
            source_key = (row[timestamp].strip(), row[email].strip().casefold())
            if not all(source_key):
                raise ValueError(f'第 {line} 筆缺少時間戳記或電子郵件，無法自動配號。')
            if source_key not in response_numbers:
                highest += 1
                while highest in removed:
                    highest += 1
                if highest > 999_999_999:
                    raise ValueError('已超出可配發的受試編號。')
                response_numbers[source_key] = highest
            applicant_id = response_numbers[source_key]
        if applicant_id in applicants:
            raise ValueError(f'受試編號 {applicant_id} 重複。')
        answers = [[header, value.strip()] for i, (header, value) in enumerate(zip(headers, row))
                   if i != number]
        applicants[applicant_id] = (applicant_id, display_name, json.dumps(answers, ensure_ascii=False))
    if not applicants:
        raise ValueError('CSV 沒有可匯入的資料。')
    return list(applicants.values())


class LoginAttemptLimit:
    def __init__(self):
        self.lock = threading.Lock()
        self.window = 0
        self.by_key = {}
        self.total = 0
        self.pending = {}
        self.pending_total = 0

    def _reset_if_expired(self, now):
        if now >= self.window + LOGIN_WINDOW_SECONDS:
            self.window = now
            self.by_key.clear()
            self.total = 0

    @contextmanager
    def verify(self, key, message='驗證次數過多，請稍等一分鐘再試。'):
        with self.lock:
            self._reset_if_expired(time.monotonic())
            reserved = self.pending.get(key, 0)
            if (self.by_key.get(key, 0) + reserved >= LOGIN_ATTEMPTS_PER_IP
                    or self.total + self.pending_total >= LOGIN_ATTEMPTS_TOTAL):
                raise RequestError(message, 429)
            self.pending[key] = reserved + 1
            self.pending_total += 1

        failed = False
        try:
            yield
        except RequestError as error:
            failed = error.status in (401, 403)
            raise
        finally:
            with self.lock:
                self._reset_if_expired(time.monotonic())
                self.pending[key] -= 1
                if not self.pending[key]:
                    del self.pending[key]
                self.pending_total -= 1
                if failed:
                    self.by_key[key] = self.by_key.get(key, 0) + 1
                    self.total += 1


def roster_import_plan(db, source):
    existing = {row['id']: row for row in db.execute('SELECT id, name, answers FROM applicants')}
    roster = parse_roster(source, existing.values(),
                          (row['id'] for row in db.execute('SELECT id FROM removed_applicants')))
    entries = []
    versions = []
    incomplete_logins = []
    imported = {number for number, _, _ in roster}
    credentials = {}
    for number, record in existing.items():
        if number not in imported:
            credential = applicant_credential(record['answers'])
            if all(credential):
                credentials.setdefault(credential, []).append(number)
    imported_credentials = set()
    for number, name, answers in roster:
        previous = existing.get(number)
        if previous and previous['name'] != name:
            reviewed = db.execute('SELECT 1 FROM reviews WHERE applicant=? '
                                  'UNION ALL SELECT 1 FROM interview_notes WHERE applicant=? '
                                  'UNION ALL SELECT 1 FROM golden_votes WHERE applicant=? LIMIT 1',
                                  (number, number, number)).fetchone()
            photographed = db.execute('SELECT 1 FROM applicant_photos WHERE applicant=? '
                                      'UNION ALL SELECT 1 FROM applicant_submitted_photos WHERE applicant=?',
                                      (number, number)).fetchone()
            admitted = db.execute('SELECT 1 FROM admissions WHERE applicant=?', (number,)).fetchone()
            checked_in = db.execute('SELECT 1 FROM applicant_checkins WHERE applicant=?', (number,)).fetchone()
            if reviewed or photographed or admitted or checked_in:
                raise ValueError(f'編號 {number} 已有報到、評分、面談、照片或錄取紀錄，匯入資料的姓名與原資料不同。')
        before = (previous['name'], previous['answers']) if previous else None
        action = 'new' if before is None else 'unchanged' if before == (name, answers) else 'updated'
        entries.append({'id': number, 'name': name, 'action': action})
        versions.append((number, before))
        credential = applicant_credential(answers)
        if all(credential):
            credentials.setdefault(credential, []).append(number)
            imported_credentials.add(credential)
        else:
            incomplete_logins.append(number)
    duplicates = sorted(sorted(credentials[credential]) for credential in imported_credentials
                        if len(credentials[credential]) > 1)
    fingerprint = secret_digest(json.dumps([roster, versions, duplicates]))
    return roster, {'entries': entries, 'fingerprint': fingerprint, 'incompleteLogins': incomplete_logins,
                    'duplicateLogins': duplicates}


def store_roster(db, source, *, preview=False, fingerprint=None):
    with db:
        db.execute('BEGIN IMMEDIATE')
        roster, plan = roster_import_plan(db, source)
        if preview:
            return plan
        if fingerprint is not None and fingerprint != plan['fingerprint']:
            raise RequestError('名單已更新，請重新預覽再套用。', 409)
        for number, name, answers in roster:
            db.execute('INSERT INTO applicants VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET '
                       'name=excluded.name, answers=excluded.answers', (number, name, answers))
            index_applicant_credential(db, number, answers)
    return len(roster)


def connect(path):
    db = sqlite3.connect(path, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    return db


def postgres_startup_error(error):
    cause = error.__cause__
    sqlstate = getattr(cause, 'sqlstate', None)
    if sqlstate and re.fullmatch(r'[0-9A-Z]{5}', sqlstate):
        return f'SQLSTATE {sqlstate}'

    # libpq connection failures can lack a SQLSTATE. Log fixed descriptions
    # because the original exception can include parts of DATABASE_URL.
    message = str(cause).lower()
    for fragments, description in (
        (('invalid uri', 'invalid percent', 'invalid connection option', 'missing "="', 'invalid integer value'),
         'DATABASE_URL 格式無法解析'),
        (('password authentication failed', 'wrong password', 'no password supplied'),
         '資料庫密碼驗證失敗'),
        (('tenant or user not found',), 'Supabase pooler 找不到專案或資料庫使用者'),
        (('could not translate host name', 'name or service not known'), '無法解析資料庫主機名稱'),
        (('network is unreachable', 'no route to host'), '無法連到資料庫網路'),
        (('timeout expired', 'connection timed out'), '資料庫連線逾時'),
        (('connection refused',), '資料庫拒絕連線'),
        (('certificate verify failed', 'ssl error', 'ssl is required'), '資料庫 TLS 連線失敗'),
    ):
        if any(fragment in message for fragment in fragments):
            return description
    return '資料庫未提供可安全顯示的錯誤代碼'


def create_postgres_pool(database_url):
    import psycopg
    from psycopg.rows import dict_row
    from psycopg_pool import ConnectionPool

    try:
        return ConnectionPool(
            database_url, min_size=1, max_size=8, timeout=10, max_waiting=50,
            kwargs={'autocommit': True, 'row_factory': dict_row, 'connect_timeout': 5, 'sslmode': 'require'},
            open=True,
        )
    except psycopg.Error as exc:
        raise sqlite3.OperationalError() from exc


class PostgresConnection:
    def __init__(self, pool):
        import psycopg

        self.pool = pool
        try:
            self.connection = pool.getconn()
        except psycopg.Error as exc:
            raise sqlite3.OperationalError() from exc
        try:
            self.execute(f'SET search_path TO {BASE_SCHEMA}')
            self.execute("SET TIME ZONE 'UTC'")
        except sqlite3.Error:
            self.close()
            raise

    def execute(self, query, params=None):
        import psycopg

        if query == 'BEGIN IMMEDIATE':
            # The write context already holds the same lock for all writers.
            return
        if query == 'BEGIN':
            query = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
        query = query.replace('updated=CURRENT_TIMESTAMP',
                              "updated=to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD HH24:MI:SS')")
        if params is not None:
            query = query.replace('%', '%%').replace('?', '%s')
        try:
            return self.connection.execute(query, params)
        except psycopg.IntegrityError as exc:
            raise sqlite3.IntegrityError() from exc
        except psycopg.Error as exc:
            raise sqlite3.OperationalError() from exc

    def __enter__(self):
        self.execute('BEGIN ISOLATION LEVEL READ COMMITTED')
        # Preserve SQLite's single-writer ordering across Render instances.
        try:
            self.execute('SELECT pg_advisory_xact_lock(1347519817, 1)')
        except sqlite3.Error:
            self.execute('ROLLBACK')
            raise
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        self.execute('COMMIT' if exc_type is None else 'ROLLBACK')

    def close(self):
        import psycopg

        try:
            if not self.connection.closed and self.connection.info.transaction_status in (
                psycopg.pq.TransactionStatus.INTRANS, psycopg.pq.TransactionStatus.INERROR
            ):
                self.connection.execute('ROLLBACK')
        except psycopg.Error:
            pass
        finally:
            self.pool.putconn(self.connection)

    def executescript(self, script):
        self.execute(script.replace('BLOB', 'BYTEA').replace(
            'TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP',
            "TEXT NOT NULL DEFAULT to_char(CURRENT_TIMESTAMP, 'YYYY-MM-DD HH24:MI:SS')",
        ))


def initialize(db):
    if isinstance(db, sqlite3.Connection):
        db.execute('PRAGMA journal_mode=WAL')
    db.executescript("""
    CREATE TABLE IF NOT EXISTS applicants(id INTEGER PRIMARY KEY, name TEXT NOT NULL, answers TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS removed_applicants(
        id INTEGER PRIMARY KEY, updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS judges(id INTEGER PRIMARY KEY, name TEXT NOT NULL, token TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS applicant_checkins(
        applicant INTEGER PRIMARY KEY REFERENCES applicants(id), number INTEGER NOT NULL UNIQUE,
        updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS applicant_photos(
        applicant INTEGER PRIMARY KEY REFERENCES applicants(id), jpeg BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS applicant_submitted_photos(
        applicant INTEGER PRIMARY KEY REFERENCES applicants(id), jpeg BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stage_queues(
        stage TEXT PRIMARY KEY CHECK(stage IN ('interview', 'audition')),
        current INTEGER REFERENCES applicants(id),
        next INTEGER REFERENCES applicants(id)
    );
    CREATE TABLE IF NOT EXISTS stage_queue_progress(
        stage TEXT PRIMARY KEY, progress TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cancelled_applicants(
        applicant INTEGER PRIMARY KEY REFERENCES applicants(id)
    );
    CREATE TABLE IF NOT EXISTS reviews(
        applicant INTEGER REFERENCES applicants(id), judge INTEGER REFERENCES judges(id),
        scores TEXT NOT NULL, notes TEXT NOT NULL, updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(applicant, judge)
    );
    CREATE TABLE IF NOT EXISTS interview_notes(
        applicant INTEGER REFERENCES applicants(id), judge INTEGER REFERENCES judges(id),
        note TEXT NOT NULL, updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(applicant, judge)
    );
    CREATE TABLE IF NOT EXISTS interview_settings(
        id INTEGER PRIMARY KEY CHECK(id = 1), judges INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS questionnaire_visibility(
        field TEXT PRIMARY KEY, visible INTEGER NOT NULL CHECK(visible IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS golden_choices(
        judge INTEGER PRIMARY KEY, applicant INTEGER NOT NULL,
        FOREIGN KEY(applicant, judge) REFERENCES reviews(applicant, judge)
    );
    CREATE TABLE IF NOT EXISTS admissions(
        applicant INTEGER PRIMARY KEY REFERENCES applicants(id), voice TEXT NOT NULL
    );
    """)
    initialize_event_tables(db)


def initialize_event_tables(db):
    db.execute('CREATE TABLE IF NOT EXISTS finished_applicants ('
               'applicant INTEGER PRIMARY KEY REFERENCES applicants(id))')
    db.execute('CREATE TABLE IF NOT EXISTS completion_message ('
               'singleton INTEGER PRIMARY KEY CHECK(singleton=1), message TEXT NOT NULL)')
    db.execute('CREATE TABLE IF NOT EXISTS applicant_credentials ('
               'applicant INTEGER PRIMARY KEY REFERENCES applicants(id) ON DELETE CASCADE, '
               'email TEXT NOT NULL, phone TEXT NOT NULL)')
    db.execute('CREATE INDEX IF NOT EXISTS applicant_credentials_contact ON applicant_credentials(email, phone)')
    existing = db.execute("SELECT a.id, a.answers FROM applicants a LEFT JOIN applicant_credentials c "
                          "ON c.applicant=a.id WHERE c.applicant IS NULL OR c.email='' OR c.phone=''")
    for record in list(existing):
        index_applicant_credential(db, record['id'], record['answers'])
    db.execute('CREATE TABLE IF NOT EXISTS applicant_sessions ('
               'digest TEXT PRIMARY KEY, applicant INTEGER NOT NULL REFERENCES applicants(id) ON DELETE CASCADE, '
               'name TEXT NOT NULL, credential TEXT NOT NULL, expires BIGINT NOT NULL)')
    db.execute('CREATE INDEX IF NOT EXISTS applicant_sessions_expires ON applicant_sessions(expires)')
    db.execute('CREATE TABLE IF NOT EXISTS results_unlock ('
               'singleton INTEGER PRIMARY KEY CHECK(singleton = 1))')
    db.execute('CREATE TABLE IF NOT EXISTS questionnaire_supplements ('
               'applicant INTEGER PRIMARY KEY REFERENCES applicants(id), content TEXT NOT NULL)')
    db.execute('CREATE TABLE IF NOT EXISTS interview_timer ('
               'singleton INTEGER PRIMARY KEY CHECK(singleton = 1), ends_at BIGINT NOT NULL)')
    db.execute('CREATE TABLE IF NOT EXISTS interview_timer_settings ('
               'singleton INTEGER PRIMARY KEY CHECK(singleton = 1), enabled INTEGER NOT NULL)')
    db.execute('CREATE TABLE IF NOT EXISTS judge_timers ('
               'stage TEXT PRIMARY KEY, enabled INTEGER NOT NULL, duration_seconds INTEGER NOT NULL, '
               'ends_at BIGINT NOT NULL, paused_ms BIGINT NOT NULL DEFAULT 0, '
               'owner_judge INTEGER REFERENCES judges(id))')
    if isinstance(db, PostgresConnection):
        db.execute('ALTER TABLE judge_timers ADD COLUMN IF NOT EXISTS paused_ms BIGINT NOT NULL DEFAULT 0')
        db.execute('ALTER TABLE judge_timers ADD COLUMN IF NOT EXISTS owner_judge INTEGER REFERENCES judges(id)')
    else:
        timer_columns = {row['name'] for row in db.execute('PRAGMA table_info(judge_timers)')}
        if 'paused_ms' not in timer_columns:
            db.execute('ALTER TABLE judge_timers ADD COLUMN paused_ms BIGINT NOT NULL DEFAULT 0')
        if 'owner_judge' not in timer_columns:
            db.execute('ALTER TABLE judge_timers ADD COLUMN owner_judge INTEGER REFERENCES judges(id)')
    db.execute("INSERT INTO judge_timers (stage, enabled, duration_seconds, ends_at) VALUES ('interview', "
               'COALESCE((SELECT enabled FROM interview_timer_settings WHERE singleton=1), 1), ?, '
               'COALESCE((SELECT ends_at FROM interview_timer WHERE singleton=1), 0)) '
               'ON CONFLICT(stage) DO NOTHING', (DEFAULT_TIMER_SECONDS,))
    db.execute("INSERT INTO judge_timers (stage, enabled, duration_seconds, ends_at) "
               "VALUES ('audition', 0, ?, 0) ON CONFLICT(stage) DO NOTHING",
               (DEFAULT_TIMER_SECONDS,))
    db.execute('CREATE TABLE IF NOT EXISTS golden_votes ('
               'judge INTEGER PRIMARY KEY REFERENCES judges(id), applicant INTEGER NOT NULL REFERENCES applicants(id))')
    db.execute('INSERT INTO golden_votes (judge, applicant) SELECT judge, applicant FROM golden_choices '
               'WHERE 1=1 ON CONFLICT(judge) DO NOTHING')
    if isinstance(db, PostgresConnection):
        db.execute('ALTER TABLE admissions ADD COLUMN IF NOT EXISTS second_voice TEXT')
    elif 'second_voice' not in {row['name'] for row in db.execute('PRAGMA table_info(admissions)')}:
        db.execute('ALTER TABLE admissions ADD COLUMN second_voice TEXT')
    log_id_type = ('BIGINT GENERATED BY DEFAULT AS IDENTITY' if isinstance(db, PostgresConnection) else 'INTEGER')
    db.execute(f'CREATE TABLE IF NOT EXISTS review_log (id {log_id_type} PRIMARY KEY, '
               'applicant INTEGER NOT NULL, applicant_name TEXT NOT NULL, judge INTEGER NOT NULL, judge_name TEXT NOT NULL, '
               'scores TEXT NOT NULL, notes TEXT NOT NULL, submitted_at TEXT NOT NULL)')
    db.execute(f'CREATE TABLE IF NOT EXISTS interview_log (id {log_id_type} PRIMARY KEY, '
               'applicant INTEGER NOT NULL, applicant_name TEXT NOT NULL, judge INTEGER NOT NULL, judge_name TEXT NOT NULL, '
               'note TEXT NOT NULL, submitted_at TEXT NOT NULL)')


def record_golden_vote(db, judge, applicant):
    db.execute('INSERT INTO golden_votes (judge, applicant) VALUES (?, ?) ON CONFLICT(judge) DO NOTHING',
               (judge, applicant))
    selected = db.execute('SELECT applicant FROM golden_votes WHERE judge=?', (judge,)).fetchone()
    if selected['applicant'] != applicant:
        raise RequestError('你已送出本場的 Golden，無法更改。', 409)


def judge_timer_status(row, now):
    return {'endsAt': row['ends_at'], 'serverNow': now, 'enabled': bool(row['enabled']),
            'durationSeconds': row['duration_seconds'], 'pausedMs': row['paused_ms']}


def staff_timer_status(db):
    rows = db.execute('SELECT * FROM judge_timers').fetchall()
    now = time.time_ns() // 1_000_000
    return {row['stage']: judge_timer_status(row, now) for row in rows}


def questionnaire_supplement(db, applicant):
    row = db.execute('SELECT content FROM questionnaire_supplements WHERE applicant=?', (applicant,)).fetchone()
    return row['content'] if row else ''


def questionnaire_supplements(db):
    return {row['applicant']: row['content'] for row in db.execute('SELECT * FROM questionnaire_supplements')}


DEFAULT_COMPLETION_MESSAGE = '感謝你參與今日的面試，面試結果將會透過當初確認報名的平台通知您'


def completion_message(db):
    row = db.execute('SELECT message FROM completion_message WHERE singleton=1').fetchone()
    return row['message'] if row else DEFAULT_COMPLETION_MESSAGE


def applicant_roster(db):
    rows = db.execute(
        'SELECT a.id, a.name, COALESCE(cred.email, \'\') AS email, c.number AS "queueNumber", '
        'EXISTS (SELECT 1 FROM finished_applicants WHERE applicant=a.id) AS finished, '
        'EXISTS (SELECT 1 FROM cancelled_applicants WHERE applicant=a.id) AS cancelled '
        'FROM applicants a '
        'LEFT JOIN applicant_credentials cred ON cred.applicant=a.id '
        'LEFT JOIN applicant_checkins c ON c.applicant=a.id ORDER BY a.id')
    return [dict(row) | {'cancelled': bool(row['cancelled']), 'finished': bool(row['finished'])} for row in rows]


def queue_people(db):
    return {row['id']: dict(row) for row in db.execute(
        'SELECT a.id, a.name, c.number FROM applicant_checkins c JOIN applicants a ON a.id=c.applicant '
        'WHERE NOT EXISTS (SELECT 1 FROM cancelled_applicants WHERE applicant=a.id) ORDER BY c.number')}


def stage_queue_states(db):
    saved = {row['stage']: row for row in db.execute(
        'SELECT q.stage, q.current, p.progress FROM stage_queues q '
        'LEFT JOIN stage_queue_progress p ON p.stage=q.stage')}
    return {stage: (saved[stage]['current'], json.loads(saved[stage]['progress']))
            if stage in saved and saved[stage]['progress'] is not None
            else (saved[stage]['current'] if stage in saved else None,
                  {'revision': 0, 'calls': 0, 'completed': [], 'skipped': {}})
            for stage in QUEUE_STAGES}


def queue_order(people, current, progress):
    skipped, completed = progress['skipped'], set(progress['completed'])
    waiting = deque(number for number in people
                    if number != current and number not in completed and str(number) not in skipped)
    returning = deque(sorted(
        (skipped[str(number)], person['number'], number) for number, person in people.items()
        if number != current and skipped.get(str(number)) is not None
    ))
    order = []
    while waiting or returning:
        if returning and (not waiting or returning[0][0] <= progress['calls'] + len(order)):
            order.append(returning.popleft()[2])
        else:
            order.append(waiting.popleft())
    return order


def save_stage_queue(db, stage, current, progress):
    progress['revision'] += 1
    db.execute('INSERT INTO stage_queues VALUES (?, ?, NULL) '
               'ON CONFLICT(stage) DO UPDATE SET current=excluded.current, next=NULL', (stage, current))
    db.execute('INSERT INTO stage_queue_progress VALUES (?, ?) '
               'ON CONFLICT(stage) DO UPDATE SET progress=excluded.progress', (stage, json.dumps(progress)))


def queue_status(db, *, public=False):
    people = queue_people(db)
    queues = {}
    for stage, (current, progress) in stage_queue_states(db).items():
        order = queue_order(people, current, progress)
        waiting = [people[number] for number in order[:QUEUE_PREVIEW_LIMIT]]
        upcoming = waiting[0] if waiting else None
        current_person = people.get(current)
        if public:
            queues[stage] = {'current': current_person['number'] if current_person else None,
                             'next': upcoming['number'] if upcoming else None,
                             'waiting': [person['number'] for person in waiting]}
        else:
            completed = set(progress['completed'])
            queues[stage] = {
                'current': current_person, 'next': upcoming, 'waiting': waiting, 'revision': progress['revision'],
                'undoAction': progress['undo']['action'] if 'undo' in progress else None,
                'rejoinable': [person for number, person in people.items()
                               if number != current and number in completed],
                'skipped': [person for number, person in people.items()
                            if str(number) in progress['skipped'] and progress['skipped'][str(number)] is None],
                'insertBefore': [people[number] for number in order],
            }
    return queues


# Existing judge IDs belong to the audition. Interview slots use a separate ID range.
JUDGE_OFFSETS = {'audition': 0, 'interview': 100}


def judge_slot(judge):
    result = dict(judge)
    result['stage'] = 'interview' if judge['id'] > JUDGE_OFFSETS['interview'] else 'audition'
    result['id'] -= JUDGE_OFFSETS[result['stage']]
    return result


def judge_count(db, stage='audition'):
    if stage == 'interview':
        row = db.execute('SELECT judges FROM interview_settings WHERE id=1').fetchone()
        return row['judges'] if row else 0
    return db.execute('SELECT judges FROM settings').fetchone()['judges']


def applicant_progress(db, applicant_id, queue_number, cancelled, finished):
    if cancelled:
        checked = queue_number is not None
        return {
            'checkIn': 'done' if checked else 'cancelled',
            'ticket': 'done' if checked else 'cancelled',
            'interview': 'cancelled',
            'audition': 'cancelled',
            'finished': 'cancelled',
        }
    if queue_number is None:
        return {
            'checkIn': 'current',
            'ticket': 'upcoming',
            'interview': 'upcoming',
            'audition': 'upcoming',
            'finished': 'upcoming',
        }
    if finished:
        return {
            'checkIn': 'done',
            'ticket': 'done',
            'interview': 'done',
            'audition': 'done',
            'finished': 'done',
        }
    queues = stage_queue_states(db)
    interview_current, interview_progress = queues['interview']
    audition_current, audition_progress = queues['audition']
    interview_called = interview_current == applicant_id
    audition_called = audition_current == applicant_id
    has_interview_note = db.execute(
        'SELECT 1 FROM interview_notes WHERE applicant=? LIMIT 1', (applicant_id,)
    ).fetchone() is not None
    audition_reviews = db.execute(
        'SELECT COUNT(*) AS count FROM reviews WHERE applicant=?', (applicant_id,)
    ).fetchone()['count']
    audition_judges = judge_count(db, 'audition')

    interview_done = (not interview_called) and (
        applicant_id in interview_progress['completed'] or has_interview_note
    )
    audition_done = (not audition_called) and (
        applicant_id in audition_progress['completed']
        or (audition_judges > 0 and audition_reviews >= audition_judges)
    )

    if interview_called:
        interview_state = 'active'
    elif interview_done:
        interview_state = 'done'
    elif audition_called:
        interview_state = 'upcoming'
    else:
        interview_state = 'current'

    if audition_called:
        audition_state = 'active'
    elif audition_done:
        audition_state = 'done'
    elif interview_done and not interview_called:
        audition_state = 'current'
    else:
        audition_state = 'upcoming'

    return {
        'checkIn': 'done',
        'ticket': 'done',
        'interview': interview_state,
        'audition': audition_state,
        'finished': 'upcoming',
    }


def admission_list(db):
    rows = list(db.execute('SELECT applicant, voice, second_voice FROM admissions'))
    return {'admissions': {str(row['applicant']): row['voice'] for row in rows},
            'admissionSecondVoices': {str(row['applicant']): row['second_voice'] for row in rows if row['second_voice']}}


class RequestError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def initialize_event_catalog(db):
    db.execute('CREATE TABLE IF NOT EXISTS audition_events (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE)')
    db.execute('CREATE TABLE IF NOT EXISTS active_audition_event ('
               'singleton INTEGER PRIMARY KEY CHECK(singleton = 1), event_id TEXT NOT NULL REFERENCES audition_events(id))')
    db.execute('CREATE TABLE IF NOT EXISTS archived_audition_events ('
               'event_id TEXT PRIMARY KEY REFERENCES audition_events(id))')
    first = db.execute('SELECT name FROM audition_events WHERE id=?', (FIRST_EVENT,)).fetchone()
    if not first or first['name'] == '原有場次':
        names = {row['name'] for row in db.execute('SELECT name FROM audition_events')}
        name = FIRST_EVENT_NAME
        suffix = 2
        while name in names:
            name = f'{FIRST_EVENT_NAME} {suffix}'
            suffix += 1
        db.execute('INSERT INTO audition_events VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name',
                   (FIRST_EVENT, name))
    db.execute('INSERT INTO active_audition_event VALUES (1, ?) ON CONFLICT(singleton) DO NOTHING',
               (FIRST_EVENT,))
    db.execute('CREATE TABLE IF NOT EXISTS leader_settings ('
               'singleton INTEGER PRIMARY KEY CHECK(singleton = 1), '
               "password_hash TEXT, admin_password_hash TEXT, judge_password_hash TEXT, "
               "requirements TEXT NOT NULL DEFAULT '{}')")
    if isinstance(db, PostgresConnection):
        db.execute('ALTER TABLE leader_settings ADD COLUMN IF NOT EXISTS admin_password_hash TEXT')
        db.execute('ALTER TABLE leader_settings ADD COLUMN IF NOT EXISTS judge_password_hash TEXT')
    else:
        leader_columns = {row['name'] for row in db.execute('PRAGMA table_info(leader_settings)')}
        if 'admin_password_hash' not in leader_columns:
            db.execute('ALTER TABLE leader_settings ADD COLUMN admin_password_hash TEXT')
        if 'judge_password_hash' not in leader_columns:
            db.execute('ALTER TABLE leader_settings ADD COLUMN judge_password_hash TEXT')
    db.execute("INSERT INTO leader_settings (singleton, password_hash, requirements) VALUES (1, NULL, '{}') "
               'ON CONFLICT(singleton) DO NOTHING')


class EventDatabases:
    def __init__(self, connect_catalog, sqlite_path, score_max, initial_judges):
        self.connect_catalog = connect_catalog
        self.sqlite_path = sqlite_path
        self.score_max = score_max
        self.initial_judges = initial_judges

    def sqlite_event_path(self, event_id):
        return self.sqlite_path.with_name(f'{self.sqlite_path.name}.event-{event_id}.sqlite3')

    @contextmanager
    def catalog(self):
        with closing(self.connect_catalog()) as db:
            yield db

    @contextmanager
    def active(self):
        with closing(self.connect_catalog()) as db:
            event = dict(db.execute('SELECT e.id, e.name FROM audition_events e '
                                    'JOIN active_audition_event a ON a.event_id=e.id').fetchone())
            if event['id'] == FIRST_EVENT:
                yield db, event
                return
            event_id = event['id']
            if not re.fullmatch(r'[0-9a-f]{24}', event_id):
                raise sqlite3.OperationalError('Invalid event ID')
            if self.sqlite_path is None:
                db.execute(f'SET search_path TO {BASE_SCHEMA}_{event_id}')
                yield db, event
                return
        with closing(connect(self.sqlite_event_path(event_id))) as db:
            yield db, event

    def manage(self, method, body):
        with closing(self.connect_catalog()) as db:
            if method == 'GET':
                db.execute('BEGIN')
                events = [dict(row) for row in db.execute(
                    'SELECT e.id, e.name, a.event_id IS NOT NULL AS archived FROM audition_events e '
                    'LEFT JOIN archived_audition_events a ON a.event_id=e.id ORDER BY e.name')]
                active = db.execute('SELECT event_id FROM active_audition_event WHERE singleton=1').fetchone()
                return {'events': events, 'activeEvent': active['event_id']}
            action = body.get('action')
            with db:
                db.execute('BEGIN IMMEDIATE')
                if action == 'create':
                    return self.create(db, body.get('name'))
                if action in ('activate', 'rename', 'archive', 'restore'):
                    event_id = body.get('event')
                    if not isinstance(event_id, str) or not db.execute(
                        'SELECT 1 FROM audition_events WHERE id=?', (event_id,)
                    ).fetchone():
                        raise RequestError('找不到指定的場次。', 404)
                    active = db.execute('SELECT event_id FROM active_audition_event WHERE singleton=1').fetchone()
                    if action == 'rename':
                        name = self.event_name(db, body.get('name'), event_id)
                        db.execute('UPDATE audition_events SET name=? WHERE id=?', (name, event_id))
                        return {'event': {'id': event_id, 'name': name}}
                    if action == 'archive':
                        if event_id == active['event_id']:
                            raise RequestError('請先切換至另一個場次，再封存目前場次。', 409)
                        db.execute('INSERT INTO archived_audition_events VALUES (?) ON CONFLICT(event_id) DO NOTHING',
                                   (event_id,))
                        return {'archived': True}
                    if action == 'restore':
                        db.execute('DELETE FROM archived_audition_events WHERE event_id=?', (event_id,))
                        return {'archived': False}
                    if db.execute('SELECT 1 FROM archived_audition_events WHERE event_id=?', (event_id,)).fetchone():
                        raise RequestError('請先解除封存，再切換至該場次。', 409)
                    if body.get('previous') != active['event_id']:
                        raise RequestError('目前場次已切換，請重新整理後再操作。', 409)
                    db.execute('UPDATE active_audition_event SET event_id=? WHERE singleton=1', (event_id,))
                    return {'activeEvent': event_id}
                raise RequestError('請選擇場次操作。')

    def event_name(self, catalog, name, event_id=''):
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80 or any(ord(char) < 32 for char in name):
            raise RequestError('場次名稱須為 1 至 80 字。')
        name = name.strip()
        if catalog.execute('SELECT 1 FROM audition_events WHERE name=? AND id<>?', (name, event_id)).fetchone():
            raise RequestError('已有同名場次。', 409)
        return name

    def create(self, catalog, name):
        name = self.event_name(catalog, name)
        event_id = secrets.token_hex(12)
        if self.sqlite_path is None:
            schema = f'{BASE_SCHEMA}_{event_id}'
            catalog.execute(f'CREATE SCHEMA {schema}')
            catalog.execute(f'SET LOCAL search_path TO {schema}')
            self.initialize_new(catalog)
            catalog.execute(f'SET LOCAL search_path TO {BASE_SCHEMA}')
        else:
            with closing(connect(self.sqlite_event_path(event_id))) as db, db:
                self.initialize_new(db)
        catalog.execute('INSERT INTO audition_events VALUES (?, ?)', (event_id, name))
        return {'event': {'id': event_id, 'name': name}}

    def initialize_new(self, db):
        initialize(db)
        db.execute('CREATE TABLE settings(score_max INTEGER NOT NULL, judges INTEGER NOT NULL)')
        db.execute('INSERT INTO settings VALUES (?, ?)', (self.score_max, self.initial_judges))

    def upgrade_event_tables(self, catalog):
        records = list(catalog.execute('SELECT id FROM audition_events WHERE id<>?', (FIRST_EVENT,)))
        for record in records:
            event_id = record['id']
            if not re.fullmatch(r'[0-9a-f]{24}', event_id):
                raise sqlite3.OperationalError('Invalid event ID')
            if self.sqlite_path is None:
                catalog.execute(f'SET LOCAL search_path TO {BASE_SCHEMA}_{event_id}')
                initialize_event_tables(catalog)
                catalog.execute(f'SET LOCAL search_path TO {BASE_SCHEMA}')
            else:
                with closing(connect(self.sqlite_event_path(event_id))) as db, db:
                    db.execute('PRAGMA journal_mode=WAL')
                    initialize_event_tables(db)


class Handler(BaseHTTPRequestHandler):
    def send_content(self, status, content, mime, etag=None, cache_control='no-store'):
        self.send_response(status)
        self.send_header('Content-Type', mime if mime.startswith('image/') else mime + '; charset=utf-8')
        if status != 304:
            self.send_header('Content-Length', str(len(content)))
        self.send_header('Cache-Control', cache_control)
        if etag:
            self.send_header('ETag', etag)
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Security-Policy',
                         "default-src 'self'; img-src 'self' blob: data: https:; "
                         "style-src 'self' 'unsafe-inline'; frame-src 'self' blob:; "
                         "frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(content)

    def valid_admin_session(self, token):
        if not token.startswith('admin:'):
            return False
        with self.server.admin_session_lock:
            return self.server.admin_sessions.get(secret_digest(token), 0) > time.monotonic()

    def valid_leader_session(self, token):
        if not token.startswith('leader:'):
            return False
        with self.server.leader_session_lock:
            return self.server.leader_sessions.get(secret_digest(token), 0) > time.monotonic()

    @contextmanager
    def catalog_db(self):
        if hasattr(self.server.events, 'catalog'):
            with self.server.events.catalog() as db:
                yield db
        else:
            with self.server.events.active() as (db, _):
                yield db

    def leader_settings(self):
        with self.catalog_db() as db:
            db.execute('BEGIN')
            return load_leader_settings(db)

    def leader_settings_payload(self, settings):
        requirements = settings['requirements']
        custom_passwords = {
            role: bool(settings[column]) for role, (column, _) in PASSWORD_ROLES.items()
        }
        return {
            'hasCustomPassword': custom_passwords['leader'],
            'customPasswords': custom_passwords,
            'requirements': requirements,
            'operations': [{'key': key, 'label': label, 'required': requirements[key]}
                           for key, label in PASSWORD_OPERATIONS],
        }

    def share_link(self, path):
        if path not in ('/home', '/applicant/'):
            raise RequestError('請選擇要分享的入口。')
        origin = self.headers.get('Origin', '')
        if len(origin) > 300 or not re.fullmatch(r'https?://[A-Za-z0-9.\-:\[\]]+', origin):
            raise RequestError('無法確認網站網址，請從招生管理開啟連結分享。')
        try:
            parsed = urlsplit(origin)
            port = parsed.port
        except ValueError:
            raise RequestError('網站網址格式有誤。') from None
        if not parsed.hostname or port == 0:
            raise RequestError('網站網址格式有誤。')
        try:
            import qrcode
        except ImportError:
            raise RequestError('QR Code 套件尚未安裝，請執行 pip install -r requirements.txt。', 503) from None

        url = origin + path
        code = qrcode.QRCode(border=4)
        code.add_data(url)
        return {'url': url, 'modules': code.get_matrix()}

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
            content = (ROOT / 'public' / filename).read_bytes()
            etag = '"' + hashlib.sha256(content).hexdigest() + '"'
            if self.headers.get('If-None-Match') == etag:
                self.send_content(304, b'', mime, etag, 'no-cache')
            else:
                self.send_content(200, content, mime, etag, 'no-cache')
            return
        try:
            body = self.get_body() if self.command == 'POST' else {}
            if self.path == '/api/share-links' and self.command == 'POST':
                token = self.headers.get('Authorization', '').removeprefix('Bearer ')
                if not self.valid_admin_session(token):
                    raise RequestError('請重新登入招生管理。', 401)
                result = self.share_link(body.get('path'))
            elif self.path == '/api/leader-access' and self.command == 'POST':
                self.verify_leader_password(body.get('password'), status=401)
                token = 'leader:' + secrets.token_urlsafe(32)
                now = time.monotonic()
                with self.server.leader_session_lock:
                    sessions = self.server.leader_sessions
                    for expired in [key for key, expiry in sessions.items() if expiry <= now]:
                        del sessions[expired]
                    sessions[secret_digest(token)] = now + LEADER_SESSION_SECONDS
                result = {'token': token}
            elif self.path == '/api/leader-logout' and self.command == 'POST':
                token = self.headers.get('Authorization', '').removeprefix('Bearer ')
                with self.server.leader_session_lock:
                    self.server.leader_sessions.pop(secret_digest(token), None)
                result = {'ok': True}
            elif self.path in ('/api/leader-settings', '/api/leader-password', '/api/leader-requirements'):
                token = self.headers.get('Authorization', '').removeprefix('Bearer ')
                if not self.valid_leader_session(token):
                    raise RequestError('請重新登入團長專區。', 401)
                if self.path == '/api/leader-settings' and self.command == 'GET':
                    result = self.leader_settings_payload(self.leader_settings())
                elif self.path == '/api/leader-password' and self.command == 'POST':
                    result = self.update_leader_password(token, body)
                elif self.path == '/api/leader-requirements' and self.command == 'POST':
                    result = self.update_leader_requirements(body)
                else:
                    raise RequestError('操作有誤。', 400)
            elif self.path == '/api/events':
                token = self.headers.get('Authorization', '').removeprefix('Bearer ')
                if not self.valid_admin_session(token):
                    raise RequestError('管理密碼有誤。', 401)
                if self.command == 'POST':
                    operation = EVENT_ACTION_OPERATIONS.get(body.get('action'))
                    self.verify_operations_password(body.get('password'), operation)
                result = self.server.events.manage(self.command, body)
            else:
                with self.server.events.active() as (db, self.event):
                    result = self.route(db, body)
            status = 200
        except RequestError as exc:
            status, result = exc.status, {'error': str(exc)}
        except (ValueError, csv.Error) as exc:
            status, result = 400, {'error': str(exc)}
        except sqlite3.Error:
            logging.error('資料庫操作失敗：%s', self.command)
            status, result = 500, {'error': '資料庫暫時無法完成操作，請重試。'}
        if isinstance(result, bytes):
            etag = '"' + hashlib.sha256(result).hexdigest() + '"'
            if self.headers.get('If-None-Match') == etag:
                self.send_response(304)
                self.send_header('Cache-Control', 'no-store')
                self.send_header('ETag', etag)
                self.end_headers()
                return
            self.send_content(status, result, 'image/jpeg', etag)
        else:
            self.send_content(status, json.dumps(result, ensure_ascii=False).encode(), 'application/json')

    def route(self, db, body):
        route = self.command, self.path
        if route == ('GET', '/healthz'):
            db.execute('SELECT 1 FROM settings LIMIT 1').fetchone()
            return {'ok': True}
        token = self.headers.get('Authorization', '').removeprefix('Bearer ')
        if route == ('GET', '/api/config'):
            db.execute('BEGIN')
            registrations = {row['id']: bool(row['taken']) for row in db.execute(
                "SELECT id, token NOT LIKE 'released:%' AS taken FROM judges")}
            return {'slots': [{'id': i, 'stage': stage, 'registered': i + offset in registrations,
                               'taken': registrations.get(i + offset, False)}
                              for stage, offset in JUDGE_OFFSETS.items()
                              for i in range(1, judge_count(db, stage) + 1)],
                    'items': ITEMS, 'notes': NOTES, 'voices': ADMISSION_VOICES, 'max': self.server.score_max, 'demo': self.server.demo,
                    'event': self.event}
        if route == ('GET', '/api/queue'):
            db.execute('BEGIN')
            return {**queue_status(db, public=True), 'event': self.event}
        if route == ('POST', '/api/staff-access'):
            settings = self.leader_settings()
            with self.server.staff_limit.verify(self.client_address[0]):
                password = body.get('password')
                admin = self.matches_password(password, 'admin', settings)
                judge = self.matches_password(password, 'judge', settings)
                if not (admin or judge):
                    raise RequestError('工作人員密碼有誤。', 401)
            result = {'admin': admin, 'judge': judge}
            if admin:
                result['token'] = token = 'admin:' + secrets.token_urlsafe(32)
                now = time.monotonic()
                with self.server.admin_session_lock:
                    sessions = self.server.admin_sessions
                    for expired in [key for key, expiry in sessions.items() if expiry <= now]:
                        del sessions[expired]
                    sessions[secret_digest(token)] = now + ADMIN_SESSION_SECONDS
            return result
        if route == ('POST', '/api/staff-logout'):
            with self.server.admin_session_lock:
                self.server.admin_sessions.pop(secret_digest(token), None)
            return {'ok': True}
        if route == ('POST', '/api/applicant'):
            raw_email = body.get('email')
            email = normalize_email(raw_email)
            phone = normalize_phone(body.get('phone'))
            fallback_key = (raw_email.strip().casefold()[:254] if isinstance(raw_email, str) and raw_email.strip()
                            else (phone or ''))
            attempt_key = (email or fallback_key) if self.server.render else self.client_address[0]
            with self.server.applicant_limit.verify(attempt_key):
                return self.applicant_login(db, email, phone)
        if (self.command == 'GET' and self.path in ('/api/applicant', '/api/applicant-session')
                or self.path == '/api/applicant-photo'
                or route in (('POST', '/api/applicant-check-in'), ('POST', '/api/applicant-supplement'))):
            record = self.applicant_session(db, token)
            number = record['id']
            if self.path == '/api/applicant-photo':
                if self.command != 'GET':
                    raise RequestError('僅面試考官可上傳照片。', 403)
                return self.photo(db, number)
            if route == ('POST', '/api/applicant-check-in'):
                return self.check_in(db, number, token)
            if route == ('POST', '/api/applicant-supplement'):
                return self.save_questionnaire_supplement(db, token, body)
            checkin = db.execute('SELECT number FROM applicant_checkins WHERE applicant=?', (number,)).fetchone()
            queue_number = checkin['number'] if checkin else None
            cancelled = self.applicant_cancelled(db, number)
            finished = db.execute('SELECT 1 FROM finished_applicants WHERE applicant=?', (number,)).fetchone() is not None
            status = {'queueNumber': queue_number, 'cancelled': cancelled, 'event': self.event,
                      'completionMessage': completion_message(db) if finished and not cancelled else None,
                      'progress': applicant_progress(db, number, queue_number, cancelled, finished)}
            if self.path == '/api/applicant-session':
                return {'id': number, **status}
            return {**visible_questionnaire(record, questionnaire_visibility(db), self.server.applicant_fields),
                    'supplement': questionnaire_supplement(db, number),
                    **status}
        if route == ('POST', '/api/applicant-logout'):
            with db:
                db.execute('BEGIN IMMEDIATE')
                db.execute('DELETE FROM applicant_sessions WHERE digest=?', (secret_digest(token),))
            return {'ok': True}
        if route == ('POST', '/api/join'):
            self.check_event_header()
            number, name = body.get('id'), body.get('name')
            stage = body.get('stage', 'audition')
            if stage not in tuple(JUDGE_OFFSETS):
                raise RequestError('請選擇考官類型。')
            if type(number) is not int or not 1 <= number <= 99:
                raise RequestError('請選擇有效的考官編號。')
            if not isinstance(name, str) or not 1 <= len(name.strip()) <= 40:
                raise RequestError('請填寫 1 至 40 字的考官姓名。')
            settings = self.leader_settings()
            with self.server.staff_limit.verify(self.client_address[0]):
                password = body.get('password')
                if not self.matches_password(password, 'judge', settings):
                    raise RequestError('面試官密碼有誤。', 401)
            judge_token = 'staff:' + secrets.token_urlsafe(32)
            try:
                with db:
                    db.execute('BEGIN IMMEDIATE')
                    if number > judge_count(db, stage):
                        raise RequestError('請選擇有效的考官編號。')
                    cursor = db.execute(
                        "INSERT INTO judges VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET "
                        "token=excluded.token WHERE judges.token LIKE 'released:%' AND judges.name=excluded.name",
                        (number + JUDGE_OFFSETS[stage], name.strip(), judge_token))
                    if not cursor.rowcount:
                        raise RequestError('此編號已使用，或姓名與原登記不符。', 409)
            except sqlite3.IntegrityError:
                raise RequestError('此編號已由另一台裝置使用。請使用原裝置或聯絡管理端。', 409)
            return {'token': judge_token}
        questionnaire = re.fullmatch(r'/api/staff-questionnaire/([1-9][0-9]{0,8})(/photo)?', self.path)
        review_log_path = re.fullmatch(r'/api/review-log(?:\?before=([1-9][0-9]{0,15}))?', self.path)
        if questionnaire or review_log_path or self.path in ('/api/results', '/api/results-status', '/api/results-unlock', '/api/results-lock', '/api/import', '/api/release', '/api/judge-name', '/api/judge-remove', '/api/queue',
                         '/api/judge-slots', '/api/questionnaire-fields', '/api/judge-timer-settings',
                         '/api/completion-message', '/api/applicant-status', '/api/staff-check-in', '/api/queue-control', '/api/judge-timer'):
            if not self.valid_admin_session(token):
                raise RequestError('管理密碼有誤。', 401)
            self.check_event_header()
            if questionnaire and self.command == 'GET':
                if questionnaire[2]:
                    return self.photo(db, int(questionnaire[1]))
                with self.server.results_lock:
                    return self.staff_questionnaire(db, int(questionnaire[1]))
            if route == ('POST', '/api/questionnaire-fields'):
                return self.update_questionnaire_fields(db, body.get('visibility'))
            if route == ('POST', '/api/judge-timer'):
                return self.update_timer(db, body)
            if route == ('POST', '/api/judge-timer-settings'):
                stage, enabled = body.get('stage'), body.get('enabled')
                if stage not in QUEUE_STAGES or type(enabled) is not bool:
                    raise RequestError('請提供計時器的開關狀態。')
                with db:
                    db.execute('BEGIN IMMEDIATE')
                    db.execute('UPDATE judge_timers SET enabled=? WHERE stage=?', (int(enabled), stage))
                    if not enabled:
                        db.execute('UPDATE judge_timers SET ends_at=0, paused_ms=0, owner_judge=NULL WHERE stage=?',
                                   (stage,))
                    return judge_timer_status(db.execute('SELECT * FROM judge_timers WHERE stage=?',
                                                         (stage,)).fetchone(), time.time_ns() // 1_000_000)
            if route == ('POST', '/api/import'):
                self.verify_operations_password(body.get('password'), 'import')
                csv_text = body.get('csv')
                if not isinstance(csv_text, str):
                    raise RequestError('請上傳 CSV 檔案。')
                if body.get('preview') is True:
                    return store_roster(db, csv_text, preview=True)
                fingerprint = body.get('fingerprint')
                if not isinstance(fingerprint, str) or not re.fullmatch(r'[0-9a-f]{64}', fingerprint):
                    raise RequestError('請先預覽名單再套用。')
                return {'count': store_roster(db, csv_text, fingerprint=fingerprint)}
            if route == ('POST', '/api/release'):
                number = body.get('id')
                stage = body.get('stage', 'audition')
                if type(number) is not int or not 1 <= number <= 99 or stage not in tuple(JUDGE_OFFSETS):
                    raise RequestError('考官編號有誤。')
                number += JUDGE_OFFSETS[stage]
                with db:
                    existing = db.execute('SELECT 1 FROM judges WHERE id=?', (number,)).fetchone()
                    if not existing:
                        raise RequestError('這個考官編號尚未使用。', 404)
                    db.execute('UPDATE judges SET token=? WHERE id=?', ('released:' + secrets.token_urlsafe(32), number))
                return {'ok': True}
            if route == ('POST', '/api/judge-name'):
                self.verify_operations_password(body.get('password'), 'judge_name')
                number = body.get('id')
                stage = body.get('stage', 'audition')
                name = body.get('name')
                if type(number) is not int or not 1 <= number <= 99 or stage not in tuple(JUDGE_OFFSETS):
                    raise RequestError('考官編號有誤。')
                if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 40
                        or any(ord(char) < 32 for char in name)):
                    raise RequestError('請填寫 1 至 40 字的考官姓名。')
                cleaned = name.strip()
                judge_id = number + JUDGE_OFFSETS[stage]
                with db:
                    db.execute('BEGIN IMMEDIATE')
                    existing = db.execute('SELECT 1 FROM judges WHERE id=?', (judge_id,)).fetchone()
                    if not existing:
                        raise RequestError('這個考官編號尚未使用。', 404)
                    db.execute('UPDATE judges SET name=? WHERE id=?', (cleaned, judge_id))
                    db.execute('UPDATE review_log SET judge_name=? WHERE judge=?', (cleaned, judge_id))
                    db.execute('UPDATE interview_log SET judge_name=? WHERE judge=?', (cleaned, judge_id))
                return {'ok': True, 'name': cleaned}
            if route == ('POST', '/api/judge-remove'):
                self.verify_operations_password(body.get('password'), 'judge_remove')
                number = body.get('id')
                stage = body.get('stage', 'audition')
                if type(number) is not int or not 1 <= number <= 99 or stage not in tuple(JUDGE_OFFSETS):
                    raise RequestError('考官編號有誤。')
                judge_id = number + JUDGE_OFFSETS[stage]
                with db:
                    db.execute('BEGIN IMMEDIATE')
                    existing = db.execute('SELECT name FROM judges WHERE id=?', (judge_id,)).fetchone()
                    if not existing:
                        raise RequestError('這個考官編號尚未使用。', 404)
                    db.execute('DELETE FROM golden_choices WHERE judge=?', (judge_id,))
                    db.execute('DELETE FROM golden_votes WHERE judge=?', (judge_id,))
                    db.execute('DELETE FROM reviews WHERE judge=?', (judge_id,))
                    db.execute('DELETE FROM review_log WHERE judge=?', (judge_id,))
                    db.execute('DELETE FROM interview_notes WHERE judge=?', (judge_id,))
                    db.execute('DELETE FROM interview_log WHERE judge=?', (judge_id,))
                    db.execute('UPDATE judge_timers SET owner_judge=NULL WHERE owner_judge=?', (judge_id,))
                    db.execute('DELETE FROM judges WHERE id=?', (judge_id,))
                return {'ok': True}
            if route == ('POST', '/api/results-unlock'):
                return self.unlock_results(db, body)
            if route == ('POST', '/api/results-lock'):
                with self.server.results_lock, db:
                    db.execute('BEGIN IMMEDIATE')
                    db.execute('DELETE FROM results_unlock WHERE singleton=1')
                return {'resultsUnlocked': False}
            if review_log_path and self.command == 'GET':
                with self.server.results_lock:
                    db.execute('BEGIN')
                    if not self.results_unlocked(db):
                        raise RequestError('請先解鎖結果。', 403)
                    before = int(review_log_path[1]) if review_log_path[1] else None
                    return self.review_log_page(db, before)
            if self.path in ('/api/results', '/api/results-status'):
                with self.server.results_lock:
                    unlocked = self.results_unlocked(db)
                    if route == ('GET', '/api/results-status'):
                        return {'resultsUnlocked': unlocked, 'timers': staff_timer_status(db),
                                'passwordRequirements': self.leader_settings()['requirements']}
                    if route == ('GET', '/api/results'):
                        return self.results(db)
                    if route == ('POST', '/api/results'):
                        if not unlocked:
                            raise RequestError('請重新解鎖評分總表。', 403)
                        return self.save_admissions(db, body)
            if route == ('POST', '/api/queue'):
                return self.update_queue(db, body)
            if route == ('GET', '/api/queue-control'):
                db.execute('BEGIN')
                return queue_status(db)
            if route == ('POST', '/api/completion-message'):
                self.verify_operations_password(body.get('password'), 'completion_message')
                message = body.get('message')
                if not isinstance(message, str) or not 1 <= len(message.strip()) <= 1000 or '\0' in message:
                    raise RequestError('請輸入 1 至 1000 字的面試結束訊息。')
                with db:
                    db.execute('INSERT INTO completion_message VALUES (1, ?) ON CONFLICT(singleton) '
                               'DO UPDATE SET message=excluded.message', (message.strip(),))
                return {'message': message.strip()}
            if route == ('POST', '/api/applicant-status'):
                return self.update_applicant_status(db, body)
            if route == ('POST', '/api/staff-check-in'):
                number = body.get('applicant')
                if type(number) is not int or not 1 <= number <= 999_999_999:
                    raise RequestError('請提供有效的應試者。')
                result = self.check_in(db, number)
                if result.get('cancelled'):
                    raise RequestError('這位應試者已取消面試，請先恢復面試。', 409)
                return result
            if route == ('POST', '/api/judge-slots'):
                return self.update_judge_slots(db, body.get('count'), body.get('stage', 'audition'))
            raise RequestError('操作有誤。', 400)
        photo_path = re.fullmatch(r'/api/photos/([1-9][0-9]{0,8})', self.path)
        if not photo_path and route not in (
            ('GET', '/api/roster'), ('GET', '/api/judge-live'),
            ('POST', '/api/review'), ('POST', '/api/interview-note'), ('POST', '/api/golden'),
            ('POST', '/api/judge-logout')
        ):
            raise RequestError('找不到頁面。', 404)
        if self.path in ('/api/judge-live', '/api/golden', '/api/judge-logout'):
            self.check_event_header()
        judge = db.execute('SELECT id, name FROM judges WHERE token=?', (token,)).fetchone()
        if not judge or not token.startswith('staff:'):
            raise RequestError('請先選擇考官編號及填寫姓名。', 401)
        stage_of_judge = judge_slot(judge)['stage']
        interview = stage_of_judge == 'interview'
        if route == ('POST', '/api/judge-logout'):
            if body.get('stage') != stage_of_judge:
                raise RequestError('請從已報到的考官入口登出。', 403)
            with db:
                db.execute('BEGIN IMMEDIATE')
                db.execute('UPDATE judges SET token=? WHERE id=? AND token=?',
                           ('released:' + secrets.token_urlsafe(32), judge['id'], token))
            return {'ok': True}
        if route == ('GET', '/api/judge-live'):
            db.execute('BEGIN')
            now = time.time_ns() // 1_000_000
            supplements = questionnaire_supplements(db)
            version = secret_digest(json.dumps(supplements, sort_keys=True, ensure_ascii=False))
            result = {**queue_status(db, public=True), 'supplementsVersion': version,
                      'timers': {stage_of_judge: judge_timer_status(
                          db.execute('SELECT * FROM judge_timers WHERE stage=?', (stage_of_judge,)).fetchone(), now)}}
            if self.headers.get('X-Choir-Supplements') != version:
                result['supplements'] = supplements
            return result
        if photo_path:
            if self.command == 'GET':
                return self.photo(db, int(photo_path[1]))
            if not interview:
                raise RequestError('僅面試考官可上傳照片。', 403)
            return self.upload_photo(db, int(photo_path[1]), token, body)
        if route == ('GET', '/api/roster'):
            db.execute('BEGIN')
            roster = [dict(row) for row in db.execute(
                'SELECT a.*, c.number AS "queueNumber", '
                'EXISTS (SELECT 1 FROM cancelled_applicants WHERE applicant=a.id) AS cancelled FROM applicants a '
                'LEFT JOIN applicant_checkins c ON c.applicant=a.id ORDER BY a.id')]
            if interview:
                reviews = {row['applicant']: {'note': row['note'], 'updated': row['updated']} for row in db.execute(
                    'SELECT applicant, note, updated FROM interview_notes WHERE judge=?', (judge['id'],))}
                golden = None
            else:
                reviews = {row['applicant']: {'scores': json.loads(row['scores']), 'updated': row['updated'],
                                              'notes': ranked_notes(json.loads(row['notes']))}
                           for row in db.execute('SELECT * FROM reviews WHERE judge=?', (judge['id'],))}
                golden = db.execute('SELECT applicant FROM golden_votes WHERE judge=?', (judge['id'],)).fetchone()
            visibility = questionnaire_visibility(db)
            supplements = questionnaire_supplements(db)
            for applicant in roster:
                applicant.update(visible_questionnaire(applicant, visibility))
                applicant['cancelled'] = bool(applicant['cancelled'])
                applicant['review'] = reviews.get(applicant['id'])
                applicant['supplement'] = supplements.get(applicant['id'], '')
            return {'judge': {**judge_slot(judge), 'goldenApplicant': golden['applicant'] if golden else None},
                    'applicants': roster}
        if interview != (self.path == '/api/interview-note'):
            raise RequestError('此考官類型無法提交這項紀錄。', 403)
        applicant, scores, notes = (body.get(key) for key in ('applicant', 'scores', 'notes'))
        if type(applicant) is not int or not 1 <= applicant <= 999_999_999 or not db.execute(
            'SELECT 1 FROM applicants WHERE id=?', (applicant,)
        ).fetchone():
            raise RequestError('找不到應試者。', 404)
        if interview:
            return self.save_interview_note(db, applicant, token, body.get('note'))
        if route == ('POST', '/api/golden'):
            with db:
                db.execute('BEGIN IMMEDIATE')
                if not db.execute('SELECT 1 FROM judges WHERE id=? AND token=?', (judge['id'], token)).fetchone():
                    raise RequestError('考官裝置已變更，請重新進入。', 401)
                if not db.execute('SELECT 1 FROM applicants WHERE id=?', (applicant,)).fetchone():
                    raise RequestError('應試者已移除，請更新名單。', 404)
                record_golden_vote(db, judge['id'], applicant)
            return {'goldenApplicant': applicant}
        if not isinstance(scores, list) or len(scores) != len(ITEMS) or any(
            type(score) is not int or not 1 <= score <= self.server.score_max for score in scores
        ):
            raise RequestError(f'五項分數都必須填寫 1 至 {self.server.score_max} 的整數。')
        if not isinstance(notes, list) or len(notes) not in (len(NOTES) - 1, len(NOTES)) or any(
            not isinstance(note, str) or len(note) > 1000 for note in notes
        ):
            raise RequestError('每個評語欄位最多 1000 字。')
        notes = ranked_notes(notes)
        if notes[3] and (notes[3] not in ADMISSION_VOICES or not notes[2] or
                         notes[3].replace(' ', '').lower() == ''.join(notes[2].split()).lower()):
            raise RequestError('請先選擇第一順位，兩個順位須為不同聲部。')
        golden = body.get('golden', False)
        if type(golden) is not bool:
            raise RequestError('Golden 選項格式有誤。')
        with db:
            db.execute('BEGIN IMMEDIATE')
            if not db.execute('SELECT 1 FROM applicants WHERE id=?', (applicant,)).fetchone():
                raise RequestError('應試者已移除，請更新名單。', 404)
            already_reviewed = db.execute(
                'SELECT 1 FROM reviews WHERE applicant=? AND judge=?', (applicant, judge['id'])
            ).fetchone() is not None
            cursor = db.execute('INSERT INTO reviews(applicant, judge, scores, notes) '
                       'SELECT ?, id, ?, ? FROM judges WHERE token=? '
                       'ON CONFLICT(applicant, judge) DO UPDATE SET scores=excluded.scores, '
                       'notes=excluded.notes, updated=CURRENT_TIMESTAMP',
                       (applicant, json.dumps(scores), json.dumps(notes, ensure_ascii=False), token))
            if not cursor.rowcount:
                raise RequestError('考官裝置已變更，請重新進入。', 401)
            if golden:
                record_golden_vote(db, judge['id'], applicant)
            db.execute('INSERT INTO review_log (applicant, applicant_name, judge, judge_name, scores, notes, submitted_at) '
                       'SELECT r.applicant, a.name, r.judge, j.name, r.scores, r.notes, r.updated FROM reviews r '
                       'JOIN applicants a ON a.id=r.applicant JOIN judges j ON j.id=r.judge '
                       'WHERE r.applicant=? AND r.judge=?', (applicant, judge['id']))
            total_judges = judge_count(db, 'audition')
            if (not already_reviewed and total_judges > 0
                    and not self.applicant_cancelled(db, applicant)
                    and db.execute('SELECT 1 FROM applicant_checkins WHERE applicant=?', (applicant,)).fetchone()):
                review_count = db.execute(
                    'SELECT COUNT(*) AS count FROM reviews WHERE applicant=?', (applicant,)
                ).fetchone()['count']
                if review_count >= total_judges:
                    db.execute('INSERT INTO finished_applicants VALUES (?) ON CONFLICT DO NOTHING', (applicant,))
        return {'ok': True}

    def review_log_page(self, db, before):
        details = 'scores, notes, submitted_at AS "submittedAt" FROM review_log '
        columns = ('SELECT id, applicant, applicant_name AS "applicantName", judge, judge_name AS "judgeName", ' + details)
        limit = REVIEW_LOG_PAGE_SIZE + 1
        if before is None:
            rows = db.execute(columns + 'ORDER BY id DESC LIMIT ?', (limit,)).fetchall()
        else:
            rows = db.execute(columns + 'WHERE id<? ORDER BY id DESC LIMIT ?', (before, limit)).fetchall()
        entries = [dict(row) for row in rows[:REVIEW_LOG_PAGE_SIZE]]
        for entry in entries:
            entry['scores'] = json.loads(entry['scores'])
            entry['notes'] = shared_notes(entry['notes'])
        return {'entries': entries, 'nextBefore': entries[-1]['id'] if len(rows) == limit else None}

    def update_timer(self, db, body):
        stage, duration, action = (body.get(key) for key in ('stage', 'durationSeconds', 'action'))
        if 'action' not in body and type(body.get('start')) is bool:
            action = 'start' if body['start'] else 'save'
        if stage not in QUEUE_STAGES or action not in ('start', 'save', 'pause', 'resume', 'reset'):
            raise RequestError('計時器操作有誤。')
        if action in ('start', 'save') and (type(duration) is not int or not 1 <= duration <= MAX_TIMER_SECONDS):
            raise RequestError('請設定 1 秒至 99 分 59 秒的計時長度。')
        with db:
            db.execute('BEGIN IMMEDIATE')
            timer = db.execute('SELECT * FROM judge_timers WHERE stage=?', (stage,)).fetchone()
            if not timer['enabled']:
                raise RequestError('這組計時器已關閉。', 409)
            now = time.time_ns() // 1_000_000
            running = timer['ends_at'] > now
            paused = timer['paused_ms']
            starting_new = action == 'start' and not running and not paused
            if action == 'reset':
                db.execute('UPDATE judge_timers SET ends_at=0, paused_ms=0, owner_judge=NULL WHERE stage=?', (stage,))
            elif action == 'pause' and running:
                db.execute('UPDATE judge_timers SET ends_at=0, paused_ms=? WHERE stage=?',
                           (timer['ends_at'] - now, stage))
            elif action == 'resume' and paused:
                db.execute('UPDATE judge_timers SET ends_at=?, paused_ms=0 WHERE stage=?',
                           (now + paused, stage))
            elif action in ('start', 'save'):
                if not running and not paused:
                    db.execute('UPDATE judge_timers SET duration_seconds=?, ends_at=?, owner_judge=NULL WHERE stage=?',
                               (duration, now + duration * 1000 if starting_new else 0,
                                stage))
                elif action == 'save':
                    raise RequestError('請在本輪結束或重置後修改時間。', 409)
            return judge_timer_status(db.execute('SELECT * FROM judge_timers WHERE stage=?', (stage,)).fetchone(),
                                      now)

    def save_interview_note(self, db, applicant, token, note):
        if not isinstance(note, str) or not 1 <= len(note.strip()) <= 1000 or '\x00' in note:
            raise RequestError('請填寫 1 至 1000 字的面談紀錄。')
        with db:
            db.execute('BEGIN IMMEDIATE')
            if not db.execute('SELECT 1 FROM applicants WHERE id=?', (applicant,)).fetchone():
                raise RequestError('應試者已移除，請更新名單。', 404)
            cursor = db.execute('INSERT INTO interview_notes(applicant, judge, note) '
                                'SELECT ?, id, ? FROM judges WHERE token=? '
                                'ON CONFLICT(applicant, judge) DO UPDATE SET note=excluded.note, '
                                'updated=CURRENT_TIMESTAMP', (applicant, note.strip(), token))
            if not cursor.rowcount:
                raise RequestError('考官裝置已變更，請重新進入。', 401)
            db.execute('INSERT INTO interview_log (applicant, applicant_name, judge, judge_name, note, submitted_at) '
                       'SELECT n.applicant, a.name, n.judge, j.name, n.note, n.updated FROM interview_notes n '
                       'JOIN applicants a ON a.id=n.applicant JOIN judges j ON j.id=n.judge '
                       'WHERE n.applicant=? AND j.token=?', (applicant, token))
        return {'ok': True}

    def update_judge_slots(self, db, count, stage):
        if stage not in tuple(JUDGE_OFFSETS):
            raise RequestError('請選擇考官類型。')
        minimum = 0 if stage == 'interview' else 1
        if type(count) is not int or not minimum <= count <= 99:
            raise RequestError(f'考官名額須為 {minimum} 至 99 位。')
        offset = JUDGE_OFFSETS[stage]
        with db:
            db.execute('BEGIN IMMEDIATE')
            used = db.execute('SELECT MAX(id)-? AS max_slot FROM judges WHERE id BETWEEN ? AND ?',
                              (offset, offset + 1, offset + 99)).fetchone()['max_slot']
            if used is not None and used > count:
                raise RequestError(f'{used} 號考官已登記，名額至少須保留到 {used} 位。', 409)
            if stage == 'interview':
                db.execute('INSERT INTO interview_settings VALUES (1, ?) '
                           'ON CONFLICT(id) DO UPDATE SET judges=excluded.judges', (count,))
            else:
                db.execute('UPDATE settings SET judges=?', (count,))
        return {'count': count}

    def check_event_header(self):
        expected = self.headers.get('X-Choir-Event')
        if expected is None and self.event['id'] == FIRST_EVENT:
            return
        if expected != self.event['id']:
            raise RequestError('目前場次已切換，請重新整理後再操作。', 409)

    def save_questionnaire_supplement(self, db, token, body):
        content, previous = body.get('supplement'), body.get('previous')
        if not isinstance(content, str) or len(content.encode('utf-16-le', errors='surrogatepass')) // 2 > MAX_SUPPLEMENT_LENGTH or '\x00' in content:
            raise RequestError(f'補充說明最多 {MAX_SUPPLEMENT_LENGTH:,} 字。')
        if not isinstance(previous, str):
            raise RequestError('請重新載入問卷後再儲存。')
        content = content.strip()
        with db:
            db.execute('BEGIN IMMEDIATE')
            applicant = self.applicant_session(db, token)['id']
            saved = questionnaire_supplement(db, applicant)
            if saved != previous and saved != content:
                raise RequestError('補充說明已在其他頁面更新，請重新載入問卷後再儲存。', 409)
            if content:
                db.execute('INSERT INTO questionnaire_supplements VALUES (?, ?) '
                           'ON CONFLICT(applicant) DO UPDATE SET content=excluded.content', (applicant, content))
            else:
                db.execute('DELETE FROM questionnaire_supplements WHERE applicant=?', (applicant,))
        return {'supplement': content}

    def applicant_login(self, db, email, phone):
        error = '找不到符合的報名資料，請核對報名時填寫的電子郵件和手機號碼。'
        if not email or not phone:
            raise RequestError(error, 401)
        credential = (email, phone)
        token = 'applicant:' + secrets.token_urlsafe(32)
        now = int(time.time())
        with db:
            db.execute('BEGIN IMMEDIATE')
            matches = list(db.execute('SELECT a.id, a.name FROM applicant_credentials c '
                                      'JOIN applicants a ON a.id=c.applicant WHERE c.email=? AND c.phone=? LIMIT 2',
                                      credential))
            if not matches:
                raise RequestError(error, 401)
            if len(matches) > 1:
                raise RequestError('電子郵件與手機號碼對應多筆報名資料，請洽工作人員協助報到。', 401)
            record = matches[0]
            db.execute('DELETE FROM applicant_sessions WHERE expires<=?', (now,))
            db.execute('INSERT INTO applicant_sessions VALUES (?, ?, ?, ?, ?)',
                       (secret_digest(token), record['id'], record['name'],
                        secret_digest(json.dumps(credential)), now + APPLICANT_SESSION_SECONDS))
        return {'id': record['id'], 'token': token}

    def applicant_session(self, db, token):
        record = db.execute('SELECT a.*, s.name AS "sessionName", s.credential FROM applicant_sessions s '
                            'JOIN applicants a ON a.id=s.applicant WHERE s.digest=? AND s.expires>?',
                            (secret_digest(token), int(time.time()))).fetchone() if token.startswith('applicant:') else None
        if (not record or record['name'] != record['sessionName'] or not hmac.compare_digest(
            secret_digest(json.dumps(applicant_credential(record['answers']))), record['credential']
        )):
            raise RequestError('請重新登入面試者專區。', 401)
        return record

    def update_questionnaire_fields(self, db, changes):
        if not isinstance(changes, dict) or any(type(visible) is not bool for visible in changes.values()):
            raise RequestError('問卷欄位顯示設定格式有誤。')
        with db:
            db.execute('BEGIN IMMEDIATE')
            visibility = questionnaire_visibility(db)
            fields = questionnaire_fields(db, visibility)
            if not changes.keys() <= {field['key'] for field in fields}:
                raise RequestError('匯入欄位已更新，請重新整理後再編輯。', 409)
            for key, visible in changes.items():
                db.execute('INSERT INTO questionnaire_visibility VALUES (?, ?) '
                           'ON CONFLICT(field) DO UPDATE SET visible=excluded.visible', (key, int(visible)))
        return {'ok': True}

    def photo(self, db, applicant):
        record = db.execute(
            'SELECT jpeg FROM applicant_photos WHERE applicant=?', (applicant,)).fetchone()
        if record is None:
            record = db.execute('SELECT jpeg FROM applicant_submitted_photos WHERE applicant=?', (applicant,)).fetchone()
        if record is None:
            raise RequestError('尚未上傳照片。', 404)
        return record['jpeg']

    def upload_photo(self, db, applicant, token, body):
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

    def check_in(self, db, number, token=None):
        with db:
            db.execute('BEGIN IMMEDIATE')
            if token is not None:
                if self.applicant_session(db, token)['id'] != number:
                    raise RequestError('請重新登入面試者專區。', 401)
            elif not db.execute('SELECT 1 FROM applicants WHERE id=?', (number,)).fetchone():
                raise RequestError('名單中找不到這位應試者。', 404)
            checkin = db.execute('SELECT number FROM applicant_checkins WHERE applicant=?', (number,)).fetchone()
            if self.applicant_cancelled(db, number):
                return {'cancelled': True, 'queueNumber': checkin['number'] if checkin else None}
            if checkin:
                return {'queueNumber': checkin['number']}
            next_number = db.execute(
                'SELECT COALESCE(MAX(number), 0) + 1 AS number FROM applicant_checkins'
            ).fetchone()['number']
            db.execute('INSERT INTO applicant_checkins(applicant, number) VALUES (?, ?)', (number, next_number))
        return {'queueNumber': next_number}

    def applicant_cancelled(self, db, number):
        return db.execute('SELECT 1 FROM cancelled_applicants WHERE applicant=?', (number,)).fetchone() is not None

    def update_applicant_status(self, db, body):
        if 'finished' in body:
            number, finished = body.get('applicant'), body['finished']
            if type(number) is not int or not 1 <= number <= 999_999_999 or type(finished) is not bool or 'cancelled' in body:
                raise RequestError('請提供有效的應試者及狀態。')
            with db:
                db.execute('BEGIN IMMEDIATE')
                if finished:
                    if self.applicant_cancelled(db, number) or not db.execute(
                            'SELECT 1 FROM applicant_checkins WHERE applicant=?', (number,)).fetchone():
                        raise RequestError('只能為已報到且未取消的應試者標記面試結束。', 409)
                    db.execute('INSERT INTO finished_applicants VALUES (?) ON CONFLICT DO NOTHING', (number,))
                else:
                    db.execute('DELETE FROM finished_applicants WHERE applicant=?', (number,))
            return {'finished': finished}
        number, cancelled = body.get('applicant'), body.get('cancelled')
        if type(number) is not int or not 1 <= number <= 999_999_999 or type(cancelled) is not bool:
            raise RequestError('請提供有效的應試者及狀態。')
        with db:
            db.execute('BEGIN IMMEDIATE')
            if not db.execute('SELECT 1 FROM applicants WHERE id=?', (number,)).fetchone():
                raise RequestError('名單中找不到這位應試者。', 404)
            if cancelled:
                db.execute('DELETE FROM finished_applicants WHERE applicant=?', (number,))
                db.execute('INSERT INTO cancelled_applicants VALUES (?) ON CONFLICT DO NOTHING', (number,))
                for stage, (current, progress) in stage_queue_states(db).items():
                    if current == number:
                        progress.pop('undo', None)
                        save_stage_queue(db, stage, None, progress)
            else:
                db.execute('DELETE FROM cancelled_applicants WHERE applicant=?', (number,))
        return {'cancelled': cancelled}

    def update_queue(self, db, body):
        stage, action = body.get('stage'), body.get('action')
        if stage not in QUEUE_STAGES:
            raise RequestError('請選擇面試或試唱。')
        if action not in ('advance', 'skip', 'return', 'rejoin', 'undo') or type(body.get('revision')) is not int:
            raise RequestError('請提供有效的叫號操作。')
        with db:
            db.execute('BEGIN IMMEDIATE')
            people = queue_people(db)
            current, progress = stage_queue_states(db)[stage]
            if progress['revision'] != body['revision']:
                raise RequestError('叫號進度已更新，請確認目前號碼後再操作。', 409)
            if action == 'undo':
                previous = progress.pop('undo', None)
                if previous is None:
                    raise RequestError('目前沒有可撤銷的叫號操作。', 409)
                current = previous['current'] if previous['current'] in people else None
                progress.update(previous['progress'])
                save_stage_queue(db, stage, current, progress)
                return queue_status(db)
            skipped = progress['skipped']
            progress['undo'] = {
                'action': action, 'current': current,
                'progress': {'calls': progress['calls'], 'completed': progress['completed'].copy(),
                             'skipped': skipped.copy()},
            }
            if action in ('return', 'rejoin'):
                number = body.get('applicant')
                if type(number) is not int or number not in people or number == current:
                    raise RequestError('這位應試者目前無法加入佇列。', 409)
                if action == 'rejoin':
                    if number not in progress['completed']:
                        raise RequestError('這位應試者須從過號名單插入候位，或已在候位佇列。', 409)
                    progress['completed'].remove(number)
                else:
                    if str(number) not in skipped or skipped[str(number)] is not None:
                        raise RequestError('這位應試者目前無法從過號名單插入。', 409)
                    if 'before' not in body or (body['before'] is not None and type(body['before']) is not int):
                        raise RequestError('請選擇插入位置。')
                    before = body['before']
                    order = queue_order(people, current, progress)
                    if before is not None and before not in order:
                        raise RequestError('插入位置已變更，請重新選擇。', 409)
                    order.insert(len(order) if before is None else order.index(before), number)
                    for offset, candidate in enumerate(order):
                        if str(candidate) in skipped:
                            skipped[str(candidate)] = progress['calls'] + offset
            else:
                order = queue_order(people, current, progress)
                upcoming = order[0] if order else None
                if action == 'skip':
                    if current not in people:
                        raise RequestError('目前沒有可過號的應試者。', 409)
                    skipped[str(current)] = None
                elif current in people:
                    progress['completed'].append(current)
                elif upcoming is None:
                    raise RequestError('目前沒有可叫號的應試者。', 409)
                current = upcoming
                if current is not None:
                    skipped.pop(str(current), None)
                    progress['calls'] += 1
            save_stage_queue(db, stage, current, progress)
            return queue_status(db)

    def default_role_password(self, role):
        if role == 'leader':
            return self.server.results_password
        if role == 'admin':
            return self.server.admin_key
        return self.server.judge_password

    def matches_password(self, password, role, settings):
        if not isinstance(password, str):
            return False
        column, _ = PASSWORD_ROLES[role]
        stored_hash = settings[column]
        if stored_hash:
            return verify_hashed_password(password, stored_hash)
        return hmac.compare_digest(password.encode(), self.default_role_password(role).encode())

    def verify_leader_password(self, password, status=403):
        settings = self.leader_settings()
        with self.server.results_limit.verify(self.client_address[0], '密碼驗證次數過多，請稍後再試。'):
            if not self.matches_password(password, 'leader', settings):
                raise RequestError('團長密碼有誤。', status)

    def verify_operations_password(self, password, operation=None):
        settings = self.leader_settings()
        if operation is not None and not settings['requirements'].get(operation, True):
            return
        with self.server.results_limit.verify(self.client_address[0], '密碼驗證次數過多，請稍後再試。'):
            if not self.matches_password(password, 'leader', settings):
                raise RequestError('團長密碼有誤。', 403)

    def update_leader_password(self, token, body):
        self.verify_leader_password(body.get('currentPassword'))
        target = body.get('target', 'leader')
        if target not in PASSWORD_ROLES:
            raise RequestError('請選擇要設定的密碼項目。')
        column, title = PASSWORD_ROLES[target]
        settings = self.leader_settings()
        reset = body.get('reset') is True
        if reset:
            candidate = self.default_role_password(target)
            new_hash = None
        else:
            candidate = body.get('newPassword')
            if (not isinstance(candidate, str) or not 1 <= len(candidate) <= 128
                    or not candidate.strip() or any(ord(char) < 32 for char in candidate)):
                raise RequestError(f'新{title}須為 1 至 128 字的非空白字串。')
            new_hash = hash_leader_password(candidate)
        if target == 'leader':
            if (self.matches_password(candidate, 'admin', settings)
                    or self.matches_password(candidate, 'judge', settings)
                    or (getattr(self.server, 'demo', False) and hmac.compare_digest(candidate.encode(), b'demo'))):
                raise RequestError('團長密碼須與工作人員密碼及考官密碼不同。')
        elif self.matches_password(candidate, 'leader', settings):
            raise RequestError(f'{title}須與團長密碼不同。')
        with self.catalog_db() as db, db:
            db.execute('BEGIN IMMEDIATE')
            db.execute(f'UPDATE leader_settings SET {column}=? WHERE singleton=1', (new_hash,))
            updated = load_leader_settings(db)
        if target == 'leader':
            keep = secret_digest(token)
            with self.server.leader_session_lock:
                self.server.leader_sessions = {k: v for k, v in self.server.leader_sessions.items() if k == keep}
        elif target == 'admin':
            with self.server.admin_session_lock:
                self.server.admin_sessions.clear()
        payload = self.leader_settings_payload(updated)
        return {
            'target': target,
            'hasCustomPassword': payload['hasCustomPassword'],
            'customPasswords': payload['customPasswords'],
        }

    def update_leader_requirements(self, body):
        requirements = body.get('requirements')
        if not isinstance(requirements, dict) or any(
            key not in PASSWORD_OPERATION_KEYS or type(value) is not bool
            for key, value in requirements.items()
        ):
            raise RequestError('請提供有效的項目密碼設定。')
        with self.catalog_db() as db, db:
            db.execute('BEGIN IMMEDIATE')
            current = load_leader_settings(db)['requirements']
            updated = {key: requirements.get(key, current[key]) for key in PASSWORD_OPERATION_KEYS}
            db.execute('UPDATE leader_settings SET requirements=? WHERE singleton=1',
                       (json.dumps(updated, ensure_ascii=False),))
            settings = load_leader_settings(db)
        return self.leader_settings_payload(settings)

    def unlock_results(self, db, body):
        if body.get('finished') is not True:
            raise RequestError('請先確認本場測試已結束。')
        self.verify_operations_password(body.get('password'), 'results_unlock')
        with self.server.results_lock, db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('INSERT INTO results_unlock VALUES (1) ON CONFLICT(singleton) DO NOTHING')
        return {'resultsUnlocked': True}

    def results_unlocked(self, db):
        return db.execute('SELECT 1 FROM results_unlock WHERE singleton=1').fetchone() is not None

    def save_admissions(self, db, body):
        admissions = body.get('admissions')
        if not isinstance(admissions, dict) or any(
            not re.fullmatch(r'[1-9][0-9]{0,8}', number) or voice not in ADMISSION_VOICES
            for number, voice in admissions.items()
        ):
            raise RequestError('請確認受試編號並為每位錄取者選擇最終聲部。')
        with db:
            db.execute('BEGIN IMMEDIATE')
            if not self.results_unlocked(db):
                raise RequestError('請重新解鎖評分總表。', 403)
            saved = admission_list(db)
            saved_seconds = saved['admissionSecondVoices']
            editing_seconds = 'admissionSecondVoices' in body
            if body.get('previous') != saved['admissions'] or (
                editing_seconds and body.get('previousSecondVoices') != saved_seconds
            ):
                raise RequestError('錄取名單已更新，請重新整理後再編輯。', 409)
            second_voices = body['admissionSecondVoices'] if editing_seconds else {
                number: voice for number, voice in saved_seconds.items() if number in admissions
            }
            if not isinstance(second_voices, dict) or any(
                number not in admissions or voice not in ADMISSION_VOICES or voice == admissions[number]
                for number, voice in second_voices.items()
            ):
                raise RequestError('第二順位須為不同於第一順位的聲部，或留空。')
            ids = {str(row['id']) for row in db.execute('SELECT id FROM applicants')}
            if not admissions.keys() <= ids:
                raise RequestError('名單有不存在的受試編號，請重新整理。')
            db.execute('DELETE FROM admissions')
            for number, voice in admissions.items():
                db.execute('INSERT INTO admissions(applicant, voice, second_voice) VALUES (?, ?, ?)',
                           (int(number), voice, second_voices.get(number)))
        return {'admissions': admissions, 'admissionSecondVoices': second_voices}

    def result_judges(self, db):
        return [judge_slot(row) for row in db.execute(
            "SELECT id, name, token LIKE 'released:%' AS released FROM judges ORDER BY id")]

    def result_records(self, db, applicant=None):
        parameters = () if applicant is None else (applicant,)
        reviews_where = '' if applicant is None else 'WHERE r.applicant=? '
        reviews = {}
        for row in db.execute(
            'SELECT r.*, g.applicant IS NOT NULL AS golden FROM reviews r '
            'LEFT JOIN golden_votes g ON g.judge=r.judge AND g.applicant=r.applicant '
            f'{reviews_where}ORDER BY r.judge', parameters
        ):
            review = dict(row)
            review['golden'] = bool(review['golden'])
            review['scores'] = json.loads(review['scores'])
            review['notes'] = shared_notes(review['notes'])
            reviews.setdefault(row['applicant'], []).append(review)
        votes_where = '' if applicant is None else 'WHERE applicant=? '
        golden_counts = {row['applicant']: row['votes'] for row in db.execute(
            f'SELECT applicant, COUNT(*) AS votes FROM golden_votes {votes_where}GROUP BY applicant', parameters)}
        return reviews, golden_counts

    def staff_questionnaire(self, db, applicant):
        db.execute('BEGIN')
        person = db.execute('SELECT id, name, answers FROM applicants WHERE id=?', (applicant,)).fetchone()
        if not person:
            raise RequestError('找不到這位應試者。', 404)
        result = {**visible_questionnaire(person, questionnaire_visibility(db)),
                  'supplement': questionnaire_supplement(db, applicant)}
        if self.results_unlocked(db):
            reviews, golden_counts = self.result_records(db, applicant)
            result['results'] = {'judges': self.result_judges(db),
                                 'reviews': reviews.get(applicant, []), 'goldenCount': golden_counts.get(applicant, 0)}
        return result

    def results(self, db):
        db.execute('BEGIN')
        unlocked = self.results_unlocked(db)
        judges = self.result_judges(db)
        timers = staff_timer_status(db)
        result = {'completionMessage': completion_message(db), 'judges': judges, 'queues': queue_status(db), 'judgeCount': judge_count(db),
                  'timerSettings': {stage: timer['enabled'] for stage, timer in timers.items()}, 'timers': timers,
                  'questionnaireFields': questionnaire_fields(db, questionnaire_visibility(db)),
                  'interviewCount': judge_count(db, 'interview'), 'resultsUnlocked': unlocked,
                  'passwordRequirements': self.leader_settings()['requirements']}
        roster = applicant_roster(db)
        if not unlocked:
            return {**result, 'applicants': roster}
        reviews, golden_counts = self.result_records(db)
        applicants = []
        for row in roster:
            entries = reviews.get(row['id'], [])
            means = [sum(entry['scores'][i] for entry in entries) / len(entries)
                     for i in range(len(ITEMS))] if entries else None
            total = sum(sum(entry['scores']) for entry in entries) / len(entries) if entries else None
            applicants.append(dict(row) | {'reviews': entries, 'means': means, 'total': total,
                                           'goldenCount': golden_counts.get(row['id'], 0)})
        return {**result, 'applicants': applicants, **admission_list(db)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', default=8000, type=int)
    parser.add_argument('--judges', type=int, help='新場次初始名額，可在招生管理中調整')
    parser.add_argument('--score-max', default=10, type=int)
    parser.add_argument('--db', type=Path)
    parser.add_argument('--applicant-fields', type=Path, help='應試者可查閱的問卷欄位標題 JSON 陣列')
    parser.add_argument('--demo', action='store_true')
    parser.add_argument('--render', action='store_true', help='要求 PostgreSQL 與正式場次密碼')
    args = parser.parse_args()
    database_url = os.environ.get('DATABASE_URL', '').strip() if not args.demo and not args.db else ''
    if args.render and not database_url:
        parser.error('Render 部署須設定 DATABASE_URL，並使用 PostgreSQL 正式模式。')
    if (args.judges is not None and not 1 <= args.judges <= 99) or not 2 <= args.score_max <= 100:
        parser.error('考官人數須為 1–99，單項滿分須為 2–100。')
    password_file = ROOT / 'data/passwords.json'
    try:
        passwords = {} if args.render else json.loads(password_file.read_text(encoding='utf-8'))
        if not isinstance(passwords, dict) or any(
            key not in ('admin', 'judge', 'results') or not isinstance(value, str) or not value.strip()
            for key, value in passwords.items()
        ):
            raise ValueError()
    except FileNotFoundError:
        passwords = {}
    except (OSError, ValueError):
        parser.error('無法讀取 data/passwords.json，請確認 admin、judge 與 results 為非空白字串。')
    admin_password = passwords.get('admin') or os.environ.get('CHOIR_ADMIN_KEY')
    judge_password = passwords.get('judge') or (None if args.demo else os.environ.get('CHOIR_JUDGE_PASSWORD'))
    results_password = passwords.get('results') or os.environ.get('CHOIR_RESULTS_PASSWORD')
    if args.render and not all(value and value.strip() for value in
                               (admin_password, judge_password, results_password)):
        parser.error('Render 部署須設定 CHOIR_ADMIN_KEY、CHOIR_JUDGE_PASSWORD 與 CHOIR_RESULTS_PASSWORD。')
    if results_password and results_password in (admin_password, judge_password, 'demo' if args.demo else None):
        parser.error('團長密碼須與管理密碼及考官密碼不同。')
    applicant_fields = None
    if args.applicant_fields:
        try:
            applicant_fields = json.loads(args.applicant_fields.read_text(encoding='utf-8'))
        except (OSError, ValueError) as exc:
            parser.error(f'無法讀取問卷欄位設定：{exc}')
        if not isinstance(applicant_fields, list) or any(
            not isinstance(field, str) or not field.strip() for field in applicant_fields
        ):
            parser.error('問卷欄位設定須為非空白標題的 JSON 字串陣列。')
    pool = None
    if database_url:
        try:
            import psycopg  # noqa: F401
            import psycopg_pool  # noqa: F401
        except ImportError:
            parser.error('使用 PostgreSQL 前請執行 pip install -r requirements.txt。')
    else:
        args.db = args.db or ROOT / ('data/demo-2027.sqlite3' if args.demo else 'data/auditions.sqlite3')
        args.db.parent.mkdir(parents=True, exist_ok=True)

    def connect_db():
        return PostgresConnection(pool) if pool is not None else connect(args.db)

    events = EventDatabases(connect_db, args.db, args.score_max, args.judges or 3)
    database_stage = '連線及設定工作階段'
    try:
        if database_url:
            pool = create_postgres_pool(database_url)
        with closing(connect_db()) as db:
            database_stage = '初始化資料庫結構與場次設定'
            if not database_url:
                initialize(db)
                db.commit()
            with db:
                db.execute('BEGIN IMMEDIATE')
                if database_url:
                    db.execute('CREATE SCHEMA IF NOT EXISTS choir_auditions')
                    initialize(db)
                for judge in db.execute("SELECT id FROM judges "
                                        "WHERE token NOT LIKE 'staff:%' AND token NOT LIKE 'released:%'"):
                    db.execute('UPDATE judges SET token=? WHERE id=?',
                               ('released:' + secrets.token_urlsafe(32), judge['id']))
                db.execute('CREATE TABLE IF NOT EXISTS settings(score_max INTEGER NOT NULL, judges INTEGER NOT NULL)')
                config = db.execute('SELECT score_max FROM settings').fetchone()
                if config and config['score_max'] != args.score_max:
                    parser.error('此資料庫已固定評分尺度。請使用原設定或另開資料庫。')
                if not config:
                    db.execute('INSERT INTO settings VALUES (?, ?)',
                               (args.score_max, args.judges or (3 if args.demo else 0)))
                initialize_event_catalog(db)
                events.upgrade_event_tables(db)
            if not config and args.demo:
                store_roster(db, (ROOT / 'demo.csv').read_text(encoding='utf-8'))
    except sqlite3.Error as exc:
        if pool is not None:
            pool.close()
        if database_url:
            parser.error(f'PostgreSQL 啟動失敗（{database_stage}）：{postgres_startup_error(exc)}。')
        parser.error('無法連線或初始化資料庫，請確認資料庫連線設定、連線權限及服務狀態。')
    pool_lifetime = closing(pool) if pool is not None else nullcontext()
    with pool_lifetime, ThreadingHTTPServer((args.host, args.port), Handler) as server:
        server.events = events
        server.score_max = args.score_max
        server.demo = args.demo
        server.applicant_fields = None if applicant_fields is None else frozenset(map(normalize, applicant_fields))
        server.applicant_limit = LoginAttemptLimit()
        server.render = args.render
        server.staff_limit = LoginAttemptLimit()
        server.admin_sessions = {}
        server.admin_session_lock = threading.Lock()
        server.leader_sessions = {}
        server.leader_session_lock = threading.Lock()
        server.results_limit = LoginAttemptLimit()
        server.results_lock = threading.Lock()
        server.results_password = results_password or ('demo-results' if args.demo else secrets.token_urlsafe(18))
        server.judge_password = judge_password or ('demo' if args.demo else secrets.token_urlsafe(18))
        server.admin_key = admin_password or ('demo' if args.demo else secrets.token_urlsafe(18))
        print(f'招生評分系統 http://{args.host}:{server.server_port}', flush=True)
        if not admin_password:
            print(f'管理密碼：{server.admin_key}', flush=True)
        if not judge_password:
            print(f'面試官密碼：{server.judge_password}', flush=True)
        if not results_password:
            print(f'團長密碼：{server.results_password}', flush=True)
        server.serve_forever()


if __name__ == '__main__':
    main()
