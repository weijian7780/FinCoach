"""The offline report PDF recovery, on made-up data only.

The real Supabase library talks to a small server on this computer, so the tests see every request
that would leave. The server accepts reads and one kind of write: a new file in the report bucket.
"""
import importlib.util
import json
import sys
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from types import SimpleNamespace
from urllib.parse import parse_qs, unquote, urlsplit

import pytest
from supabase import create_client

spec = importlib.util.spec_from_file_location(
    'recover_report_pdf', Path(__file__).resolve().parents[1] / 'scripts' / 'recover_report_pdf.py')
tool = importlib.util.module_from_spec(spec)
# Dataclasses look their module up by name.
sys.modules[spec.name] = tool
spec.loader.exec_module(tool)

USER, OTHER = '00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b'
FIRST, SECOND = '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002'
PATH = f'{USER}/coach/30000000-0000-4000-8000-000000000003.pdf'
PDF = b'%PDF-1.7\nOctober report, made up\n%%EOF'
digest = lambda content: sha256(content).hexdigest()


class FakeSupabase:
    def __init__(self):
        self.clear()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def answer(self, status, body, content_type='application/json'):
                content = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header('content-type', content_type)
                self.send_header('content-length', str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            def handle_any(self):
                url = urlsplit(self.path)
                route = unquote(url.path)
                body = self.rfile.read(int(self.headers.get('content-length') or 0))
                fake.requests.append((self.command, route))
                key = f'{self.command} {route}'
                for part, action in list(fake.before.items()):
                    if part in key:
                        del fake.before[part]
                        action()
                failure = next((value for part, value in fake.fail.items() if part in key), None)
                if failure and not failure.get('after'):
                    return self.answer(failure['status'], failure['body'])
                if self.command == 'GET' and route.startswith('/rest/v1/'):
                    filters = {k: v[0][3:] for k, v in parse_qs(url.query).items() if v[0].startswith('eq.')}
                    rows = [row for row in fake.tables[route.split('/')[-1]] if all(str(row[k]) == v for k, v in filters.items())]
                    return self.answer(200, rows)
                name = route.removeprefix('/storage/v1/object/')
                if self.command == 'POST' and name.startswith('list/'):
                    options = json.loads(body)
                    prefix = f"{name[5:]}/{options['prefix']}/"
                    names = sorted({key[len(prefix):].split('/')[0] for key in fake.files if key.startswith(prefix)})
                    return self.answer(200, [{'name': entry} for entry in names[options['offset']:options['offset'] + options['limit']]])
                if self.command == 'GET':
                    if name in fake.files:
                        return self.answer(200, fake.files[name], 'application/octet-stream')
                    return self.answer(400, {'statusCode': '404', 'error': 'not_found', 'message': 'Object not found'})
                if self.command == 'POST' and name.startswith('financial-reports/') and self.headers['x-upsert'] == 'false':
                    if name in fake.files:
                        return self.answer(400, {'statusCode': '409', 'error': 'Duplicate', 'message': 'The resource already exists'})
                    boundary = self.headers['content-type'].split('boundary=')[1].encode()
                    part = next(piece for piece in body.split(b'--' + boundary) if b'filename=' in piece)
                    assert b'Content-Type: application/pdf' in part
                    fake.files[name] = part.split(b'\r\n\r\n', 1)[1].removesuffix(b'\r\n')
                    return self.answer(failure['status'], failure['body']) if failure else self.answer(200, {'Key': name, 'Id': '1'})
                return self.answer(500, {'statusCode': '500', 'error': 'not_expected', 'message': f'{key} must never be sent'})

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = handle_any

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True).start()
        self.client = create_client(f'http://127.0.0.1:{self.server.server_port}', 'made-up-service-key')

    def clear(self):
        self.tables = {'reports': [], 'backups': []}
        self.files, self.requests, self.fail, self.before = {}, [], {}, {}

    def uploads(self):
        return [route for method, route in self.requests if method == 'POST' and '/object/list/' not in route]

    def add_report(self, path=PATH, report_id=1, owner=USER):
        self.tables['reports'].append({'id': report_id, 'user_id': owner, 'storage_path': path, 'report_key': 'coach:1'})

    def add_backup(self, backup_id=FIRST, content=PDF, path=PATH, owner=USER, **changes):
        copy = f'{USER}/assets/{backup_id}/0-{digest(PDF)}.pdf'
        entry = {'bucket': 'financial-reports', 'path': path, 'backupPath': copy, 'size': len(PDF), 'checksumSha256': digest(PDF), **changes}
        document = json.dumps({'schemaVersion': 2, 'userId': owner, 'attachments': [entry]}).encode()
        self.tables['backups'].append({'id': backup_id, 'user_id': USER, 'status': 'completed', 'schema_version': 2,
                                       'storage_path': f'{USER}/manual/{backup_id}.json', 'checksum_sha256': digest(document), 'file_size_bytes': len(document)})
        self.files[f'financial-backups/{USER}/manual/{backup_id}.json'] = document
        if content is not None:
            self.files[f'financial-backups/{copy}'] = content
        return copy


