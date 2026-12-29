import io
import json
import sqlite3
import sys
import tempfile
import threading
import unittest
from contextlib import ExitStack, closing, contextmanager
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import server


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.path = Path(temporary.name) / 'test.sqlite3'
        self.event = {'id': 'default', 'name': '測試場次'}
        with closing(server.connect(self.path)) as db:
            server.initialize(db)
            db.execute('CREATE TABLE settings(score_max INTEGER NOT NULL, judges INTEGER NOT NULL)')
            db.execute('INSERT INTO settings VALUES (10, 3)')
            server.initialize_event_catalog(db)
            db.commit()
        self.settings = SimpleNamespace(
            events=self, render=True, applicant_limit=server.LoginAttemptLimit(),
            results_limit=server.LoginAttemptLimit(), admin_key='admin-test',
            results_password='operations-test', applicant_fields=None,
            results_lock=threading.Lock(), admin_session_lock=threading.Lock(),
            admin_sessions={}, leader_session_lock=threading.Lock(), leader_sessions={},
            staff_limit=server.LoginAttemptLimit(), judge_password='judge-test',
        )
        status, result, _ = self.request('POST', '/api/staff-access', {'password': 'admin-test'})
        self.assertEqual(status, 200)
        self.admin_token = result['token']

    @contextmanager
    def active(self):
        with closing(server.connect(self.path)) as db:
            yield db, self.event

    def request(self, method, path, body=None, token=None, etag=None, origin=None):
        request = server.Handler.__new__(server.Handler)
        request.command = method
        request.path = path
        request.server = self.settings
        request.client_address = ('127.0.0.1', 0)
        request.headers = Message()
        request.headers['X-Choir-Event'] = self.event['id']
        if token:
            request.headers['Authorization'] = 'Bearer ' + token
        if etag:
            request.headers['If-None-Match'] = etag
        if origin:
            request.headers['Origin'] = origin
        if body is not None:
            payload = json.dumps(body).encode()
            request.headers['Content-Type'] = 'application/json'
            request.headers['Content-Length'] = str(len(payload))
            request.rfile = io.BytesIO(payload)
        request.wfile = io.BytesIO()
        headers = {}
        request.send_response = lambda status: headers.update(status=status)
        request.send_header = lambda key, value: headers.update({key: value})
        request.end_headers = lambda: None
        request.handle_request()
        content = request.wfile.getvalue()
        if headers.get('Content-Type', '').startswith('application/json'):
            content = json.loads(content)
        return headers['status'], content, headers

    def import_roster(self, csv, **options):
        return self.request('POST', '/api/import',
                            {'csv': csv, 'password': 'operations-test', **options}, self.admin_token)

    def test_existing_event_upgrades_completion_tables(self):
        events = server.EventDatabases(lambda: server.connect(self.path), self.path, 10, 3)
        event = events.manage('POST', {'action': 'create', 'name': '第二場'})['event']
        events.manage('POST', {'action': 'activate', 'event': event['id'], 'previous': 'default'})
        with events.active() as (db, _):
            server.store_roster(db, '受試編號,姓名\n1,乙\n')
            # Simulate the schema before v1.31.0 in this temporary event.
            db.execute('DROP TABLE finished_applicants')
            db.execute('DROP TABLE completion_message')
        self.settings.events = events
        self.event = event
        with self.active() as (catalog, _):
            events.upgrade_event_tables(catalog)
        status, results, _ = self.request('GET', '/api/results', token=self.admin_token)
        self.assertEqual(status, 200)
        self.assertEqual(results['completionMessage'], server.DEFAULT_COMPLETION_MESSAGE)
        self.assertFalse(results['applicants'][0]['finished'])
        self.assertEqual(results['applicants'][0]['name'], '乙')

    def test_completion_message(self):
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名,手機,信箱\n1,甲,0912345678,a@example.com\n')
        token = self.request('POST', '/api/applicant', {'email': 'a@example.com', 'phone': '0912345678'})[1]['token']

        def message(path='/api/applicant-session'):
            return self.request('GET', path, token=token)[1]['completionMessage']

        def finish(value):
            return self.request('POST', '/api/applicant-status', {'applicant': 1, 'finished': value}, self.admin_token)[0]

        self.assertIsNone(message())
        self.assertEqual(finish(True), 409)
        self.assertEqual(self.request('POST', '/api/applicant-check-in', {}, token)[0], 200)
        self.assertEqual(finish(True), 200)
        self.assertEqual(message(), server.DEFAULT_COMPLETION_MESSAGE)
        self.assertTrue(self.request('GET', '/api/results', token=self.admin_token)[1]['applicants'][0]['finished'])
        self.assertEqual(self.request('GET', '/api/results', token=self.admin_token)[1]['applicants'][0]['email'],
                         'a@example.com')
        path = '/api/completion-message'
        payload = {'message': '謝謝參與', 'password': 'wrong'}
        self.assertEqual(self.request('POST', path, payload, self.admin_token)[0], 403)
        self.assertEqual(message(), server.DEFAULT_COMPLETION_MESSAGE)
        payload['password'] = 'operations-test'
        self.assertEqual(self.request('POST', path, payload, token)[0], 401)
        self.assertEqual(self.request('POST', path, payload, self.admin_token)[0], 200)
        self.assertEqual(message('/api/applicant'), payload['message'])
        self.assertEqual(message(), payload['message'])
        self.assertEqual(finish(False), 200)
        self.assertIsNone(message())

    def test_share_link_requires_staff_and_returns_only_the_selected_entry(self):
        endpoint = '/api/share-links'
        origin = 'http://192.0.2.10:8000'
        self.assertEqual(self.request('POST', endpoint, {'path': '/home'}, origin=origin)[0], 401)
        self.assertEqual(self.request('POST', endpoint, {'path': '/home'}, self.admin_token)[0], 400)
        self.assertEqual(self.request('POST', endpoint, {'path': '/home'}, self.admin_token,
                                      origin=origin + '/staff')[0], 400)
        self.assertEqual(self.request('POST', endpoint, {'path': '/staff'}, self.admin_token, origin=origin)[0], 400)

        matrices = []
        for path in ('/home', '/applicant/'):
            with self.subTest(path=path):
                status, result, _ = self.request('POST', endpoint, {'path': path}, self.admin_token, origin=origin)
                self.assertEqual(status, 200)
                self.assertEqual(set(result), {'url', 'modules'})
                self.assertEqual(result['url'], origin + path)
                modules = result['modules']
                self.assertTrue(all(len(row) == len(modules) for row in modules))
                self.assertFalse(any(any(row) for row in modules[:4]))
                self.assertTrue(any(any(row) for row in modules))
                matrices.append(modules)
        self.assertNotEqual(*matrices)

    def test_public_recruitment_and_applicant_pages_do_not_link_to_staff(self):
        for path in ('/', '/applicant/', '/applicant/questionnaire/', '/applicant/queue/', '/queue'):
            with self.subTest(path=path):
                status, html, _ = self.request('GET', path)
                self.assertEqual(status, 200)
                for entry in (b'href="/home', b'href="/staff', b'href="/leader', b'href="/judge'):
                    self.assertNotIn(entry, html)

        _, recruitment, _ = self.request('GET', '/')
        self.assertIn(b'src="/audition-2027.png"', recruitment)
        self.assertIn(b'href="/applicant/"', recruitment)
        self.assertNotIn(b'forms.gle', recruitment)
        for path in ('/applicant/', '/applicant/questionnaire/'):
            _, html, _ = self.request('GET', path)
            self.assertIn(b'class="brand" href="/applicant/"', html)
        status, poster, headers = self.request('GET', '/audition-2027.png')
        self.assertEqual(status, 200)
        self.assertEqual(headers['Content-Type'], 'image/png')
        self.assertTrue(poster.startswith(b'\x89PNG'))

    def test_staff_home_links_to_all_four_entries(self):
        for path in ('/home', '/home/'):
            status, html, _ = self.request('GET', path)
            self.assertEqual(status, 200)
            self.assertIn(b'href="/staff"', html)
            self.assertIn(b'href="/leader"', html)
            self.assertIn(b'href="/judge?stage=audition"', html)
            self.assertIn(b'href="/judge?stage=interview"', html)
            self.assertIn(b'href="/applicant/"', html)

    def test_import_previews_read_only_and_rejects_stale_confirmation(self):
        csv = '受試編號,姓名\n1,甲\n'
        status, plan, _ = self.import_roster(csv, preview=True)
        self.assertEqual(status, 200)
        self.assertEqual(plan['entries'], [{'id': 1, 'name': '甲', 'action': 'new'}])
        with self.active() as (db, _):
            self.assertEqual(db.execute('SELECT COUNT(*) AS count FROM applicants').fetchone()['count'], 0)
        self.assertEqual(self.import_roster(csv)[0], 400)
        self.assertEqual(self.import_roster(csv, fingerprint=plan['fingerprint'])[0], 200)
        self.assertEqual(self.import_roster(csv, fingerprint=plan['fingerprint'])[0], 409)
        self.assertEqual(self.import_roster(csv, preview=True)[1]['entries'][0]['action'], 'unchanged')

    def test_preview_rejects_unsafe_name_change(self):
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名\n1,甲\n')
            server.Handler.__new__(server.Handler).check_in(db, 1)
        status, result, _ = self.import_roster('受試編號,姓名\n1,乙\n', preview=True)
        self.assertEqual(status, 400)
        self.assertIn('編號 1', result['error'])

    def test_login_requires_both_values_on_one_row_and_rechecks_session(self):
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名,手機,信箱\n'
                                '1,甲,0912345678,a@example.com\n'
                                '2,乙,0987654321,b@example.com\n')
        for payload in ({'email': 'a@example.com'}, {'phone': '0912345678'},
                        {'email': 'a@example.com', 'phone': '0987654321'}):
            self.assertEqual(self.request('POST', '/api/applicant', payload)[0], 401)
        status, result, _ = self.request('POST', '/api/applicant',
                                         {'email': ' A@EXAMPLE.COM ', 'phone': '+886 912-345-678'})
        self.assertEqual(status, 200)
        self.assertEqual(result['id'], 1)
        self.assertEqual(self.request('GET', '/api/applicant-session', token=result['token'])[0], 200)
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名,手機,信箱\n1,甲,0912345679,a@example.com\n')
        self.assertEqual(self.request('GET', '/api/applicant-session', token=result['token'])[0], 401)

    def test_render_limit_does_not_block_another_email_behind_same_proxy(self):
        for _ in range(server.LOGIN_ATTEMPTS_PER_IP):
            status, _, _ = self.request('POST', '/api/applicant', {'email': 'a@example.com'})
            self.assertEqual(status, 401)
        self.assertEqual(self.request('POST', '/api/applicant', {'email': 'a@example.com'})[0], 429)
        self.assertEqual(self.request('POST', '/api/applicant', {'email': 'b@example.com'})[0], 401)

    def test_admin_password_is_not_an_api_token_and_logout_revokes_session(self):
        csv = '受試編號,姓名\n1,甲\n'
        self.assertEqual(self.request('POST', '/api/import', {'csv': csv}, 'admin-test')[0], 401)
        self.assertEqual(self.import_roster(csv, preview=True)[0], 200)
        self.assertEqual(self.request('POST', '/api/staff-logout', {}, self.admin_token)[0], 200)
        self.assertEqual(self.import_roster(csv, preview=True)[0], 401)

    def test_results_lock_persists_in_database(self):
        result = self.request('POST', '/api/results-unlock',
                              {'finished': True, 'password': 'operations-test'}, self.admin_token)
        self.assertEqual(result[0], 200)
        with self.active() as (db, _):
            self.assertTrue(server.Handler.__new__(server.Handler).results_unlocked(db))
        self.assertEqual(self.request('POST', '/api/results-lock', {}, self.admin_token)[0], 200)
        with self.active() as (db, _):
            self.assertFalse(server.Handler.__new__(server.Handler).results_unlocked(db))

    def test_event_archive_and_restore_keep_roster_isolated(self):
        events = server.EventDatabases(lambda: server.connect(self.path), self.path, 10, 3)
        event = events.manage('POST', {'action': 'create', 'name': '第二場'})['event']
        with self.assertRaises(server.RequestError) as failure:
            events.manage('POST', {'action': 'archive', 'event': 'default'})
        self.assertEqual(failure.exception.status, 409)
        events.manage('POST', {'action': 'rename', 'event': event['id'], 'name': '改名'})
        events.manage('POST', {'action': 'activate', 'event': event['id'], 'previous': 'default'})
        with events.active() as (db, active):
            self.assertEqual(active['name'], '改名')
            self.assertEqual(db.execute('PRAGMA journal_mode').fetchone()[0], 'wal')
            server.store_roster(db, '受試編號,姓名\n1,乙\n')
        events.manage('POST', {'action': 'activate', 'event': 'default', 'previous': event['id']})
        events.manage('POST', {'action': 'archive', 'event': event['id']})
        with self.assertRaises(server.RequestError):
            events.manage('POST', {'action': 'activate', 'event': event['id'], 'previous': 'default'})
        with events.active() as (db, _):
            self.assertIsNone(db.execute('SELECT id FROM applicants').fetchone())
        events.manage('POST', {'action': 'restore', 'event': event['id']})
        events.manage('POST', {'action': 'activate', 'event': event['id'], 'previous': 'default'})
        with events.active() as (db, _):
            self.assertEqual(db.execute('SELECT name FROM applicants').fetchone()['name'], '乙')

    def test_audition_remarks_are_private(self):
        self.settings.score_max = 10
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名\n1,甲\n')
            with db:
                db.execute("INSERT INTO judges VALUES (1, '甲考官', 'staff:one'), (2, '乙考官', 'staff:two')")
        for notes in (['C3', 'C5', '', '舊總評', '私人舊備註'], ['C3', 'C5', '', '', '新總評', '私人新備註']):
            status, _, _ = self.request('POST', '/api/review', {
                'applicant': 1, 'scores': [8] * len(server.ITEMS), 'notes': notes,
            }, 'staff:one')
            self.assertEqual(status, 200)
        own = self.request('GET', '/api/roster', token='staff:one')[1]
        self.assertEqual(own['applicants'][0]['review']['notes'], notes)
        self.assertTrue(own['applicants'][0]['review']['updated'])
        other = self.request('GET', '/api/roster', token='staff:two')[1]
        self.assertIsNone(other['applicants'][0]['review'])
        self.request('POST', '/api/results-unlock', {'finished': True, 'password': 'operations-test'}, self.admin_token)
        for path in ('/api/results', '/api/staff-questionnaire/1', '/api/review-log'):
            status, result, _ = self.request('GET', path, token=self.admin_token)
            self.assertEqual(status, 200)
            self.assertIn('新總評', str(result))
            self.assertNotIn('私人', str(result))
        self.assertEqual(result['entries'][1]['notes'], ['C3', 'C5', '', '', '舊總評'])

    def test_only_interview_judges_can_upload_photos(self):
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名,手機,信箱\n1,甲,0912345678,a@example.com\n')
            with db:
                for stage in ('audition', 'interview'):
                    db.execute('INSERT INTO judges VALUES (?, ?, ?)',
                               (server.JUDGE_OFFSETS[stage] + 1, stage, 'staff:' + stage))
        applicant = self.request('POST', '/api/applicant', {'email': 'a@example.com', 'phone': '0912345678'})[1]['token']
        path = '/api/photos/1'
        self.assertEqual(self.request('POST', path, {'jpeg': '/9j//9k='}, 'staff:interview')[0], 200)
        for url, token in [(path, 'staff:audition'), ('/api/applicant-photo', applicant),
                           ('/api/staff-questionnaire/1/photo', self.admin_token)]:
            with self.subTest(url=url):
                self.assertIn(self.request('POST', url, {'jpeg': '/9j/AP/Z'}, token)[0], (400, 403))
                self.assertEqual(self.request('GET', url, token=token)[:2], (200, b'\xff\xd8\xff\xff\xd9'))

    def test_interview_notes_are_private_even_after_unlock(self):
        judge = server.JUDGE_OFFSETS['interview'] + 1
        token = 'staff:interview-test'
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名\n1,甲\n')
            with db:
                db.execute('INSERT INTO judges VALUES (?, ?, ?)', (judge, '面談考官', token))
        for note in ('原紀錄', '更新紀錄'):
            response = self.request('POST', '/api/interview-note', {'applicant': 1, 'note': note}, token)
            self.assertEqual(response[0], 200)
        with self.active() as (db, _):
            with db:
                db.execute('INSERT INTO judges VALUES (?, ?, ?)', (judge + 1, '乙考官', 'staff:other'))
        for unlocked in (False, True):
            if unlocked:
                response = self.request('POST', '/api/results-unlock',
                                        {'finished': True, 'password': 'operations-test'}, self.admin_token)
                self.assertEqual(response[0], 200)
            self.assertEqual(self.request('GET', '/api/interview-log', token=self.admin_token)[0], 404)
            for path in ('/api/results', '/api/staff-questionnaire/1'):
                status, result, _ = self.request('GET', path, token=self.admin_token)
                self.assertEqual(status, 200)
                self.assertNotIn('interviewNotes', str(result))
                self.assertNotIn('更新紀錄', str(result))
        own = self.request('GET', '/api/roster', token=token)[1]['applicants'][0]['review']
        self.assertEqual(own['note'], '更新紀錄')
        self.assertTrue(own['updated'])
        other = self.request('GET', '/api/roster', token='staff:other')[1]
        self.assertIsNone(other['applicants'][0]['review'])

    def test_check_in_and_undo_queue_progress(self):
        handler = server.Handler.__new__(server.Handler)
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名\n1,甲\n2,乙\n')
            self.assertEqual(handler.check_in(db, 2)['queueNumber'], 1)
            self.assertEqual(handler.check_in(db, 1)['queueNumber'], 2)
            self.assertEqual(handler.check_in(db, 2)['queueNumber'], 1)
            for action in ('advance', 'skip', 'undo'):
                revision = server.stage_queue_states(db)['interview'][1]['revision']
                handler.update_queue(db, {'stage': 'interview', 'action': action, 'revision': revision})
            self.assertEqual(server.queue_status(db, public=True)['interview']['current'], 1)

    def test_static_conditional_response_and_api_no_store(self):
        status, _, headers = self.request('GET', '/style.css')
        self.assertEqual(status, 200)
        self.assertEqual(headers['Cache-Control'], 'no-cache')
        status, content, _ = self.request('GET', '/style.css', etag=headers['ETag'])
        self.assertEqual((status, content), (304, b''))
        _, _, headers = self.request('GET', '/api/applicant-session')
        self.assertEqual(headers['Cache-Control'], 'no-store')

    def test_valid_logins_do_not_exhaust_shared_proxy_rate_limits(self):
        self.request('POST', '/api/judge-slots', {'stage': 'audition', 'count': 20}, self.admin_token)
        for slot in range(1, 20):
            self.assertEqual(self.request('POST', '/api/staff-access', {'password': 'judge-test'})[0], 200)
            status, _, _ = self.request('POST', '/api/join',
                                        {'stage': 'audition', 'id': slot, 'name': f'考官{slot}', 'password': 'judge-test'})
            self.assertEqual(status, 200)
        for _ in range(server.LOGIN_ATTEMPTS_PER_IP):
            self.assertEqual(self.request('POST', '/api/staff-access', {'password': 'wrong'})[0], 401)
        self.assertEqual(self.request('POST', '/api/staff-access', {'password': 'judge-test'})[0], 429)

    def test_phone_normalization_accepts_stripped_zero_and_preview_flags_missing_contact(self):
        csv = ('受試編號,姓名,手機,信箱\n'
               '1,甲,912345678,a@example.com\n'
               '2,乙,886-987-654-321,b@example.com\n'
               '3,丙,,c@example.com\n')
        status, plan, _ = self.import_roster(csv, preview=True)
        self.assertEqual(status, 200)
        self.assertEqual(plan['incompleteLogins'], [3])
        self.assertEqual(self.import_roster(csv, fingerprint=plan['fingerprint'])[0], 200)
        self.assertEqual(self.request('POST', '/api/applicant',
                                      {'email': 'a@example.com', 'phone': '0912345678'})[0], 200)
        self.assertEqual(self.request('POST', '/api/applicant',
                                      {'email': 'b@example.com', 'phone': '0987654321'})[0], 200)

    def test_import_preview_reports_duplicate_login_with_existing_applicant(self):
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名,手機,信箱\n1,甲,0912345678,a@example.com\n')
        csv = ('受試編號,姓名,手機,信箱\n'
               '2,乙,912345678,A@example.com\n'
               '3,丙,+886 912345678,a@example.com\n')
        status, plan, _ = self.import_roster(csv, preview=True)
        self.assertEqual(status, 200)
        self.assertEqual(plan['incompleteLogins'], [])
        self.assertEqual(plan['duplicateLogins'], [[1, 2, 3]])
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名,手機,信箱\n1,甲,0987654321,a@example.com\n')
        self.assertEqual(self.import_roster(csv, fingerprint=plan['fingerprint'])[0], 409)
        self.assertEqual(self.import_roster(csv, preview=True)[1]['duplicateLogins'], [[2, 3]])

    def test_rate_limit_counts_in_flight_verifications_and_releases_successes(self):
        limit = server.LoginAttemptLimit()
        with ExitStack() as attempts:
            for _ in range(server.LOGIN_ATTEMPTS_PER_IP):
                attempts.enter_context(limit.verify('same-account'))
            with self.assertRaises(server.RequestError) as failure:
                with limit.verify('same-account'):
                    self.fail('In-flight verifications must reserve quota')
            self.assertEqual(failure.exception.status, 429)
            with limit.verify('another-account'):
                pass

        with limit.verify('same-account'):
            pass
        for _ in range(server.LOGIN_ATTEMPTS_PER_IP):
            with self.assertRaises(server.RequestError) as failure:
                with limit.verify('same-account'):
                    raise server.RequestError('Invalid credentials', 401)
            self.assertEqual(failure.exception.status, 401)
        with self.assertRaises(server.RequestError) as failure:
            with limit.verify('same-account'):
                self.fail('Failed verifications must retain quota')
        self.assertEqual(failure.exception.status, 429)

    def test_postgres_connection_rolls_back_read_transaction_and_sanitizes_pool_errors(self):
        class FakeError(Exception):
            pass

        class FakeIntegrityError(FakeError):
            pass

        status_enum = SimpleNamespace(IDLE=0, INTRANS=2, INERROR=3)
        executed = []

        class FakeRawConnection:
            closed = False
            info = SimpleNamespace(transaction_status=status_enum.IDLE)

            def execute(self, query, params=None):
                executed.append(query)
                if query.startswith('BEGIN'):
                    self.info.transaction_status = status_enum.INTRANS
                elif query in ('COMMIT', 'ROLLBACK'):
                    self.info.transaction_status = status_enum.IDLE

        raw = FakeRawConnection()
        returned = []
        fake_pool = SimpleNamespace(getconn=lambda: raw,
                                    putconn=lambda conn: returned.append(conn.info.transaction_status))

        def failing_pool(url, **_kwargs):
            raise FakeError(f'invalid URI: {url}')

        fake_psycopg = SimpleNamespace(Error=FakeError, IntegrityError=FakeIntegrityError,
                                       pq=SimpleNamespace(TransactionStatus=status_enum))
        fake_rows = SimpleNamespace(dict_row=object())
        fake_pool_module = SimpleNamespace(ConnectionPool=failing_pool)

        with patch.dict(sys.modules, {'psycopg': fake_psycopg, 'psycopg.rows': fake_rows,
                                      'psycopg_pool': fake_pool_module}):
            with closing(server.PostgresConnection(fake_pool)) as db:
                db.execute('BEGIN')
            self.assertEqual(returned, [status_enum.IDLE])
            self.assertEqual(executed[-1], 'ROLLBACK')

            with self.assertRaises(sqlite3.OperationalError) as failure:
                server.create_postgres_pool('postgresql://user:super-secret@localhost/db')
            message = server.postgres_startup_error(failure.exception)
            self.assertEqual(message, 'DATABASE_URL 格式無法解析')
            self.assertNotIn('super-secret', message)

    def test_leader_page_password_change_reset_and_requirements(self):
        for path in ('/leader', '/leader/', '/leader.js'):
            self.assertEqual(self.request('GET', path)[0], 200)
        self.assertEqual(self.request('GET', '/api/leader-settings')[0], 401)
        self.assertEqual(self.request('POST', '/api/leader-access', {'password': 'wrong'})[0], 401)

        status, login, _ = self.request('POST', '/api/leader-access', {'password': 'operations-test'})
        self.assertEqual(status, 200)
        leader_token = login['token']
        other_token = self.request('POST', '/api/leader-access', {'password': 'operations-test'})[1]['token']

        status, settings, _ = self.request('GET', '/api/leader-settings', token=leader_token)
        self.assertEqual(status, 200)
        self.assertFalse(settings['hasCustomPassword'])
        self.assertTrue(all(settings['requirements'].values()))

        # Disallow setting leader password equal to admin or judge password.
        self.assertEqual(
            self.request('POST', '/api/leader-password',
                         {'currentPassword': 'operations-test', 'newPassword': 'admin-test'}, leader_token)[0],
            400,
        )
        self.assertEqual(
            self.request('POST', '/api/leader-password',
                         {'currentPassword': 'wrong', 'newPassword': 'leader-new-1'}, leader_token)[0],
            403,
        )

        # Update leader password: keeps current session, revokes other sessions, replaces default password.
        status, updated, _ = self.request(
            'POST', '/api/leader-password',
            {'currentPassword': 'operations-test', 'newPassword': 'leader-new-1'}, leader_token,
        )
        self.assertEqual(status, 200)
        self.assertTrue(updated['hasCustomPassword'])
        self.assertEqual(self.request('GET', '/api/leader-settings', token=other_token)[0], 401)
        self.assertEqual(self.request('GET', '/api/leader-settings', token=leader_token)[0], 200)
        self.assertEqual(self.request('POST', '/api/leader-access', {'password': 'operations-test'})[0], 401)
        self.assertEqual(self.request('POST', '/api/leader-access', {'password': 'leader-new-1'})[0], 200)
        self.assertEqual(
            self.request('POST', '/api/results-unlock',
                         {'finished': True, 'password': 'operations-test'}, self.admin_token)[0],
            403,
        )
        self.assertEqual(
            self.request('POST', '/api/results-unlock',
                         {'finished': True, 'password': 'leader-new-1'}, self.admin_token)[0],
            200,
        )
        self.assertEqual(self.request('POST', '/api/results-lock', {}, self.admin_token)[0], 200)

        # Reset back to default password.
        status, reset, _ = self.request(
            'POST', '/api/leader-password',
            {'currentPassword': 'leader-new-1', 'reset': True}, leader_token,
        )
        self.assertEqual(status, 200)
        self.assertFalse(reset['hasCustomPassword'])
        self.assertEqual(self.request('POST', '/api/leader-access', {'password': 'operations-test'})[0], 200)

        # Leader can also update and reset admin (staff) and judge passwords.
        self.assertEqual(
            self.request('POST', '/api/leader-password',
                         {'target': 'admin', 'currentPassword': 'operations-test',
                          'newPassword': 'operations-test'}, leader_token)[0],
            400,
        )
        status, admin_updated, _ = self.request(
            'POST', '/api/leader-password',
            {'target': 'admin', 'currentPassword': 'operations-test', 'newPassword': 'admin-new-1'},
            leader_token,
        )
        self.assertEqual(status, 200)
        self.assertTrue(admin_updated['customPasswords']['admin'])
        # Previous admin session is revoked and old password no longer works.
        self.assertEqual(self.request('GET', '/api/results', token=self.admin_token)[0], 401)
        self.assertEqual(self.request('POST', '/api/staff-access', {'password': 'admin-test'})[0], 401)
        status, new_staff, _ = self.request('POST', '/api/staff-access', {'password': 'admin-new-1'})
        self.assertEqual(status, 200)
        self.assertTrue(new_staff['admin'])
        self.admin_token = new_staff['token']

        status, judge_updated, _ = self.request(
            'POST', '/api/leader-password',
            {'target': 'judge', 'currentPassword': 'operations-test', 'newPassword': 'judge-new-1'},
            leader_token,
        )
        self.assertEqual(status, 200)
        self.assertTrue(judge_updated['customPasswords']['judge'])
        self.assertEqual(self.request('POST', '/api/staff-access', {'password': 'judge-test'})[0], 401)
        self.assertEqual(
            self.request('POST', '/api/join',
                         {'stage': 'audition', 'id': 1, 'name': '考官1', 'password': 'judge-test'})[0],
            401,
        )
        self.assertEqual(self.request('POST', '/api/staff-access', {'password': 'judge-new-1'})[0], 200)
        self.assertEqual(
            self.request('POST', '/api/join',
                         {'stage': 'audition', 'id': 1, 'name': '考官1', 'password': 'judge-new-1'})[0],
            200,
        )

        # Reset admin and judge passwords back to defaults.
        status, admin_reset, _ = self.request(
            'POST', '/api/leader-password',
            {'target': 'admin', 'currentPassword': 'operations-test', 'reset': True},
            leader_token,
        )
        self.assertEqual(status, 200)
        self.assertFalse(admin_reset['customPasswords']['admin'])
        status, restored_staff, _ = self.request('POST', '/api/staff-access', {'password': 'admin-test'})
        self.assertEqual(status, 200)
        self.admin_token = restored_staff['token']
        status, judge_reset, _ = self.request(
            'POST', '/api/leader-password',
            {'target': 'judge', 'currentPassword': 'operations-test', 'reset': True},
            leader_token,
        )
        self.assertEqual(status, 200)
        self.assertFalse(judge_reset['customPasswords']['judge'])
        self.assertEqual(self.request('POST', '/api/staff-access', {'password': 'judge-test'})[0], 200)

        # Toggle password requirements per operation.
        events = server.EventDatabases(lambda: server.connect(self.path), self.path, 10, 3)
        self.settings.events = events
        status, req_result, _ = self.request(
            'POST', '/api/leader-requirements',
            {'requirements': {
                'import': False,
                'completion_message': False,
                'results_unlock': False,
                'event_create': False,
                'event_activate': True,
                'event_edit': False,
            }},
            leader_token,
        )
        self.assertEqual(status, 200)
        self.assertFalse(req_result['requirements']['import'])
        self.assertTrue(req_result['requirements']['event_activate'])

        # Staff results & status reflect updated requirements.
        results_status = self.request('GET', '/api/results-status', token=self.admin_token)[1]
        self.assertFalse(results_status['passwordRequirements']['import'])
        self.assertTrue(results_status['passwordRequirements']['event_activate'])

        # Operations with password disabled succeed without password.
        csv = '受試編號,姓名\n1,甲\n'
        status, plan, _ = self.request('POST', '/api/import', {'csv': csv, 'preview': True}, self.admin_token)
        self.assertEqual(status, 200)
        self.assertEqual(
            self.request('POST', '/api/import', {'csv': csv, 'fingerprint': plan['fingerprint']}, self.admin_token)[0],
            200,
        )
        self.assertEqual(
            self.request('POST', '/api/completion-message', {'message': '無密碼更新'}, self.admin_token)[0],
            200,
        )
        self.assertEqual(
            self.request('POST', '/api/results-unlock', {'finished': True}, self.admin_token)[0],
            200,
        )
        status, created, _ = self.request(
            'POST', '/api/events', {'action': 'create', 'name': '免密碼新場次'}, self.admin_token,
        )
        self.assertEqual(status, 200)
        new_event_id = created['event']['id']
        self.assertEqual(
            self.request('POST', '/api/events',
                         {'action': 'rename', 'event': new_event_id, 'name': '免密碼改名'}, self.admin_token)[0],
            200,
        )

        # Operation with password enabled still requires leader password.
        self.assertEqual(
            self.request('POST', '/api/events',
                         {'action': 'activate', 'event': new_event_id, 'previous': 'default'}, self.admin_token)[0],
            403,
        )
        self.assertEqual(
            self.request('POST', '/api/events',
                         {'action': 'activate', 'event': new_event_id, 'previous': 'default',
                          'password': 'operations-test'}, self.admin_token)[0],
            200,
        )

        # Logout revokes leader session.
        self.assertEqual(self.request('POST', '/api/leader-logout', {}, leader_token)[0], 200)
        self.assertEqual(self.request('GET', '/api/leader-settings', token=leader_token)[0], 401)

    def test_staff_can_rename_judge_and_sync_logs(self):
        self.settings.score_max = 10
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名\n1,甲\n')
        self.assertEqual(self.request('POST', '/api/judge-slots', {'stage': 'interview', 'count': 1}, self.admin_token)[0], 200)
        audition_token = self.request(
            'POST', '/api/join', {'stage': 'audition', 'id': 1, 'name': '舊試唱名', 'password': 'judge-test'}
        )[1]['token']
        interview_token = self.request(
            'POST', '/api/join', {'stage': 'interview', 'id': 1, 'name': '舊面談名', 'password': 'judge-test'}
        )[1]['token']
        self.assertEqual(
            self.request('POST', '/api/review', {
                'applicant': 1, 'scores': [8] * len(server.ITEMS), 'notes': ['C3', 'C5', '', '', '總評', ''],
            }, audition_token)[0],
            200,
        )
        self.assertEqual(
            self.request('POST', '/api/interview-note', {'applicant': 1, 'note': '面談紀錄'}, interview_token)[0],
            200,
        )

        # Validation & auth checks (leader password required by default).
        self.assertEqual(self.request('POST', '/api/judge-name', {'stage': 'audition', 'id': 1, 'name': '新名'})[0], 401)
        self.assertEqual(self.request('POST', '/api/judge-name', {'stage': 'audition', 'id': 1, 'name': '新名'}, self.admin_token)[0], 403)
        self.assertEqual(self.request('POST', '/api/judge-name', {'stage': 'audition', 'id': 1, 'name': '   ', 'password': 'operations-test'}, self.admin_token)[0], 400)
        self.assertEqual(self.request('POST', '/api/judge-name', {'stage': 'audition', 'id': 2, 'name': '新名', 'password': 'operations-test'}, self.admin_token)[0], 404)

        # Rename both judges with leader password.
        status, res, _ = self.request(
            'POST', '/api/judge-name',
            {'stage': 'audition', 'id': 1, 'name': '  新試唱名  ', 'password': 'operations-test'}, self.admin_token,
        )
        self.assertEqual(status, 200)
        self.assertEqual(res['name'], '新試唱名')
        # Leader can disable judge_name password requirement.
        leader_token = self.request('POST', '/api/leader-access', {'password': 'operations-test'})[1]['token']
        self.assertEqual(
            self.request('POST', '/api/leader-requirements', {'requirements': {'judge_name': False}}, leader_token)[0],
            200,
        )
        self.assertEqual(
            self.request('POST', '/api/judge-name', {'stage': 'interview', 'id': 1, 'name': '新面談名'}, self.admin_token)[0],
            200,
        )

        # Active judge token still works and shows new name; review_log and interview_log are updated.
        self.assertEqual(self.request('GET', '/api/roster', token=audition_token)[1]['judge']['name'], '新試唱名')
        self.assertEqual(self.request('POST', '/api/results-unlock', {'finished': True, 'password': 'operations-test'}, self.admin_token)[0], 200)
        log = self.request('GET', '/api/review-log', token=self.admin_token)[1]
        self.assertEqual(log['entries'][0]['judgeName'], '新試唱名')
        with self.active() as (db, _):
            row = db.execute('SELECT judge_name FROM interview_log').fetchone()
            self.assertEqual(row['judge_name'], '新面談名')

        # After releasing, re-registration requires the updated name.
        self.assertEqual(self.request('POST', '/api/release', {'stage': 'audition', 'id': 1}, self.admin_token)[0], 200)
        self.assertEqual(
            self.request('POST', '/api/join', {'stage': 'audition', 'id': 1, 'name': '舊試唱名', 'password': 'judge-test'})[0],
            409,
        )
        self.assertEqual(
            self.request('POST', '/api/join', {'stage': 'audition', 'id': 1, 'name': '新試唱名', 'password': 'judge-test'})[0],
            200,
        )

    def test_staff_can_remove_judge_and_all_records(self):
        self.settings.score_max = 10
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名\n1,甲\n')
        self.assertEqual(self.request('POST', '/api/judge-slots', {'stage': 'interview', 'count': 1}, self.admin_token)[0], 200)
        audition_token = self.request(
            'POST', '/api/join', {'stage': 'audition', 'id': 1, 'name': '試唱甲', 'password': 'judge-test'}
        )[1]['token']
        interview_token = self.request(
            'POST', '/api/join', {'stage': 'interview', 'id': 1, 'name': '面談甲', 'password': 'judge-test'}
        )[1]['token']
        self.assertEqual(
            self.request('POST', '/api/review', {
                'applicant': 1, 'scores': [9] * len(server.ITEMS),
                'notes': ['C3', 'C5', '', '', '總評', ''], 'golden': True,
            }, audition_token)[0],
            200,
        )
        self.assertEqual(
            self.request('POST', '/api/interview-note', {'applicant': 1, 'note': '面談紀錄'}, interview_token)[0],
            200,
        )
        with self.active() as (db, _):
            with db:
                db.execute("UPDATE judge_timers SET owner_judge=1 WHERE stage='audition'")

        self.assertEqual(self.request('POST', '/api/judge-remove', {'stage': 'audition', 'id': 1})[0], 401)
        self.assertEqual(self.request('POST', '/api/judge-remove', {'stage': 'audition', 'id': 1}, self.admin_token)[0], 403)
        self.assertEqual(self.request('POST', '/api/judge-remove', {'stage': 'audition', 'id': 2, 'password': 'operations-test'}, self.admin_token)[0], 404)
        self.assertEqual(self.request('POST', '/api/judge-remove', {'stage': 'audition', 'id': 1, 'password': 'operations-test'}, self.admin_token)[0], 200)
        leader_token = self.request('POST', '/api/leader-access', {'password': 'operations-test'})[1]['token']
        self.assertEqual(
            self.request('POST', '/api/leader-requirements', {'requirements': {'judge_remove': False}}, leader_token)[0],
            200,
        )
        self.assertEqual(self.request('POST', '/api/judge-remove', {'stage': 'interview', 'id': 1}, self.admin_token)[0], 200)

        # Removed judge tokens are invalidated and all scores/golden/logs/notes are deleted.
        self.assertEqual(self.request('GET', '/api/roster', token=audition_token)[0], 401)
        self.assertEqual(self.request('GET', '/api/roster', token=interview_token)[0], 401)
        self.assertEqual(self.request('POST', '/api/results-unlock', {'finished': True, 'password': 'operations-test'}, self.admin_token)[0], 200)
        results = self.request('GET', '/api/results', token=self.admin_token)[1]
        self.assertEqual(results['judges'], [])
        self.assertEqual(results['applicants'][0]['reviews'], [])
        self.assertEqual(results['applicants'][0]['goldenCount'], 0)
        self.assertEqual(self.request('GET', '/api/review-log', token=self.admin_token)[1]['entries'], [])
        with self.active() as (db, _):
            self.assertEqual(db.execute('SELECT COUNT(*) AS c FROM interview_notes').fetchone()['c'], 0)
            self.assertEqual(db.execute('SELECT COUNT(*) AS c FROM interview_log').fetchone()['c'], 0)
            self.assertIsNone(db.execute("SELECT owner_judge FROM judge_timers WHERE stage='audition'").fetchone()['owner_judge'])

        # The freed slot can be registered by a brand-new judge name.
        self.assertEqual(
            self.request('POST', '/api/join', {'stage': 'audition', 'id': 1, 'name': '全新考官', 'password': 'judge-test'})[0],
            200,
        )

    def test_auto_finish_when_all_audition_judges_score_and_manual_override(self):
        self.settings.score_max = 10
        with self.active() as (db, _):
            server.store_roster(
                db,
                '受試編號,姓名,手機,信箱\n'
                '1,甲,0912345678,a@example.com\n'
                '2,乙,0987654321,b@example.com\n',
            )
        self.assertEqual(self.request('POST', '/api/judge-slots', {'stage': 'audition', 'count': 2}, self.admin_token)[0], 200)
        j1 = self.request('POST', '/api/join', {'stage': 'audition', 'id': 1, 'name': '考官一', 'password': 'judge-test'})[1]['token']
        j2 = self.request('POST', '/api/join', {'stage': 'audition', 'id': 2, 'name': '考官二', 'password': 'judge-test'})[1]['token']
        applicant_token = self.request('POST', '/api/applicant', {'email': 'a@example.com', 'phone': '0912345678'})[1]['token']
        self.assertEqual(self.request('POST', '/api/applicant-check-in', {}, applicant_token)[0], 200)

        review_body = lambda applicant_id, score=8: {
            'applicant': applicant_id, 'scores': [score] * len(server.ITEMS), 'notes': ['C3', 'C5', '', '', '總評', ''],
        }

        # After 1 of 2 judges scores, applicant 1 is not finished yet.
        self.assertEqual(self.request('POST', '/api/review', review_body(1), j1)[0], 200)
        session = self.request('GET', '/api/applicant-session', token=applicant_token)[1]
        self.assertIsNone(session['completionMessage'])
        self.assertEqual(session['progress']['finished'], 'upcoming')

        # After 2 of 2 judges score, applicant 1 is automatically marked finished.
        self.assertEqual(self.request('POST', '/api/review', review_body(1), j2)[0], 200)
        session = self.request('GET', '/api/applicant-session', token=applicant_token)[1]
        self.assertEqual(session['completionMessage'], server.DEFAULT_COMPLETION_MESSAGE)
        self.assertEqual(session['progress']['finished'], 'done')
        results = self.request('GET', '/api/results', token=self.admin_token)[1]
        self.assertTrue(results['applicants'][0]['finished'])

        # Staff can still manually revoke finished, and editing an existing review respects the manual override.
        self.assertEqual(self.request('POST', '/api/applicant-status', {'applicant': 1, 'finished': False}, self.admin_token)[0], 200)
        self.assertIsNone(self.request('GET', '/api/applicant-session', token=applicant_token)[1]['completionMessage'])
        self.assertEqual(self.request('POST', '/api/review', review_body(1, score=9), j1)[0], 200)
        self.assertIsNone(self.request('GET', '/api/applicant-session', token=applicant_token)[1]['completionMessage'])

        # Staff can still manually mark finished again.
        self.assertEqual(self.request('POST', '/api/applicant-status', {'applicant': 1, 'finished': True}, self.admin_token)[0], 200)
        self.assertEqual(self.request('GET', '/api/applicant-session', token=applicant_token)[1]['completionMessage'],
                         server.DEFAULT_COMPLETION_MESSAGE)

        # Applicant 2 (not checked in) is not auto-finished even if all judges score.
        self.assertEqual(self.request('POST', '/api/review', review_body(2), j1)[0], 200)
        self.assertEqual(self.request('POST', '/api/review', review_body(2), j2)[0], 200)
        results = self.request('GET', '/api/results', token=self.admin_token)[1]
        self.assertFalse(results['applicants'][1]['finished'])

    def test_applicant_progress_tracks_all_five_stages(self):
        with self.active() as (db, _):
            server.store_roster(db, '受試編號,姓名,手機,信箱\n1,甲,0912345678,a@example.com\n')
        token = self.request('POST', '/api/applicant', {'email': 'a@example.com', 'phone': '0912345678'})[1]['token']

        def progress(path='/api/applicant-session'):
            return self.request('GET', path, token=token)[1]['progress']

        def advance(stage):
            queues = self.request('GET', '/api/queue-control', token=self.admin_token)[1]
            status, _, _ = self.request(
                'POST', '/api/queue',
                {'stage': stage, 'action': 'advance', 'revision': queues[stage]['revision']},
                self.admin_token,
            )
            self.assertEqual(status, 200)

        # Page contains all 5 progress bar labels.
        _, html, _ = self.request('GET', '/applicant/questionnaire/')
        for text in ('報到', '取號', '面試', '聊聊天認識你', '試唱', '發聲視譜自選曲', '結束可以離開'):
            self.assertIn(text.encode('utf-8'), html)

        # 1. Before check-in
        self.assertEqual(progress('/api/applicant'), {
            'checkIn': 'current', 'ticket': 'upcoming', 'interview': 'upcoming', 'audition': 'upcoming', 'finished': 'upcoming',
        })

        # 2. After check-in & ticket
        self.assertEqual(self.request('POST', '/api/applicant-check-in', {}, token)[0], 200)
        self.assertEqual(progress(), {
            'checkIn': 'done', 'ticket': 'done', 'interview': 'current', 'audition': 'upcoming', 'finished': 'upcoming',
        })

        # 3. Called for interview, then completed interview
        advance('interview')
        self.assertEqual(progress(), {
            'checkIn': 'done', 'ticket': 'done', 'interview': 'active', 'audition': 'upcoming', 'finished': 'upcoming',
        })
        advance('interview')
        self.assertEqual(progress(), {
            'checkIn': 'done', 'ticket': 'done', 'interview': 'done', 'audition': 'current', 'finished': 'upcoming',
        })

        # 4. Called for audition, then completed audition
        advance('audition')
        self.assertEqual(progress(), {
            'checkIn': 'done', 'ticket': 'done', 'interview': 'done', 'audition': 'active', 'finished': 'upcoming',
        })
        advance('audition')
        self.assertEqual(progress(), {
            'checkIn': 'done', 'ticket': 'done', 'interview': 'done', 'audition': 'done', 'finished': 'upcoming',
        })

        # 5. Finished
        self.assertEqual(self.request('POST', '/api/applicant-status', {'applicant': 1, 'finished': True}, self.admin_token)[0], 200)
        self.assertEqual(progress(), {
            'checkIn': 'done', 'ticket': 'done', 'interview': 'done', 'audition': 'done', 'finished': 'done',
        })

        # Cancelled overrides progress
        self.assertEqual(self.request('POST', '/api/applicant-status', {'applicant': 1, 'cancelled': True}, self.admin_token)[0], 200)
        self.assertEqual(progress(), {
            'checkIn': 'done', 'ticket': 'done', 'interview': 'cancelled', 'audition': 'cancelled', 'finished': 'cancelled',
        })


if __name__ == '__main__':
    unittest.main()