@pytest.fixture(scope='module')
def running_server():
    server = FakeSupabase()
    yield server
    server.server.shutdown()
    server.server.server_close()


@pytest.fixture
def fake(monkeypatch, running_server):
    server = running_server
    server.clear()
    monkeypatch.setattr(tool, 'connect', lambda: server.client)
    yield server
    # In every test: only reads, listings and new report files were sent. Nothing was changed or deleted.
    assert {method for method, _ in server.requests} <= {'GET', 'POST'}
    assert all(route.startswith('/storage/v1/object/') for method, route in server.requests if method == 'POST')
    assert all(route.startswith('/storage/v1/object/financial-reports/') for route in server.uploads())


@pytest.fixture
def run(fake, tmp_path, capsys):
    def start(*extra, apply=False, user=USER):
        log = tmp_path / 'log.jsonl'
        before, files = json.dumps(fake.tables), dict(fake.files)
        arguments = ['--approval', 'Test only, 2026-12-28', '--user', user, *extra]
        if apply:
            arguments += ['--report', '1', '--log', str(log), '--apply']
        code = tool.main(arguments)
        shown = capsys.readouterr()
        # Reports and backups never change, and every file from before is still the same.
        assert json.dumps(fake.tables) == before
        assert {name: fake.files.get(name) for name in files} == files
        return SimpleNamespace(code=code, text=shown.out + shown.err, log=log.read_text(encoding='utf-8') if log.exists() else '')
    return start


STORED = f'financial-reports/{PATH}'


def test_looking_finds_the_copy_and_writes_nothing(fake, run):
    fake.add_report()
    copy = fake.add_backup()
    result = run()
    assert result.code == 0 and f'valid copy found in financial-backups/{copy}' in result.text
    assert fake.uploads() == [] and STORED not in fake.files


def test_putting_back_writes_exactly_that_one_file(fake, run):
    fake.add_report()
    copy = fake.add_backup()
    result = run(apply=True)
    assert result.code == 0 and 'put back and checked' in result.text
    assert fake.files[STORED] == PDF and len(fake.uploads()) == 1
    entry = json.loads(result.log)
    assert (entry['approval'], entry['user'], entry['report'], entry['path'], entry['from'], entry['sha256']) == (
        'Test only, 2026-12-28', USER, 1, PATH, f'financial-backups/{copy}', digest(PDF))
    again = run(apply=True)
    assert again.code == 0 and 'nothing to do' in again.text and len(fake.uploads()) == 1


@pytest.mark.parametrize('arguments', [
    ['--user', USER], ['--approval', ' ', '--user', USER], ['--approval', 'me', '--user', 'everyone'],
    ['--approval', 'me', '--user', USER, '--apply'], ['--approval', 'me', '--user', USER, '--apply', '--report', '1'],
])
def test_nothing_connects_without_approval_user_report_and_log(fake, monkeypatch, arguments):
    monkeypatch.setattr(tool, 'connect', lambda: pytest.fail('connected'))
    with pytest.raises(SystemExit):
        tool.main(arguments)


def test_without_any_copy_the_report_stays_as_it_is(fake, run):
    fake.add_report()
    result = run(apply=True)
    assert result.code == 2 and 'no valid copy' in result.text and 'The report and its link stay as they are.' in result.text
    assert fake.uploads() == [] and fake.tables['reports'][0]['storage_path'] == PATH and result.log == ''


def test_a_damaged_copy_is_skipped_for_a_good_one(fake, run):
    fake.add_report()
    fake.add_backup(FIRST, content=b'%PDF-damaged')
    good = fake.add_backup(SECOND)
    assert f'financial-backups/{good}' in run().text


@pytest.mark.parametrize('content', [b'%PDF-damaged', PDF + b' ', b''])
def test_only_damaged_copies_are_never_put_back(fake, run, content):
    fake.add_report()
    fake.add_backup(content=content)
    result = run(apply=True)
    assert result.code == 2 and 'none is valid' in result.text and fake.uploads() == []


def test_a_copy_that_is_not_a_pdf_is_refused(fake, run):
    fake.add_report()
    text = b'just text'
    fake.add_backup(content=text, size=len(text), checksumSha256=digest(text))
    result = run(apply=True)
    assert result.code == 2 and fake.uploads() == []


@pytest.mark.parametrize('change', [
    {'owner': OTHER},
    {'backupPath': f'{OTHER}/assets/{FIRST}/0-{digest(PDF)}.pdf'},
    {'backupPath': f'{USER}/assets/{SECOND}/0-{digest(PDF)}.pdf'},
    {'backupPath': f'{USER}/assets/{FIRST}/../../{OTHER}/x.pdf'},
    {'checksumSha256': 'x'},
])
def test_a_list_that_is_not_genuine_is_not_trusted(fake, run, change):
    fake.add_report()
    fake.add_backup(**change)
    result = run(apply=True)
    assert result.code == 2 and fake.uploads() == []


def test_a_changed_list_is_not_trusted_and_the_doubt_is_named(fake, run):
    fake.add_report()
    fake.add_backup()
    fake.tables['backups'][0]['checksum_sha256'] = digest(b'something else')
    result = run()
    assert result.code == 2 and '1 backup(s) hold PDFs but have no usable list' in result.text


def test_a_restored_pdf_is_found_by_its_checksum_without_any_list(fake, run):
    fake.add_report(path=f'{USER}/restored/{FIRST}/attempt/0-{digest(PDF)}.pdf')
    copy = fake.add_backup()
    del fake.files[f'financial-backups/{USER}/manual/{FIRST}.json']
    result = run(apply=True)
    assert result.code == 0 and f'"from": "financial-backups/{copy}"' in result.log


def test_a_pdf_left_by_an_earlier_restore_is_used(fake, run):
    fake.add_report()
    fake.add_backup(content=None)
    earlier = f'financial-reports/{USER}/restored/{SECOND}/attempt/0-{digest(PDF)}.pdf'
    fake.files[earlier] = PDF
    assert run(apply=True).code == 0 and fake.files[STORED] == PDF and fake.files[earlier] == PDF


def test_a_report_of_another_account_is_refused(fake, run):
    fake.add_report(owner=OTHER, path=PATH.replace(USER, OTHER))
    result = run(apply=True)
    assert result.code == 1 and 'has no report 1' in result.text and fake.uploads() == []


def test_a_pdf_path_outside_the_own_folder_is_refused(fake, run):
    fake.add_report(path=PATH.replace(USER, OTHER))
    result = run(apply=True)
    assert result.code == 1 and 'no valid PDF path' in result.text and fake.uploads() == []


@pytest.mark.parametrize('where', ['object/financial-reports/', 'list/financial-reports', 'object/financial-backups/', 'rest/v1/backups'])
@pytest.mark.parametrize('answer', [
    {'status': 403, 'body': {'statusCode': '403', 'error': 'Unauthorized', 'message': 'not allowed', 'code': '42501', 'details': None, 'hint': None}},
    {'status': 500, 'body': {'statusCode': '500', 'error': 'Internal', 'message': 'down', 'code': 'XX000', 'details': None, 'hint': None}},
])
def test_a_failed_read_is_never_taken_for_a_missing_file(fake, run, where, answer):
    fake.add_report()
    fake.add_backup()
    fake.fail[where] = answer
    result = run(apply=True)
    assert result.code == 1 and 'Stopped:' in result.text and fake.uploads() == []


def test_an_upload_whose_reply_was_lost_counts_when_the_file_is_there(fake, run):
    fake.add_report()
    fake.add_backup()
    fake.fail[f'POST /storage/v1/object/{STORED}'] = {'after': True, 'status': 500, 'body': {'statusCode': '500', 'error': 'x', 'message': 'lost'}}
    assert run(apply=True).code == 0 and fake.files[STORED] == PDF


def test_a_refused_upload_stops_and_is_not_logged(fake, run):
    fake.add_report()
    fake.add_backup()
    fake.fail[f'POST /storage/v1/object/{STORED}'] = {'status': 400, 'body': {'statusCode': '403', 'error': 'Unauthorized', 'message': 'no'}}
    result = run(apply=True)
    assert result.code == 1 and 'could not be put back' in result.text and result.log == '' and STORED not in fake.files


def test_another_file_that_arrives_just_before_the_upload_is_not_overwritten(fake, run):
    fake.add_report()
    fake.add_backup()
    fake.before[f'POST /storage/v1/object/{STORED}'] = lambda: fake.files.update({STORED: b'%PDF-newer'})
    result = run(apply=True)
    assert result.code == 1 and 'Nothing was overwritten.' in result.text and fake.files[STORED] == b'%PDF-newer'


def test_a_report_that_changed_after_the_search_stops_the_recovery(fake):
    fake.add_report()
    fake.add_backup()
    recovery = tool.ReportRecovery(tool.connect(), USER)
    finding = recovery.find(recovery.reports(1)[0])
    fake.tables['reports'][0]['storage_path'] = PATH.replace('3.pdf', '4.pdf')
    with pytest.raises(tool.Stop, match='changed meanwhile'):
        recovery.put_back(finding)
    assert fake.uploads() == []


def test_folders_with_many_files_are_read_to_the_end(fake, run):
    fake.add_report()
    fake.add_backup()
    for number in range(230):
        fake.files[f'financial-reports/{USER}/coach/0-{number:03}.pdf'] = PDF
    fake.files[STORED] = PDF
    assert 'nothing to do' in run('--report', '1').text
